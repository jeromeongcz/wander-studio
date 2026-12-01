// Compatibility and consistency of the Motion Editor with what existed before it (ME-15).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { Resvg } from '@resvg/resvg-js';
import { addCharacters, addInteractions, addPhysics, applyEditorOps } from '../src/animation/motion-editor.ts';
import { drawFrame, parseArtwork, prepareFrameRenderer, readMotion, sampleTrack } from '../src/animation/model.ts';
import { renderAnimatedSvg } from '../src/animation/render.ts';
import { ffmpegBinary } from '../src/media.ts';
import { buildApi } from '../src/api.ts';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { LLMProviderRegistry } from '../src/providers/llm/registry.ts';
import { newResearchContent } from '../src/studios/research.ts';
import { sampleText } from '../../shared/src/motion-eval.ts';
import { LEGACY_CASES } from './fixtures/legacy-motion.ts';

const expected = JSON.parse(readFileSync(new URL('./fixtures/legacy-motion-frames.json', import.meta.url), 'utf8'));
const sha = (value: string) => createHash('sha256').update(value);

test('motion saved before the Motion Editor reads and draws byte for byte as it did', () => {
  for (const [name, c] of Object.entries(LEGACY_CASES)) {
    const drawing = parseArtwork(c.svg), motion = readMotion(c.motion, drawing);
    const frames = createHash('sha256');
    const prepared = prepareFrameRenderer(drawing, motion, drawing.size[0], drawing.size[1]);
    for (let i = 0; i <= 120; i++) {
      const t = (motion.duration * i) / 120, frame = drawFrame(drawing, motion, t, drawing.size[0], drawing.size[1]);
      if (i % 20 === 0) assert.equal(prepared(t), frame, `${name}: export and single frames agree`);
      frames.update(frame);
    }
    assert.equal(frames.digest('hex'), expected[name].frames, `${name} frames`);
    assert.equal(sha(JSON.stringify(motion)).digest('hex'), expected[name].motion, `${name} saved form`);
    // reading the saved form again adds nothing
    assert.deepEqual(readMotion(motion, drawing), motion, name);
  }
});

test('the browser preview mixes paint and path shapes as the renderer does', () => {
  const c = LEGACY_CASES.tracks, drawing = parseArtwork(c.svg), motion = readMotion(c.motion, drawing);
  const numbers = (text: string) => text.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
  const colour = (text: string) => (text.startsWith('#') ? [1, 3, 5].map((i) => Number.parseInt(text.slice(i, i + 2), 16)) : numbers(text).slice(0, 3));
  for (const track of motion.tracks.filter((t) => ['path', 'fill', 'stroke', 'visibility'].includes(t.property))) {
    for (let i = 0; i <= 100; i++) {
      const t = i / 20, renderer = String(sampleTrack(track, t)), preview = sampleText(track.property, track.keys, t);
      if (track.property === 'visibility') assert.equal(preview, renderer);
      else if (track.property === 'path') numbers(renderer).forEach((v, j) => assert.ok(Math.abs(v - numbers(preview)[j]) < 0.01, `path at ${t}`));
      else colour(renderer).forEach((v, j) => assert.ok(Math.abs(v - colour(preview)[j]) <= 1, `${track.property} at ${t}: ${renderer} ${preview}`));
    }
  }
});

test('effects worked out from keyframes are refused for layers the editor has moved, not computed wrongly', () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 600"><g id="ball"><circle cx="50" cy="50" r="10"/></g><g id="a"><rect x="40" y="300" width="20" height="20"/></g><g id="b"><rect x="300" y="300" width="20" height="20"/></g></svg>';
  const drawing = parseArtwork(svg);
  const motion = readMotion({ duration: 4, tracks: [{ target: 'b', property: 'translate', keys: [{ time: 0, value: [0, 0] }, { time: 4, value: [-10, 0] }] }] }, drawing);
  const approach = [{ kind: 'approach', actor: 'a', target: 'b', start: 0, end: 2 }];
  const drop = [{ kind: 'drop', target: 'ball' }];
  assert.ok(addCharacters(drawing, motion, undefined, approach).animation);
  const moved = applyEditorOps(drawing, motion, undefined, [{ op: 'layer', target: 'b', set: { x: -100 } }, { op: 'segment', target: 'ball', slot: 'main', effect: { preset: 'float' } }]);
  assert.throws(() => addCharacters(drawing, moved, undefined, approach), /b has a placement/);
  assert.throws(() => addPhysics(drawing, moved, undefined, drop), /ball has a placement/);
  assert.throws(() => addInteractions(drawing, moved, undefined, { cast_shadow: { target: 'a', source: 'b' } }), /b has a placement/);
  // hiding or fading a layer does not move it
  const faded = applyEditorOps(drawing, motion, undefined, [{ op: 'layer', target: 'b', set: { opacity: 0.5 } }]);
  assert.equal(addCharacters(drawing, faded, undefined, approach).animation.layers!.b.opacity, 0.5);
});

