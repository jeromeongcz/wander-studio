import assert from 'node:assert/strict';
import test from 'node:test';
import { applyEditorOps, retimeMotion } from '../src/animation/motion-editor.ts';
import { drawFrame, parseArtwork, prepareFrameRenderer, readMotion, readRig } from '../src/animation/model.ts';
import { poseAt } from '../src/animation/pose.ts';
import { buildApi } from '../src/api.ts';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { LLMProviderRegistry } from '../src/providers/llm/registry.ts';
import { createProject } from '../src/pipeline.ts';
import { applyMotionOps } from '../../shared/src/motion-ops.ts';
import { layerAttributes, sampleNumber } from '../../shared/src/motion-eval.ts';

const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 640"><g id="back"><rect x="0" y="0" width="360" height="640" fill="#112233"/></g><g id="actor" transform="translate(5 0)"><rect x="80" y="200" width="40" height="60" fill="#ff0000"/><g id="arm"><rect x="82" y="220" width="16" height="30" fill="#00ff00"/></g></g></svg>';
const drawing = parseArtwork(svg);
const source = { duration: 6, tracks: [{ target: 'actor', property: 'translate', keys: [{ time: 0, value: [0, 0] }, { time: 6, value: [60, 0], ease: 'smooth' }] }] };
const rigSource = { joints: [{ id: 'body', target: 'actor', pivot: [100, 230] }, { id: 'shoulder', target: 'arm', parent: 'body', pivot: [90, 220], min: -45, max: 45 }] };
const motion = readMotion(source, drawing);
const rig = readRig(rigSource, drawing, motion)!;
const trackId = motion.tracks[0].id!;
const pose = (m: typeof motion, t: number) => Object.fromEntries(poseAt(drawing, m, rig, t).map((p) => [p.id, p]));

test('motion without base placements is saved and drawn exactly as before', () => {
  assert.equal('layers' in motion, false);
  assert.equal('layers' in readMotion({ ...source, layers: {} }, drawing), false);
  assert.equal(drawFrame(drawing, motion, 3, 360, 640).includes('transform="translate(5 0) translate(30 0)"'), true);
});

test('moving a character keeps its body parts and rig together, in parent coordinates', () => {
  const moved = applyEditorOps(drawing, motion, rig, [{ op: 'layer', target: 'actor', set: { x: 40, y: -10 } }]);
  for (const t of [0, 3, 6]) {
    for (const joint of ['body', 'shoulder']) {
      assert.ok(Math.abs(pose(moved, t)[joint].x - pose(motion, t)[joint].x - 40) < 1e-6);
      assert.ok(Math.abs(pose(moved, t)[joint].y - pose(motion, t)[joint].y + 10) < 1e-6);
    }
  }
  assert.deepEqual(moved.tracks, motion.tracks);
});

test('rotating and resizing about a pivot leaves the pivot in place and scales the parts around it', () => {
  const pivot: [number, number] = [105, 230];
  const turned = applyEditorOps(drawing, motion, rig, [{ op: 'layer', target: 'actor', set: { rotate: 90, scale: [2, 2], pivot } }]);
  // the body joint draws at (105, 230) at time 0, which is the pivot
  assert.ok(Math.hypot(pose(turned, 0).body.x - 105, pose(turned, 0).body.y - 230) < 1e-6);
  const before = Math.hypot(pose(motion, 0).shoulder.x - 105, pose(motion, 0).shoulder.y - 230);
  assert.ok(Math.abs(Math.hypot(pose(turned, 0).shoulder.x - 105, pose(turned, 0).shoulder.y - 230) - before * 2) < 1e-6);
});

test('render frames, single frames and inspection use the same base placement', () => {
  const edited = applyEditorOps(drawing, motion, rig, [{ op: 'layer', target: 'back', set: { opacity: 0.5, hidden: true } }, { op: 'layer', target: 'arm', set: { rotate: 20, pivot: [90, 220] } }]);
  const frame = drawFrame(drawing, edited, 2, 360, 640);
  assert.equal(prepareFrameRenderer(drawing, edited, 360, 640)(2), frame);
  assert.match(frame, /id="back" opacity="0.5" display="none" visibility="hidden"/);
  assert.match(frame, /id="arm" transform="translate\(90 220\) rotate\(20\) translate\(-90 -220\)"/);
  // resetting returns the motion to its untouched form
  const reset = applyEditorOps(drawing, edited, rig, [{ op: 'layer', target: 'back', set: null }, { op: 'layer', target: 'arm', set: { rotate: 0 } }]);
  assert.deepEqual(reset, motion);
});

