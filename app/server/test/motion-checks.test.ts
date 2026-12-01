import assert from 'node:assert/strict';
import test from 'node:test';
import { applyEditorOps, retimeMotion } from '../src/animation/motion-editor.ts';
import { drawFrame, parseArtwork, prepareFrameRenderer, readMotion, readRig } from '../src/animation/model.ts';
import { MAX_SAMPLES, movingTargets, rateSubject, sampleSubjects, sampleTimes } from '../src/animation/measure.ts';
import { CATEGORIES, runChecks } from '../src/animation/checks.ts';
import { rigCoverage } from '../src/animation/rig-coverage.ts';
import { buildApi } from '../src/api.ts';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { LLMProviderRegistry } from '../src/providers/llm/registry.ts';
import { createProject } from '../src/pipeline.ts';
import { cameraPreset, centreSubject, fitSubject, followSubject, keepInFrame, reduceZoom, shotAt, shotBox, union } from '../../shared/src/motion-camera.ts';
import type { CameraView, ViewBox } from '../../shared/src/motion-camera.ts';
import { arcOps, controlOps, loopOps } from '../../shared/src/motion-controls.ts';

const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 640"><g id="back"><rect width="360" height="640" fill="#112233"/></g><g id="actor"><rect x="80" y="200" width="40" height="60" fill="#ff0000"/><g id="arm"><path d="M120 220 A20 20 0 0 1 160 220 L150 250 Z" fill="#00ff00"/></g></g><g id="still"><circle cx="250" cy="450" r="20" fill="#0000ff"/></g></svg>';
const drawing = parseArtwork(svg);
const canvas: ViewBox = [0, 0, 360, 640];
const rigSource = { joints: [{ id: 'shoulder', target: 'arm', pivot: [120, 220], min: -45, max: 45 }] };
const read = (tracks: object[], extra: object = {}) => readMotion({ duration: 6, tracks, ...extra }, drawing);
const slide = (to: number, y = 0) => ({ target: 'actor', property: 'translate', keys: [{ time: 0, value: [0, 0] }, { time: 6, value: [to, y] }] });
const rate = (m: ReturnType<typeof read>, target = 'actor', from = 0, to = 6) => rateSubject(drawing, m, sampleSubjects(drawing, m, [target], sampleTimes(from, to))[0]);
const check = (m: ReturnType<typeof read>, rig: object | null = rigSource) => {
  const series = sampleSubjects(drawing, m, movingTargets(drawing, m), sampleTimes(0, m.duration));
  return runChecks({ drawing, motion: m, rig: readRig(rig, drawing, m), coverage: rigCoverage(undefined, undefined), easingWarnings: [], series, visibility: series.map((s) => rateSubject(drawing, m, s)) });
};
const ids = (id: string, ancestor: string) => id === ancestor || (id === 'arm' && ancestor === 'actor');

test('subject boxes follow real geometry, including children, arcs and transforms', () => {
  const [s] = sampleSubjects(drawing, read([slide(100)]), ['actor'], [0, 6]);
  assert.deepEqual(s.samples[0].box, { x0: 80, y0: 200, x1: 160, y1: 260 });
  assert.equal(s.samples[1].box!.x0, 180);
  assert.equal(sampleTimes(0, 60).length, MAX_SAMPLES);
});

test('visibility ratings follow the measured movement and the documented steps', () => {
  assert.equal(rate(read([slide(0)])).rating, 'No visible motion');
  assert.equal(rate(read([slide(4)])).rating, 'Subtle');
  assert.equal(rate(read([slide(24)])).rating, 'Moderate');
  assert.equal(rate(read([slide(200)])).rating, 'Strong');
  const fast = read([{ target: 'actor', property: 'translate', keys: [{ time: 0, value: [0, 0] }, { time: 3, value: [0, 0] }, { time: 3.05, value: [200, 0] }, { time: 6, value: [200, 0] }] }]);
  assert.equal(rate(fast).rating, 'Excessive');
  assert.equal(rate(fast, 'actor', 0, 2).rating, 'No visible motion', 'a time range is measured on its own');
  assert.equal(rate(read([slide(200)]), 'still').rating, 'No visible motion', 'other subjects do not move');
  const off = rate(read([{ target: 'actor', property: 'translate', keys: [{ time: 0, value: [900, 0] }, { time: 6, value: [1100, 0] }] }]));
  assert.equal(off.rating, 'No visible motion');
  assert.match(off.note!, /Never visible/);
  const turned = rate(read([{ target: 'arm', property: 'rotate', pivot: [120, 220], keys: [{ time: 0, value: 0 }, { time: 6, value: 40 }] }]));
  assert.ok(Math.abs(turned.rotation_degrees - 40) < 0.5, 'a child turning counts for its subject');
});

