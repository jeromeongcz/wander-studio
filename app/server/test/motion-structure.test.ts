import assert from 'node:assert/strict';
import test from 'node:test';
import { Resvg } from '@resvg/resvg-js';
import { canonicalArtwork, drawFrame, parseArtwork, readMotion, readRig } from '../src/animation/model.ts';
import { groupLayers, reorderLayer, ungroupLayer } from '../src/animation/svg-edit.ts';
import { editRig } from '../src/animation/rig-edit.ts';
import { buildApi } from '../src/api.ts';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { LLMProviderRegistry } from '../src/providers/llm/registry.ts';
import { createProject } from '../src/pipeline.ts';

const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 640"><g id="back"><rect width="360" height="640" fill="#112233"/></g><g id="actor"><rect x="80" y="200" width="40" height="60" fill="#ff0000"/><g id="arm"><rect x="82" y="220" width="60" height="16" fill="#00ff00"/></g></g><g id="box"><rect x="100" y="230" width="60" height="60" fill="#0000ff"/></g></svg>';
const art = () => parseArtwork(svg);
const order = (d: ReturnType<typeof art>) => d.root.children.map((c) => (typeof c === 'string' ? '' : c.attr.id));
const pixels = (markup: string) => new Resvg(markup).render().pixels;
const motionSource = { duration: 6, tracks: [{ target: 'arm', property: 'rotate', pivot: [90, 228], keys: [{ time: 0, value: 0 }, { time: 6, value: 20 }] }] };
const rigSource = { joints: [{ id: 'body', target: 'actor', pivot: [100, 230] }, { id: 'shoulder', target: 'arm', parent: 'body', pivot: [90, 228], min: -45, max: 45 }] };

test('layers reorder among siblings and the picture follows the new paint order', () => {
  const d = art();
  reorderLayer(d, 'box', 'backward');
  assert.deepEqual(order(d), ['back', 'box', 'actor']);
  reorderLayer(d, 'box', 'front');
  assert.deepEqual(order(d), ['back', 'actor', 'box']);
  assert.throws(() => reorderLayer(d, 'box', 'forward'), /already at that end/);
  assert.throws(() => reorderLayer(d, 'nothing', 'front'), /drawing layer/);
});

test('grouping neighbours and ungrouping plain groups never changes the picture, and nothing is orphaned', () => {
  const d = art();
  const before = pixels(canonicalArtwork(d));
  assert.throws(() => groupLayers(d, ['back', 'box'], 'ends'), /next to each other/);
  assert.throws(() => groupLayers(d, ['actor', 'arm'], 'mixed'), /same group/);
  assert.throws(() => groupLayers(d, ['actor'], 'box'), /new name/);
  groupLayers(d, ['box', 'actor'], 'cast');
  const grouped = parseArtwork(canonicalArtwork(d));
  assert.deepEqual(order(grouped), ['back', 'cast']);
  assert.deepEqual(pixels(canonicalArtwork(grouped)), before);
  assert.ok(readRig(rigSource, grouped, readMotion(motionSource, grouped)), 'rig and motion still fit');
  assert.throws(() => ungroupLayer(grouped, 'cast', new Set(['cast'])), /carries motion/);
  ungroupLayer(grouped, 'cast', new Set(['arm', 'actor']));
  assert.deepEqual(pixels(canonicalArtwork(grouped)), before);
  assert.deepEqual(order(parseArtwork(canonicalArtwork(grouped))), ['back', 'actor', 'box']);
  const moved = parseArtwork(svg.replace('<g id="box">', '<g id="box" transform="translate(1 0)">'));
  assert.throws(() => ungroupLayer(moved, 'box', new Set()), /change the picture/);
});

