import assert from 'node:assert/strict';
import test from 'node:test';
import { adjustMotion, amplifyMotion, applyEditorOps, correctMotion, retimeMotion } from '../src/animation/motion-editor.ts';
import { drawFrame, parseArtwork, prepareFrameRenderer, readMotion, readRig } from '../src/animation/model.ts';
import { poseAt } from '../src/animation/pose.ts';
import { buildApi } from '../src/api.ts';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { LLMProviderRegistry } from '../src/providers/llm/registry.ts';
import { createProject } from '../src/pipeline.ts';
import { curveProgress, sampleNumber } from '../../shared/src/motion-eval.ts';
import { INTRO_PRESETS, MAIN_PRESETS, OUTRO_PRESETS, segmentState } from '../../shared/src/motion-segments.ts';
import type { Effect } from '../../shared/src/motion-segments.ts';

const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 640"><g id="back"><rect width="360" height="640" fill="#112233"/></g><g id="actor"><rect x="80" y="200" width="40" height="60" fill="#ff0000"/><g id="arm"><rect x="82" y="220" width="16" height="30" fill="#00ff00"/></g></g><g id="other"><rect x="250" y="400" width="30" height="30" fill="#0000ff"/></g></svg>';
const drawing = parseArtwork(svg);
const source = { duration: 6, tracks: [{ target: 'actor', property: 'translate', keys: [{ time: 0, value: [0, 0] }, { time: 6, value: [60, 0], ease: 'smooth' }] }] };
const rigSource = { joints: [{ id: 'body', target: 'actor', pivot: [100, 230] }, { id: 'shoulder', target: 'arm', parent: 'body', pivot: [90, 220], min: -45, max: 45 }] };
const motion = readMotion(source, drawing);
const rig = readRig(rigSource, drawing, motion)!;
const pivot: [number, number] = [100, 230];
const size: [number, number] = [360, 640];
const segment = (m: typeof motion, slot: 'intro' | 'main' | 'outro', effect: Effect | null, target = 'actor') =>
  applyEditorOps(drawing, m, rig, [{ op: 'segment', target, slot, effect, pivot }]);

test('every preset starts or ends at rest, so segments never make the subject jump', () => {
  for (const [slot, presets] of [['intro', INTRO_PRESETS], ['outro', OUTRO_PRESETS], ['main', MAIN_PRESETS]] as const) {
    for (const preset of presets) {
      const edited = segment(motion, slot, { preset, ...(preset === 'custom' ? { x: 40, rotate: 20, scale: 0.5 } : {}), ...(slot === 'main' ? { start: 1, duration: 4 } : {}) });
      const subject = edited.segments!.actor;
      const state = (t: number) => segmentState(subject, 6, t, size);
      const [from, to] = slot === 'intro' ? [0, 1] : slot === 'outro' ? [5, 6] : [1, 5];
      const near = (t: number) => { const s = state(t); return !s || (Math.hypot(s.x, s.y) < 0.5 && Math.abs(s.rotate % 360) < 0.5 && Math.abs(s.scale[0] - 1) < 0.01 && Math.abs(s.scale[1] - 1) < 0.01 && Math.abs(s.opacity - 1) < 0.01); };
      if (slot !== 'outro') assert.ok(near(to + (slot === 'main' ? 0 : 1e-6)), `${slot} ${preset} rests at its end`);
      if (slot !== 'intro') assert.ok(near(from + 1e-4), `${slot} ${preset} leaves rest smoothly`);
      assert.ok([0.25, 0.5, 0.75].some((p) => !near(from + (to - from) * p * (slot === 'main' ? 0.9 : 1))), `${slot} ${preset} moves`);
    }
  }
});

test('intro and outro have independent timing around the preserved main motion of one subject', () => {
  let edited = segment(motion, 'intro', { preset: 'fly', direction: 'left', duration: 1.5 });
  edited = segment(edited, 'outro', { preset: 'fade', start: 5.5, duration: 0.5 });
  assert.deepEqual(edited.tracks, motion.tracks);
  assert.deepEqual(Object.keys(edited.segments!), ['actor']);
  const x = (m: typeof motion, t: number) => poseAt(drawing, m, rig, t).find((p) => p.id === 'body')!.x;
  assert.ok(x(edited, 0) < -200, 'flies in from outside the picture');
  for (const t of [1.5, 3, 5.4]) assert.ok(Math.abs(x(edited, t) - x(motion, t)) < 1e-6, 'main motion is untouched between them');
  assert.match(drawFrame(drawing, edited, 5.75, 360, 640), /id="actor" transform="translate\([^"]*\)[^"]*" opacity="0\.\d+"/);
  assert.match(drawFrame(drawing, edited, 6, 360, 640), /id="actor"[^>]*opacity="0"/);
  // the other subject and the background are not touched
  assert.doesNotMatch(drawFrame(drawing, edited, 0, 360, 640), /id="(back|other)" (transform|opacity)/);
  assert.equal(prepareFrameRenderer(drawing, edited, 360, 640)(0.4), drawFrame(drawing, edited, 0.4, 360, 640));
  assert.deepEqual(segment(segment(edited, 'intro', null), 'outro', null), motion);
});