test('intensity controls visibly change the measured motion and respect joint limits and protection', () => {
  const m = read([slide(24), { target: 'arm', property: 'rotate', pivot: [120, 220], keys: [{ time: 0, value: 0 }, { time: 3, value: 30 }, { time: 6, value: 0 }] }]);
  const joints = rigSource.joints;
  const strong = controlOps(m, ['actor'], { intensity: 4 }, ids, joints);
  const after = applyEditorOps(drawing, m, readRig(rigSource, drawing, m), strong.ops);
  assert.ok(rate(after).travel_percent > rate(m).travel_percent * 2);
  assert.equal(after.tracks[1].keys[1].value, 45, 'held at the limit');
  assert.match(strong.skipped.join(), /joint limit/);
  assert.deepEqual(controlOps(m, ['actor'], { intensity: 2 }, ids, joints, false).changed, ['actor translate']);
  const solved = read([slide(24), { id: 'walk-v1-a', target: 'arm', property: 'rotate', pivot: [120, 220], keys: [{ time: 0, value: 0 }, { time: 6, value: 5 }] }]);
  const refused = controlOps(solved, ['actor'], { intensity: 2 }, ids, []);
  assert.equal(refused.ops.length, 0);
  assert.match(refused.skipped.join(), /solved|protected/);
});

test('reverse, delay, repeat, speed, anticipation, follow-through, loop and arc edits are valid motion', () => {
  const wave = read([{ target: 'actor', property: 'translate', keys: [{ time: 0, value: [0, 0] }, { time: 2, value: [60, 0], ease: 'easeIn' }, { time: 4, value: [0, 0] }] }]);
  const run = (c: Parameters<typeof controlOps>[2], m = wave) => applyEditorOps(drawing, m, undefined, controlOps(m, ['actor'], c, ids, []).ops).tracks[0].keys;
  assert.deepEqual(run({ reverse: true }).map((k) => [k.time, (k.value as number[])[0], k.ease]), [[0, 0, undefined], [2, 60, undefined], [4, 0, 'easeOut']]);
  assert.deepEqual(run({ delay: 1 }).map((k) => k.time), [1, 3, 5]);
  assert.deepEqual(run({ frequency: 2 }).map((k) => k.time), [0, 1, 2, 3, 4]);
  assert.deepEqual(run({ speed: 2 }).map((k) => k.time), [0, 1, 2]);
  assert.equal((run({ anticipation: 0.2 })[1].value as number[])[0], -12);
  assert.equal((run({ followThrough: 0.2 })[1].value as number[])[0], 72);
  assert.match(controlOps(wave, ['actor'], { delay: 3 }, ids, []).skipped.join(), /past the clip/);
  const one = read([slide(100)]);
  const looped = applyEditorOps(drawing, one, undefined, loopOps(one, ['actor'], ids).ops).tracks[0].keys;
  assert.deepEqual([looped.at(-1)!.value, looped.at(-1)!.time, looped[1].time], [[0, 0], 6, 4.5]);
  const withIntro = read([slide(100)], { segments: { actor: { intro: { preset: 'fade' } } } });
  assert.equal(loopOps(withIntro, ['actor'], ids).ops.length, 0);
  assert.ok(applyEditorOps(drawing, one, undefined, arcOps(one, ['actor'], ids).ops).tracks[0].keys[1].via);
});

test('the camera changes only the picture, the same way in a single frame and in a render', () => {
  const m = read([slide(100)]);
  const filmed = applyEditorOps(drawing, m, undefined, [{ op: 'view-key', time: 6, x: 90, y: 160, zoom: 2, start: { x: 180, y: 320, zoom: 1 } }]);
  assert.deepEqual(filmed.view!.keys.map((k) => [k.time, k.zoom]), [[0, 1], [6, 2]]);
  assert.deepEqual(filmed.tracks, m.tracks);
  assert.match(drawFrame(drawing, filmed, 6, 360, 640), /^<svg viewBox="0 0 180 320"/);
  assert.equal(prepareFrameRenderer(drawing, filmed, 360, 640)(3), drawFrame(drawing, filmed, 3, 360, 640));
  assert.equal(applyEditorOps(drawing, filmed, undefined, [{ op: 'view', keys: null }]).view, undefined);
  assert.equal(retimeMotion(drawing, filmed, undefined, 3).view!.keys[1].time, 3);
  assert.throws(() => applyEditorOps(drawing, filmed, undefined, [{ op: 'view-move', from: 6, to: 0 }]), /already at that time/);
  assert.throws(() => applyEditorOps(drawing, m, undefined, [{ op: 'view-key', time: 2, x: 0, y: 0, zoom: 20, start: { x: 0, y: 0, zoom: 1 } }]), /zoom/);
});