test('joint limits hold for base turning and keyframes', () => {
  assert.throws(() => applyEditorOps(drawing, motion, rig, [{ op: 'layer', target: 'arm', set: { rotate: 50, pivot: [90, 220] } }]), /joint limits/);
  assert.throws(() => applyEditorOps(drawing, motion, rig, [{ op: 'key', target: 'arm', property: 'rotate', time: 2, value: 50 }]), /joint limits/);
  const keyed = applyEditorOps(drawing, motion, rig, [{ op: 'key', target: 'arm', property: 'rotate', time: 2, value: 30 }]);
  assert.deepEqual(keyed.tracks[1].keys.map((k) => [k.time, k.value]), [[0, 0], [2, 30]]);
  assert.deepEqual(keyed.tracks[1].pivot, [90, 220]);
});

test('keyframes can be added, moved, deleted and pasted; invalid timing changes nothing', () => {
  const added = applyEditorOps(drawing, motion, rig, [{ op: 'key', target: 'actor', property: 'translate', time: 2, value: [5, 5], ease: 'easeIn' }]);
  assert.deepEqual(added.tracks[0].keys.map((k) => k.time), [0, 2, 6]);
  const moved = applyEditorOps(drawing, added, rig, [{ op: 'move-key', trackId, from: 2, to: 4 }]);
  assert.deepEqual(sampleNumber(moved.tracks[0].keys, 4), [5, 5]);
  assert.deepEqual(applyEditorOps(drawing, moved, rig, [{ op: 'delete-key', trackId, time: 4 }]).tracks[0].keys, motion.tracks[0].keys);
  for (const ops of [
    [{ op: 'move-key', trackId, from: 2, to: 6 }],
    [{ op: 'move-key', trackId, from: 2, to: 7 }],
    [{ op: 'key', target: 'actor', property: 'translate', time: -1, value: [0, 0] }],
    [{ op: 'delete-key', trackId, time: 3 }],
    [{ op: 'delete-track', trackId }],
    [{ op: 'duration', duration: 1 }],
    [{ op: 'shift-track', trackId, offset: 1 }],
    [{ op: 'key', target: 'missing', property: 'translate', time: 1, value: [0, 0] }],
    [{ op: 'layer', target: 'actor', set: { skew: 2 } }],
  ]) assert.throws(() => applyEditorOps(drawing, added, rig, ops), Error, JSON.stringify(ops));
});

test('tracks trim, shift and carry appear and disappear timing', () => {
  const trimmed = applyEditorOps(drawing, motion, rig, [{ op: 'trim-track', trackId, start: 1, end: 4 }]);
  assert.deepEqual(trimmed.tracks[0].keys.map((k) => k.time), [1, 4]);
  assert.deepEqual(applyEditorOps(drawing, trimmed, rig, [{ op: 'shift-track', trackId, offset: 2 }]).tracks[0].keys.map((k) => k.time), [3, 6]);
  const timed = applyEditorOps(drawing, motion, rig, [{ op: 'visibility', target: 'arm', appear: 1, disappear: 5 }]);
  const shown = (t: number) => !/id="arm"[^>]*display="none"/.test(drawFrame(drawing, timed, t, 360, 640));
  assert.deepEqual([0, 0.99, 1, 4.99, 5, 6].map(shown), [false, false, true, true, false, false]);
  const longer = applyEditorOps(drawing, timed, rig, [{ op: 'duration', duration: 8 }]);
  assert.equal(longer.duration, 8);
  assert.equal(longer.tracks[1].keys.at(-1)!.time, 8);
  assert.deepEqual(applyEditorOps(drawing, timed, rig, [{ op: 'visibility', target: 'arm', appear: 0, disappear: 6 }]), motion);
});

test('solved joint motion is protected while the whole character can still be placed', () => {
  const solved = readMotion({ duration: 6, tracks: [...source.tracks, { id: 'walk-v1-fixture', target: 'arm', property: 'rotate', pivot: [90, 220], keys: [{ time: 0, value: 0 }, { time: 6, value: 10 }] }] }, drawing);
  for (const ops of [
    [{ op: 'move-key', trackId: 'walk-v1-fixture', from: 6, to: 5 }],
    [{ op: 'delete-track', trackId: 'walk-v1-fixture' }],
    [{ op: 'layer', target: 'arm', set: { x: 4 } }],
    [{ op: 'layer', target: 'actor', set: { scale: [2, 1] } }],
    [{ op: 'key', target: 'actor', property: 'translate', time: 2, value: [1, 1] }],
  ]) assert.throws(() => applyEditorOps(drawing, solved, undefined, ops), /solved|resized evenly/, JSON.stringify(ops));
  const placed = applyEditorOps(drawing, solved, undefined, [{ op: 'layer', target: 'actor', set: { x: 20, scale: [1.5, 1.5], pivot: [100, 230] } }]);
  assert.deepEqual(placed.tracks, solved.tracks);
});