test('overlapping, out-of-range and unsafe segments are refused and change nothing', () => {
  const withIntro = segment(motion, 'intro', { preset: 'fade', duration: 4 });
  assert.throws(() => segment(withIntro, 'outro', { preset: 'fade', duration: 3 }), /overlap/);
  assert.throws(() => segment(motion, 'intro', { preset: 'fade', start: 5.5, duration: 1 }), /between 0 and 6/);
  assert.throws(() => segment(withIntro, 'main', { preset: 'float', start: 1, duration: 2 }), /before the Intro ends/);
  assert.throws(() => segment(motion, 'intro', { preset: 'explode' }), /Choose one of/);
  assert.throws(() => applyEditorOps(drawing, motion, rig, [{ op: 'segment', target: 'actor', slot: 'intro', effect: { preset: 'rotate' } }]), /pivot/);
  assert.throws(() => segment(motion, 'main', { preset: 'sway', intensity: 3 }, 'arm') && segment(motion, 'main', { preset: 'rotate' }, 'arm'), /joint limits/);
  assert.throws(() => applyEditorOps(drawing, withIntro, rig, [{ op: 'duration', duration: 3 }]), /Keyframes run to|Intro/);
  const solved = readMotion({ duration: 6, tracks: [...source.tracks, { id: 'walk-v1-x', target: 'arm', property: 'rotate', pivot: [90, 220], keys: [{ time: 0, value: 0 }, { time: 6, value: 5 }] }] }, drawing);
  assert.throws(() => applyEditorOps(drawing, solved, undefined, [{ op: 'segment', target: 'arm', slot: 'main', effect: { preset: 'float' } }]), /solved/);
  assert.ok(applyEditorOps(drawing, solved, undefined, [{ op: 'segment', target: 'actor', slot: 'main', effect: { preset: 'float' } }]).segments!.actor.main);
});

test('Main Motion fills the time between Intro and Outro, and retiming stretches all segments', () => {
  let edited = segment(motion, 'intro', { preset: 'fade', duration: 1 });
  edited = segment(edited, 'outro', { preset: 'fade', duration: 1 });
  edited = segment(edited, 'main', { preset: 'float', repeat: 2 });
  const y = (t: number) => segmentState(edited.segments!.actor, 6, t, size)?.y ?? 0;
  assert.equal(y(1), 0);
  assert.ok(y(2) < -5);
  assert.ok(Math.abs(y(3)) < 1e-9 && Math.abs(y(5)) < 1e-9);
  const longer = retimeMotion(drawing, edited, rig, 12);
  assert.deepEqual([longer.segments!.actor.intro!.duration, longer.segments!.actor.outro!.duration], [2, 2]);
  assert.ok(Math.abs(segmentState(longer.segments!.actor, 12, 4, size)!.y - y(2)) < 1e-6);
});

test('unknown or invalid easing falls back with a warning and never breaks a frame', () => {
  const warnings: string[] = [];
  const read = readMotion({ ...source, tracks: [{ ...source.tracks[0], keys: [{ time: 0, value: [0, 0] }, { time: 6, value: [60, 0], ease: 'wobble', curve: [3, 0, 0, 1] }] }], segments: { actor: { intro: { preset: 'fade', easing: 'elastic' }, outro: { preset: 'fade', easing: 'ease-in-out' } } } }, drawing, (w) => warnings.push(w));
  assert.equal(read.tracks[0].keys[1].ease, 'linear');
  assert.equal(read.tracks[0].keys[1].curve, undefined);
  assert.equal(read.segments!.actor.outro!.easing, 'smooth');
  assert.equal(warnings.length, 3);
  assert.doesNotThrow(() => drawFrame(drawing, read, 3, 360, 640));
});