test('framing fixes deterministically bring a leaving subject back without touching its motion', () => {
  const m = read([slide(100)], { view: { keys: [{ time: 0, x: 100, y: 230, zoom: 3 }] } });
  const samples = sampleSubjects(drawing, m, ['actor'], sampleTimes(0, 6))[0].samples.map((s) => ({ time: s.time, box: s.box! }));
  const inside = (view: CameraView) => samples.every((s) => { const w = shotBox(shotAt(view, s.time, canvas), canvas); return s.box.x0 >= w.x0 - 0.5 && s.box.x1 <= w.x1 + 0.5 && s.box.y0 >= w.y0 - 0.5 && s.box.y1 <= w.y1 + 0.5; });
  assert.equal(inside(m.view!), false);
  for (const view of [fitSubject(samples, canvas)!, keepInFrame(m.view, samples, canvas)!, followSubject(samples, canvas, 3)!]) {
    assert.equal(inside(view), true);
    const fixed = applyEditorOps(drawing, m, undefined, [{ op: 'view', keys: view.keys }]);
    assert.deepEqual(fixed.tracks, m.tracks);
  }
  assert.deepEqual(fitSubject(samples, canvas), fitSubject(samples, canvas));
  const all = union(samples.map((s) => s.box))!;
  assert.equal(centreSubject(m.view, samples, canvas)!.keys[0].zoom, 3);
  assert.ok(Math.abs(centreSubject(m.view, samples, canvas)!.keys[0].y - (all.y0 + all.y1) / 2) < 1);
  assert.equal(reduceZoom(m.view!, canvas).keys[0].zoom, 2.4);
  assert.equal(cameraPreset('push-in', 6, canvas).keys[1].zoom, 1.3);
});

test('checks name the subject and time, offer only honest fixes and never pass what they cannot examine', () => {
  const checks = check(read([slide(400)]), null);
  assert.deepEqual(new Set(checks.map((c) => c.category)), new Set(Object.keys(CATEGORIES)));
  for (const category of ['foot-sliding', 'ground', 'balance', 'joint-limits', 'rig-plan']) assert.equal(checks.find((c) => c.category === category)!.status, 'na', category);
  const leaving = check(read([{ target: 'actor', property: 'translate', keys: [{ time: 0, value: [0, 0] }, { time: 3, value: [260, 0] }, { time: 6, value: [0, 0] }] }]), null);
  const clip = leaving.find((c) => c.category === 'clipping')!;
  assert.equal(clip.status, 'warning');
  assert.equal(clip.target, 'actor');
  assert.ok(clip.time! > 0 && clip.fixes!.includes('camera-fit'));
  // walking off the edge and staying away is an intended exit
  assert.equal(check(read([slide(600)]), null).find((c) => c.category === 'clipping')!.status, 'passed');
  const zoomed = check(read([slide(20)], { view: { keys: [{ time: 0, x: 130, y: 230, zoom: 3 }] } }), null);
  assert.ok(!zoomed.some((c) => ['framing', 'clipping'].includes(c.category) && c.target === 'still'), 'scenery behind a camera is not a clipping fault');
  assert.ok(leaving.some((c) => c.category === 'mechanical' && c.fixes!.includes('arc')));
  assert.ok(check(read([slide(100)]), null).some((c) => c.category === 'loop' && c.fixes!.includes('loop')));
  const feet = { joints: [{ id: 'left_foot', target: 'arm', pivot: [140, 250] }] };
  const sliding = check(read([slide(300)]), feet);
  const foot = sliding.find((c) => c.category === 'foot-sliding')!;
  assert.equal(foot.status, 'error');
  assert.equal(foot.fixes, undefined);
  assert.match(foot.unavailable!, /solved/);
});

test('the checks API judges proposed edits without saving them or calling AI', async () => {
  const db = openDb();
  const engine = new Engine(db);
  const app = buildApi(engine, {}, new LLMProviderRegistry());
  try {
    const project = createProject(engine, { name: 'Checks', languages: ['en'], formats: ['vertical_9x16'] });
    const board = engine.list(project, { kind: 'storyboard' })[0];
    engine.saveVersion(board.id, { scenes: [{ scene_id: 'motion', target_duration: 6, visual_description: 'The actor moves' }] });
    const base = `/artifacts/${board.id}/animated-svg`;
    const post = (path: string, payload: object) => app.inject({ method: 'POST', url: `${base}/0/${path}`, payload });
    const imported = (await post('import', { svg, animation: { duration: 6, tracks: [slide(4)] } })).json();
    const now = await post('motion/checks', { revision: imported.revision, targets: ['actor'] });
    assert.equal(now.statusCode, 200, now.body);
    assert.equal(now.json().overall, 'Subtle');
    const after = (await post('motion/checks', { revision: imported.revision, targets: ['actor'], ops: [{ op: 'set-track', target: 'actor', property: 'translate', keys: [{ time: 0, value: [0, 0] }, { time: 6, value: [120, 0] }] }] })).json();
    assert.equal(after.overall, 'Strong');
    assert.equal(after.providerCalls, 0);
    assert.deepEqual((await app.inject({ url: base })).json()[0].animation, imported.animation);
    assert.equal((await post('motion/checks', { revision: imported.revision, from: 5, to: 9 })).statusCode, 422);
    assert.equal((await post('motion/checks', { revision: 'old' })).json().error.code, 'STALE');
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM ai_requests').get() as { n: number }).n, 0);
  } finally { await app.close(); db.close(); }
});