test('base placements survive other local edits', () => {
  const placed = applyEditorOps(drawing, motion, rig, [{ op: 'layer', target: 'actor', set: { x: 12 } }]);
  assert.deepEqual(retimeMotion(drawing, placed, rig, 8).layers, placed.layers);
});

test('the preview math is the saved math', () => {
  const ops = [{ op: 'layer' as const, target: 'actor', set: { x: 3 } }, { op: 'key' as const, target: 'actor', property: 'translate' as const, time: 2, value: [9, 9] as [number, number] }];
  const preview = applyMotionOps(motion, ops, () => false);
  const saved = applyEditorOps(drawing, motion, rig, ops);
  assert.deepEqual(readMotion(preview, drawing), saved);
  assert.equal(layerAttributes({ transform: 'translate(5 0)' }, { translate: 'translate(1 1)' }, { x: 3 }).transform, 'translate(3 0) translate(5 0) translate(1 1)');
});

test('the API saves one revision per edit, with durable undo, redo, restore, reopening and stale protection', async () => {
  const db = openDb();
  const engine = new Engine(db);
  const app = buildApi(engine, {}, new LLMProviderRegistry());
  try {
    const project = createProject(engine, { name: 'Editor', languages: ['en'], formats: ['vertical_9x16'] });
    const board = engine.list(project, { kind: 'storyboard' })[0];
    engine.saveVersion(board.id, { scenes: [{ scene_id: 'motion', target_duration: 6, visual_description: 'The actor moves' }] });
    const base = `/artifacts/${board.id}/animated-svg`;
    const post = (path: string, payload: object) => app.inject({ method: 'POST', url: `${base}/0/${path}`, payload });
    const current = async () => (await app.inject({ url: base })).json()[0];
    const imported = (await post('import', { svg, animation: source, rig: rigSource })).json();
    await post('approve-artwork', { revision: imported.revision });
    await post('approve', { revision: imported.revision });
    const move = { operation: 'editor', ops: [{ op: 'layer', target: 'actor', set: { x: 30 } }] };

    const blocked = await post('motion/edit', { ...move, revision: imported.revision });
    assert.equal(blocked.json().error.code, 'PROTECTED', blocked.body);
    assert.equal((await current()).state, 'approved');

    const first = await post('motion/edit', { ...move, revision: imported.revision, reopen: true });
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().animation.layers.actor.x, 30);
    assert.deepEqual(first.json().history, { original: imported.revision, undo: [imported.revision], redo: [] });
    // a second window still holding the old revision cannot overwrite
    assert.equal((await post('motion/edit', { ...move, revision: imported.revision, reopen: true })).json().error.code, 'STALE');
    // an invalid edit saves nothing
    const invalid = await post('motion/edit', { operation: 'editor', revision: first.json().revision, ops: [{ op: 'layer', target: 'arm', set: { rotate: 200 } }] });
    assert.equal(invalid.statusCode, 422, invalid.body);
    assert.equal((await current()).revision, first.json().revision);

    const second = (await post('motion/edit', { operation: 'editor', revision: first.json().revision, ops: [{ op: 'key', target: 'actor', property: 'translate', time: 3, value: [4, 4] }] })).json();
    const undone = (await post('motion/edit', { operation: 'undo', revision: second.revision })).json();
    assert.deepEqual(undone.animation, first.json().animation);
    const undoneAgain = (await post('motion/edit', { operation: 'undo', revision: undone.revision })).json();
    assert.deepEqual(undoneAgain.animation, imported.animation);
    assert.equal((await post('motion/edit', { operation: 'undo', revision: undoneAgain.revision })).statusCode, 422);
    // reload: the trail is part of the saved scene
    assert.deepEqual((await current()).history, undoneAgain.history);
    const redone = (await post('motion/edit', { operation: 'redo', revision: undoneAgain.revision })).json();
    assert.deepEqual(redone.animation, first.json().animation);
    const original = (await post('motion/edit', { operation: 'restore-original', revision: redone.revision })).json();
    assert.deepEqual(original.animation, imported.animation);
    assert.deepEqual(original.history.redo, []);

    const saved = await current();
    assert.equal(saved.svg, imported.svg);
    assert.equal(saved.artworkHash, imported.artworkHash);
    assert.equal(saved.artworkApproved, true);
    assert.equal(saved.state, 'draft');
    const history = (await app.inject({ url: `${base}/0/history` })).json();
    assert.equal(history.find((e: { revision: string }) => e.revision === imported.revision).state, 'approved');
    const approved = await post('approve', { revision: saved.revision });
    assert.equal(approved.json().state, 'approved', approved.body);
    assert.equal((await post('motion/edit', { operation: 'undo', revision: saved.revision })).json().error.code, 'PROTECTED');
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM ai_requests').get() as { n: number }).n, 0);
  } finally { await app.close(); db.close(); }
});