test('custom curves and bent paths shape the motion, within joint limits', () => {
  assert.ok(Math.abs(curveProgress([0, 0, 1, 1], 0.3) - 0.3) < 1e-6);
  assert.ok(curveProgress([0.42, 0, 1, 1], 0.5) < 0.4);
  const trackId = motion.tracks[0].id!;
  const shaped = applyEditorOps(drawing, motion, rig, [{ op: 'key', target: 'actor', property: 'translate', time: 6, value: [60, 0], curve: [0.42, 0, 1, 1], via: [30, -80] }]);
  const key = shaped.tracks[0].keys[1];
  assert.equal(key.ease, undefined);
  const mid = sampleNumber(shaped.tracks[0].keys, 3) as [number, number];
  assert.ok(mid[0] < 30 && mid[1] < -20, 'slower start, bent upward');
  assert.deepEqual(sampleNumber(shaped.tracks[0].keys, 6), [60, 0]);
  // naming an easing replaces the curve; moving the key keeps its shape
  assert.deepEqual(applyEditorOps(drawing, shaped, rig, [{ op: 'move-key', trackId, from: 6, to: 5 }]).tracks[0].keys[1].via, [30, -80]);
  assert.equal(applyEditorOps(drawing, shaped, rig, [{ op: 'key', target: 'actor', property: 'translate', time: 6, value: [60, 0], ease: 'linear' }]).tracks[0].keys[1].curve, undefined);
  // local tools keep or scale the shape
  assert.deepEqual(amplifyMotion(drawing, shaped, rig, ['actor'], 1.5).animation.tracks[0].keys[1].via, [45, -120]);
  assert.deepEqual(adjustMotion(drawing, shaped, rig, { scope: 'scene', intensity: 0.5 }).animation.tracks[0].keys[1].via, [15, -40]);
  assert.throws(() => correctMotion(drawing, shaped, rig, 'smooth', ['actor']), /Nothing to soften/);
  // an overshooting curve cannot carry a joint past its limit
  assert.throws(() => applyEditorOps(drawing, motion, rig, [{ op: 'set-track', target: 'arm', property: 'rotate', pivot: [90, 220], keys: [{ time: 0, value: 0 }, { time: 3, value: 44, curve: [0.3, 1.8, 0.6, 1.4] }] }]), /joint limits/);
});

test('segments save through the API as one undoable draft, survive reload and use no AI', async () => {
  const db = openDb();
  const engine = new Engine(db);
  const app = buildApi(engine, {}, new LLMProviderRegistry());
  try {
    const project = createProject(engine, { name: 'Segments', languages: ['en'], formats: ['vertical_9x16'] });
    const board = engine.list(project, { kind: 'storyboard' })[0];
    engine.saveVersion(board.id, { scenes: [{ scene_id: 'motion', target_duration: 6, visual_description: 'The actor arrives' }] });
    const base = `/artifacts/${board.id}/animated-svg`;
    const post = (path: string, payload: object) => app.inject({ method: 'POST', url: `${base}/0/${path}`, payload });
    const imported = (await post('import', { svg, animation: source, rig: rigSource })).json();
    await post('approve-artwork', { revision: imported.revision });
    const saved = await post('motion/edit', { operation: 'editor', revision: imported.revision, ops: [
      { op: 'segment', target: 'actor', slot: 'intro', effect: { preset: 'slide', direction: 'up' } },
      { op: 'segment', target: 'other', slot: 'outro', effect: { preset: 'shrink' }, pivot: [265, 415] },
    ] });
    assert.equal(saved.statusCode, 200, saved.body);
    const current = (await app.inject({ url: base })).json()[0];
    assert.equal(current.animation.segments.actor.intro.preset, 'slide');
    assert.equal(current.animation.segments.other.outro.preset, 'shrink');
    assert.equal(current.svg, imported.svg);
    assert.deepEqual(current.animation.tracks, imported.animation.tracks);
    const undone = (await post('motion/edit', { operation: 'undo', revision: current.revision })).json();
    assert.equal(undone.animation.segments, undefined);
    const preset = await app.inject({ method: 'POST', url: '/motion-presets', payload: { name: 'Pop in', edit: { operation: 'subject-motion', segments: { intro: { preset: 'fade' } }, tracks: [] } } });
    assert.equal(preset.statusCode, 201, preset.body);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM ai_requests').get() as { n: number }).n, 0);
  } finally { await app.close(); db.close(); }
});