test('a render of editor motion matches the preview stills of the same moments', async () => {
  const c = LEGACY_CASES.tracks, drawing = parseArtwork(c.svg);
  const motion = applyEditorOps(drawing, readMotion(c.motion, drawing), undefined, [
    { op: 'layer', target: 'grass', set: { y: -30 } },
    { op: 'segment', target: 'actor', slot: 'intro', effect: { preset: 'fly', duration: 1 }, pivot: [110, 330] },
    { op: 'segment', target: 'actor', slot: 'outro', effect: { preset: 'shrink', duration: 1 }, pivot: [110, 330] },
    { op: 'key', target: 'sky', property: 'translate', time: 5, value: [40, 20], curve: [0.4, 0, 0.6, 1], via: [0, 60] },
    { op: 'view', keys: [{ time: 0, x: 200, y: 300, zoom: 1 }, { time: 5, x: 150, y: 330, zoom: 1.6, ease: 'smooth' }] },
  ]);
  const dir = mkdtempSync(join(tmpdir(), 'wander-consistency-')), mp4 = join(dir, 'scene.mp4');
  const width = 200, height = 300, fps = 15;
  const frameAt = prepareFrameRenderer(drawing, motion, width, height);
  await renderAnimatedSvg({ outputPath: mp4, width, height, fps, durationSeconds: 5, backend: 'resvg', frameAt, assertSafeSvg: parseArtwork });
  const difference = (frame: number, time: number) => {
    const video = execFileSync(ffmpegBinary(), ['-v', 'error', '-i', mp4, '-vf', `select=eq(n\\,${frame})`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: 4e6 });
    const still = new Resvg(drawFrame(drawing, motion, time, width, height), { background: '#000' }).render().pixels;
    let sum = 0;
    for (let p = 0; p < width * height; p++) for (let ch = 0; ch < 3; ch++) sum += Math.abs(video[p * 3 + ch] - still[p * 4 + ch]);
    return sum / (width * height * 3);
  };
  for (const frame of [0, 7, 34, 68]) assert.ok(difference(frame, frame / fps) < 4, `frame ${frame}: ${difference(frame, frame / fps)}`);
  assert.ok(difference(7, 4.5) > 8, 'the comparison notices a different moment');
});