test('rig edits keep a valid hierarchy, limits and solved joints', () => {
  const d = art(), motion = readMotion(motionSource, d), rig = readRig(rigSource, d, motion)!;
  const moved = editRig(d, motion, rig, { op: 'set', joint: 'shoulder', pivot: [85, 225] });
  assert.deepEqual(moved.rig!.joints[1].pivot, [85, 225]);
  assert.deepEqual(moved.animation!.tracks[0].pivot, [85, 225], 'the turn follows its joint');
  assert.throws(() => editRig(d, motion, rig, { op: 'set', joint: 'shoulder', max: 10 }), /joint limits/);
  assert.throws(() => editRig(d, motion, rig, { op: 'set', joint: 'body', parent: 'shoulder' }), /own children/);
  assert.throws(() => editRig(d, motion, rig, { op: 'set', joint: 'shoulder', parent: 'ghost' }), /parent/i);
  assert.throws(() => editRig(d, motion, rig, { op: 'remove', joint: 'body' }), /Other joints hang/);
  assert.throws(() => editRig(d, motion, rig, { op: 'add', id: 'extra', target: 'box', parent: 'body', pivot: [0, 0] }), /contain its child/);
  assert.equal(editRig(d, motion, rig, { op: 'add', id: 'lid', target: 'box', pivot: [100, 230] }).rig!.joints.length, 3);
  assert.equal(editRig(d, motion, rig, { op: 'remove', joint: 'shoulder' }).rig!.joints.length, 1);
  const solved = readMotion({ duration: 6, tracks: [{ ...motionSource.tracks[0], id: 'walk-v1-a' }] }, d);
  assert.throws(() => editRig(d, solved, readRig(rigSource, d, solved), { op: 'set', joint: 'shoulder', pivot: [91, 229] }), /protected/);
});

test('structure edits are new drafts needing artwork approval; versions can be viewed and restored', async () => {
  const db = openDb();
  const engine = new Engine(db);
  const app = buildApi(engine, {}, new LLMProviderRegistry());
  try {
    const project = createProject(engine, { name: 'Structure', languages: ['en'], formats: ['vertical_9x16'] });
    const board = engine.list(project, { kind: 'storyboard' })[0];
    engine.saveVersion(board.id, { scenes: [{ scene_id: 'motion', target_duration: 6, visual_description: 'The actor moves' }] });
    const base = `/artifacts/${board.id}/animated-svg`;
    const post = (path: string, payload: object) => app.inject({ method: 'POST', url: `${base}/0/${path}`, payload });
    const current = async () => (await app.inject({ url: base })).json()[0];
    const imported = (await post('import', { svg, animation: motionSource, rig: rigSource })).json();
    await post('approve-artwork', { revision: imported.revision });
    await post('approve', { revision: imported.revision });
    const first = (await post('motion/edit', { operation: 'editor', revision: imported.revision, reopen: true, ops: [{ op: 'layer', target: 'box', set: { x: 5 } }] })).json();
    const second = (await post('motion/edit', { operation: 'editor', revision: first.revision, ops: [{ op: 'layer', target: 'box', set: { x: 25 } }] })).json();

    const seen = await app.inject({ url: `${base}/0/revisions/${first.revision}` });
    assert.equal(seen.json().animation.layers.box.x, 5, seen.body);
    assert.equal(seen.json().sameArtwork, true);
    const restored = (await post('motion/edit', { operation: 'restore-revision', revision: second.revision, sourceRevision: first.revision })).json();
    assert.equal(restored.animation.layers.box.x, 5);
    assert.equal((await post('motion/edit', { operation: 'undo', revision: restored.revision })).json().animation.layers.box.x, 25);

    const now = await current();
    const reordered = await post('artwork/edit', { revision: now.revision, operation: 'reorder-layer', target: 'box', to: 'back' });
    assert.equal(reordered.statusCode, 200, reordered.body);
    const edited = await current();
    assert.equal(edited.state, 'draft');
    assert.equal(edited.artworkApproved, false);
    assert.deepEqual(edited.animation, now.animation);
    assert.equal((await post('motion/edit', { operation: 'editor', revision: edited.revision, ops: [{ op: 'layer', target: 'box', set: { x: 1 } }] })).statusCode, 422);
    const rigged = await post('rig/edit', { revision: edited.revision, change: { op: 'set', joint: 'shoulder', max: 30 } });
    assert.equal(rigged.statusCode, 200, rigged.body);
    assert.equal((await current()).rig.joints[1].max, 30);
    assert.equal((await post('rig/edit', { revision: edited.revision, change: { op: 'remove', joint: 'shoulder' } })).json().error.code, 'STALE');
    // the approved revision is still there, untouched
    const history = (await app.inject({ url: `${base}/0/history` })).json();
    assert.equal(history.find((e: { revision: string }) => e.revision === imported.revision).state, 'approved');
    assert.match(drawFrame(parseArtwork((await current()).svg), (await current()).animation, 0, 360, 640), /id="back"/);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM ai_requests').get() as { n: number }).n, 0);
  } finally { await app.close(); db.close(); }
});