test('a scene saved by an earlier version loads unchanged, and editing one scene touches nothing else', { timeout: 120_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'wander-compat-'));
  const db = openDb(), engine = new Engine(db), app = buildApi(engine, { root }, new LLMProviderRegistry());
  const ok = async (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) => {
    const res = await app.inject({ method, url, payload });
    assert.ok(res.statusCode < 300, `${method} ${url}: ${res.statusCode} ${res.body.slice(0, 600)}`);
    return res.json();
  };
  try {
    const project = await ok('POST', '/projects', { name: 'Compatibility', languages: ['en'], formats: ['vertical_9x16'] });
    const one = (kind: string) => engine.list(project.id).find((a) => a.kind === kind)!;
    const approve = async (id: string) => { await ok('POST', `/artifacts/${id}/submit`); await ok('POST', `/artifacts/${id}/approve`, {}); };
    const research = newResearchContent('A lantern');
    await ok('PUT', `/artifacts/${one('research').id}/content`, { content: { ...research, sources: [{ id: 's', url: 'https://example.org/fixture' }], checklist: research.checklist.map((c: object) => ({ ...c, done: true })) } });
    await approve(one('research').id);
    const sections = [{ id: 'h', kind: 'hook', text: 'A lantern swings.' }, { id: 'm', kind: 'main', text: 'It stops.' }];
    await ok('PUT', `/artifacts/${one('script_base').id}/content`, { content: { title: 'Lantern', lang: 'en', preset: 'short_lt30', sections } });
    await approve(one('script_base').id);
    await ok('POST', `/artifacts/${one('script_lang').id}/seed-from-base`);
    await approve(one('script_lang').id);
    const board = one('storyboard');
    await ok('POST', `/artifacts/${board.id}/seed-storyboard`, { scene_seconds: 5 });
    const seeded = await ok('GET', `/artifacts/${board.id}`);
    await ok('PUT', `/artifacts/${board.id}/content`, { content: { ...seeded.content, scenes: seeded.content.scenes.slice(0, 2).map((s: object) => ({ ...s, draft: false, target_duration: 0.5, visual_description: 'A lantern', camera: { movement: 'static' } })) } });
    await approve(board.id);
    await ok('PUT', `/artifacts/${one('animation_direction').id}/content`, { content: { schema: 1, mode: 'static', scenes: [] } });
    await approve(one('animation_direction').id);

    const base = `/artifacts/${board.id}/animated-svg`;
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 640"><g id="sky"><rect width="360" height="640" fill="#112233"/></g><g id="lantern"><circle cx="180" cy="300" r="40" fill="#ffcc00"/></g></svg>';
    const animation = { duration: 0.5, tracks: [{ target: 'lantern', property: 'translate', keys: [{ time: 0, value: [0, 0] }, { time: 0.5, value: [60, 0] }] }] };
    const scenes = async () => ok('GET', base) as Promise<any[]>;
    for (const i of [0, 1]) {
      const imported = await ok('POST', `${base}/${i}/import`, { svg, animation });
      await ok('POST', `${base}/${i}/approve`, { revision: imported.revision });
    }
    // strip what earlier versions never stored, as an old database would hold it
    const rows = db.prepare('SELECT scene_id, package_json FROM animated_svg_scenes WHERE storyboard_id=?').all(board.id) as { scene_id: string; package_json: string }[];
    for (const row of rows) {
      const { history: _h, dependencyInputs: _d, artworkHash: _a, artworkSource: _s, ...old } = JSON.parse(row.package_json);
      db.prepare('UPDATE animated_svg_scenes SET package_json=? WHERE scene_id=?').run(JSON.stringify(old), row.scene_id);
      db.prepare('UPDATE animated_svg_revisions SET package_json=? WHERE scene_id=? AND revision=?').run(JSON.stringify(old), row.scene_id, old.revision);
    }
    const stored = () => (db.prepare('SELECT scene_id, package_json FROM animated_svg_scenes WHERE storyboard_id=? ORDER BY scene_id').all(board.id) as { scene_id: string; package_json: string }[]).map((r) => r.package_json);
    const before = stored();
    const loaded = await scenes();
    assert.deepEqual(loaded.map((s) => s.state), ['approved', 'approved']);
    await ok('POST', `${base}/0/motion/checks`, { revision: loaded[0].revision });
    await ok('GET', `${base}/0/motion-timeline`);
    await ok('GET', `${base}/0/revisions/${loaded[0].revision}`);
    assert.deepEqual(stored(), before, 'opening, checking and viewing change nothing');

    const render = await ok('POST', `${base}/0/render`, { revision: loaded[0].revision, preset: 'draft' });
    // an edit cannot slip in under a queued render
    const raced = await app.inject({ method: 'POST', url: `${base}/0/motion/edit`, payload: { operation: 'editor', revision: loaded[0].revision, reopen: true, ops: [{ op: 'layer', target: 'lantern', set: { x: 5 } }] } });
    assert.equal(raced.json().error.code, 'BUSY', raced.body);
    let job = await ok('GET', `/jobs/${render.job.id}`);
    for (let n = 0; n < 400 && ['queued', 'running'].includes(job.state); n++) { await delay(100); job = await ok('GET', `/jobs/${job.id}`); }
    assert.equal(job.state, 'succeeded', JSON.stringify(job));
    const attached = await ok('POST', `${base}/0/attach`, { revision: loaded[0].revision });
    await ok('POST', `/assets/${attached.assetId}/approve`);
    const sceneAsset = engine.list(project.id, { kind: 'scene_asset' }).find((a) => a.scene_id === rows[0].scene_id) ?? one('scene_asset');
    await approve(sceneAsset.id);

    const states = () => Object.fromEntries(engine.list(project.id).map((a) => [a.id, `${a.state}:${a.current_version_id}`]));
    const artifacts = states(), other = (await scenes())[1];
    const asset = await ok('GET', `/assets/${attached.assetId}`);
    const current = (await scenes())[0];
    const edit = await ok('POST', `${base}/0/motion/edit`, { operation: 'editor', revision: current.revision, reopen: true, ops: [{ op: 'layer', target: 'lantern', set: { x: 25 } }] });
    assert.equal(edit.state, 'draft');
    assert.deepEqual(states(), artifacts, 'no approved artifact is invalidated by a draft edit');
    assert.deepEqual((await scenes())[1], other, 'the other scene is untouched');
    assert.deepEqual(await ok('GET', `/assets/${attached.assetId}`), asset, 'the attached clip is untouched');
    assert.equal((await scenes())[0].svg, current.svg, 'artwork is not regenerated');
    const history = await ok('GET', `${base}/0/history`);
    assert.ok(history.some((h: { revision: string; state: string }) => h.revision === current.revision && h.state === 'attached'));
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM ai_requests').get() as { n: number }).n, 0);
  } finally { await app.close(); db.close(); }
});
