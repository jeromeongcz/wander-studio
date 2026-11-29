import assert from 'node:assert/strict';
import test from 'node:test';
import { drawFrame, parseArtwork, readMotion } from '../src/animation/model.ts';
import { blinkTimes, compileCharacter, seeded } from '../src/animation/character-presets.ts';

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 300">
  <g id="body"><g id="torso"><path d="M60 100L140 100L130 220L70 220Z" fill="#456"/></g>
    <g id="head"><path d="M75 30Q100 0 125 30L120 80L80 80Z" fill="#cba"/>
      <g id="eyes"><path d="M85 52h10v5h-10zM105 52h10v5h-10z" fill="#fff"/><g id="pupils"><path d="M89 53h3v3h-3zM109 53h3v3h-3z" fill="#111"/></g></g>
    </g></g>
</svg>`;
const art = parseArtwork(svg);
const spec = (over: Record<string, unknown> = {}) => ({
  breathing: { target: 'torso', pivot: [100, 220], amount: 0.02, period: 3 },
  blink: { target: 'eyes', pivot: [100, 55], interval: 2.5, seed: 7 },
  eyes: { target: 'pupils', max: 4, look: [{ time: 1, x: 3, y: 0 }, { time: 3, x: -50, y: 2 }] },
  ...over,
});
const duration = 9;
const scaleOf = (frame: ReturnType<typeof parseArtwork>, id: string) => /scale\(([-\d.]+) ([-\d.]+)\)/.exec(frame.ids.get(id)?.attr.transform ?? '')?.slice(1).map(Number);
const shifted = (frame: ReturnType<typeof parseArtwork>, id: string) => (/translate\(([-\d.]+) ([-\d.]+)\)/.exec(frame.ids.get(id)?.attr.transform ?? '') ?? []).slice(1).map(Number);

test('the same spec always compiles to the same tracks; a different seed changes only blink timing', () => {
  const a = JSON.stringify(compileCharacter(spec(), duration));
  assert.equal(JSON.stringify(compileCharacter(spec(), duration)), a);
  const other = compileCharacter(spec({ blink: { target: 'eyes', pivot: [100, 55], interval: 2.5, seed: 8 } }), duration);
  assert.notEqual(JSON.stringify(other[1]), JSON.stringify(compileCharacter(spec(), duration)[1]));
  assert.equal(JSON.stringify(other[0]), JSON.stringify(compileCharacter(spec(), duration)[0]), 'breathing does not depend on the blink seed');
  assert.equal(seeded(5)(), seeded(5)());
  const times = blinkTimes(20, 3, 0.16, 3);
  assert.ok(times.length >= 4 && times.every((t, i) => i === 0 || t - times[i - 1] >= 0.16 + 3 * 0.7 - 1e-6), 'blinks never overlap and keep their spacing');
});

test('compiled tracks pass the existing motion validation and play in real frames', () => {
  const motion = readMotion({ duration, character: spec() }, art);
  assert.equal(motion.tracks.length, 3);
  const [blink] = blinkTimes(duration, 2.5, 0.16, 7);
  const closed = parseArtwork(drawFrame(art, motion, blink + 0.08, 200, 300));
  assert.ok(scaleOf(closed, 'eyes')![1] < 0.2, `the eyes close mid-blink: ${scaleOf(closed, 'eyes')}`);
  const open = parseArtwork(drawFrame(art, motion, blink + 1, 200, 300));
  assert.ok(scaleOf(open, 'eyes')![1] > 0.99, 'and reopen');
  const inhale = parseArtwork(drawFrame(art, motion, 1.5, 200, 300));
  assert.ok(scaleOf(inhale, 'torso')![1] > 1.015, 'the chest rises at the middle of a breath');
  assert.ok(Math.abs(scaleOf(parseArtwork(drawFrame(art, motion, 3, 200, 300)), 'torso')![1] - 1) < 1e-3, 'and settles at the end');
  // the frame is a pure function of time
  assert.equal(drawFrame(art, motion, 4.2, 200, 300), drawFrame(art, motion, 4.2, 200, 300));
});

test('eye travel is clamped so the pupils stay inside the eyes', () => {
  const motion = readMotion({ duration, character: spec() }, art);
  const far = shifted(parseArtwork(drawFrame(art, motion, 3, 200, 300)), 'pupils');
  assert.deepEqual(far, [-4, 2], 'a look of -50 px is limited to the 4 px of travel');
  const start = shifted(parseArtwork(drawFrame(art, motion, 0, 200, 300)), 'pupils');
  assert.deepEqual(start, [0, 0], 'the eyes start centred');
});

test('bad specs are refused with a clear message', () => {
  const refuses = (character: unknown, re: RegExp) => assert.throws(() => readMotion({ duration, character }, art), re);
  refuses({ breathing: { target: 'ghost', pivot: [0, 0] } }, /./);
  refuses({ breathing: { target: 'torso', pivot: [0, 0], period: 20 } }, /breathing period/);
  refuses({ breathing: { target: 'torso', pivot: [0, 0], period: 9.5 } }, /at least one full breath|period/);
  refuses({ blink: { target: 'eyes', pivot: [0, 0], interval: 0.2 } }, /blink interval/);
  refuses({ blink: { target: 'eyes' } }, /pivot/);
  refuses({ eyes: { target: 'pupils', look: [] } }, /look points/);
  refuses({ eyes: { target: 'pupils', look: [{ time: 2, x: 0, y: 0 }, { time: 1, x: 0, y: 0 }] } }, /increasing/);
  refuses('nope', /object/);
  assert.deepEqual(compileCharacter(undefined, 5), []);
  assert.throws(() => compileCharacter({ blink: { target: 'eyes', pivot: [0, 0], interval: 9 } }, 3), /too short/);
});

test('character presets coexist with walk, IK and cycles without disturbing them', () => {
  const base = readMotion({ duration, cycles: [{ target: 'head', property: 'rotate', pivot: [100, 80], from: 0, to: 2, period: 3 }] }, art);
  const both = readMotion({ duration, cycles: [{ target: 'head', property: 'rotate', pivot: [100, 80], from: 0, to: 2, period: 3 }], character: spec() }, art);
  assert.equal(both.tracks.length, base.tracks.length + 3);
  assert.deepEqual(both.tracks.find((t) => t.target === 'head'), base.tracks.find((t) => t.target === 'head'));
});

import { addMotionPreset } from '../src/animation/motion-editor.ts';
import { readRig } from '../src/animation/model.ts';

test('local presets: breathing and blinking take their pivot from the rig joint and refuse parts without one', () => {
  const emptyMotion = { duration, tracks: [] };
  const rig = readRig({ joints: [{ id: 'torsoJ', target: 'torso', pivot: [100, 220] }, { id: 'eyesJ', target: 'eyes', pivot: [100, 55] }] }, art, emptyMotion)!;
  const breathe = addMotionPreset(art, undefined, rig, duration, 'breathing', ['torso']);
  const track = breathe.tracks.find((t) => t.target === 'torso')!;
  assert.equal(track.property, 'scale');
  assert.deepEqual(track.pivot, [100, 220]);
  const blink = addMotionPreset(art, breathe, rig, duration, 'blink', ['eyes']);
  assert.equal(blink.tracks.length, 2);
  assert.deepEqual(addMotionPreset(art, undefined, rig, duration, 'blink', ['eyes']).tracks, addMotionPreset(art, undefined, rig, duration, 'blink', ['eyes']).tracks, 'repeatable');
  assert.throws(() => addMotionPreset(art, undefined, rig, duration, 'breathing', ['head']), /needs a rig joint/);
  assert.throws(() => addMotionPreset(art, breathe, rig, duration, 'breathing', ['torso']), /already has/);
  assert.throws(() => addMotionPreset(art, undefined, rig, 1, 'breathing', ['torso']), /breath/);
  assert.throws(() => addMotionPreset(art, undefined, rig, duration, 'wobble', ['torso']), /Choose a local motion preset/);
});

const arm = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 300">
  <g id="body"><g id="arm"><path d="M100 100L140 100L140 120L100 120Z" fill="#456"/></g>
  <g id="head"><g id="faceNeutral"><path d="M80 40h40v30h-40z" fill="#cba"/></g><g id="faceHappy"><path d="M80 40h40v30h-40z" fill="#fc8"/></g><g id="faceSurprised"><path d="M80 40h40v30h-40z" fill="#8cf"/></g></g></g></svg>`;
const drawing = parseArtwork(arm);
const rotation = (t: number, motion: ReturnType<typeof readMotion>, id = 'arm') => Number(/rotate\(([-\d.]+)/.exec(parseArtwork(drawFrame(drawing, motion, t, 200, 300)).ids.get(id)?.attr.transform ?? '')?.[1] ?? 0);

test('a gesture eases in, holds its pose, eases out and is exactly at rest outside it', () => {
  const m = readMotion({ duration: 6, character: { gestures: [{ target: 'arm', pivot: [100, 110], start: 1, end: 4, value: -70, in: 0.5, out: 0.5 }] } }, drawing);
  assert.equal(rotation(0.5, m), 0);
  assert.equal(rotation(5, m), 0);
  assert.ok(Math.abs(rotation(2.5, m) - -70) < 0.01, `held at the pose: ${rotation(2.5, m)}`);
  const mid = rotation(1.25, m);
  assert.ok(mid < -5 && mid > -65, `part-way while easing in: ${mid}`);
  let prev = rotation(0.9, m);
  for (let t = 0.9; t <= 4.2; t += 1 / 30) { const v = rotation(t, m); assert.ok(Math.abs(v - prev) < 9, `no jump at ${t.toFixed(2)}s`); prev = v; }
});

test('overlapping gestures on one part blend instead of jumping and never exceed their own poses', () => {
  const m = readMotion({ duration: 6, character: { gestures: [
    { target: 'arm', pivot: [100, 110], start: 0.5, end: 3, value: -60, in: 0.4, out: 1 },
    { target: 'arm', pivot: [100, 110], start: 2, end: 5, value: 40, in: 1, out: 0.4 },
  ] } }, drawing);
  assert.equal(m.tracks.filter((t) => t.target === 'arm').length, 1, 'one combined track per part');
  let prev = rotation(0.4, m), minV = 0, maxV = 0;
  for (let t = 0.4; t <= 5.2; t += 1 / 30) { const v = rotation(t, m); minV = Math.min(minV, v); maxV = Math.max(maxV, v); assert.ok(Math.abs(v - prev) < 8, `smooth at ${t.toFixed(2)}s: ${prev} -> ${v}`); prev = v; }
  assert.ok(minV >= -60.5 && maxV <= 40.5, `within both poses: ${minV}..${maxV}`);
  assert.ok(rotation(2.6, m) > -60 && rotation(2.6, m) < 40, 'between the two poses while they overlap');
  assert.ok(Math.abs(rotation(4, m) - 40) < 1.5, 'then settles into the second gesture');
});

test('a wave oscillates the requested number of times, and gestures can move a part', () => {
  const m = readMotion({ duration: 6, character: { gestures: [{ target: 'arm', pivot: [100, 110], start: 1, end: 5, value: -50, wave: { count: 3, amount: 15 }, in: 0.4, out: 0.4 }] } }, drawing);
  let crossings = 0, prevSlope = 0, last = rotation(1.5, m);
  for (let t = 1.5 + 1 / 60; t <= 4.5; t += 1 / 60) { const v = rotation(t, m), slope = Math.sign(v - last); if (slope && prevSlope && slope !== prevSlope) crossings++; if (slope) prevSlope = slope; last = v; }
  assert.ok(crossings >= 4 && crossings <= 7, `about 3 waves (turning points ${crossings})`);
  const moved = readMotion({ duration: 6, character: { gestures: [{ target: 'head', property: 'translate', start: 1, end: 3, value: [0, 6], in: 0.3, out: 0.3 }] } }, drawing);
  const y = Number(/translate\(([-\d.]+) ([-\d.]+)\)/.exec(parseArtwork(drawFrame(drawing, moved, 2, 200, 300)).ids.get('head')?.attr.transform ?? '')?.[2]);
  assert.ok(Math.abs(y - 6) < 0.01);
});

test('expressions show exactly one face at a time and switch exactly at their cues', () => {
  const m = readMotion({ duration: 6, character: { expressions: { groups: { neutral: 'faceNeutral', happy: 'faceHappy', surprised: 'faceSurprised' }, cues: [{ time: 2, expression: 'happy' }, { time: 4, expression: 'surprised' }] } } }, drawing);
  const visible = (t: number) => ['faceNeutral', 'faceHappy', 'faceSurprised'].filter((id) => parseArtwork(drawFrame(drawing, m, t, 200, 300)).ids.get(id)?.attr.display !== 'none');
  assert.deepEqual(visible(0.5), ['faceNeutral'], 'starts neutral');
  assert.deepEqual(visible(1.99), ['faceNeutral']);
  assert.deepEqual(visible(2.01), ['faceHappy']);
  assert.deepEqual(visible(5), ['faceSurprised']);
});

test('gesture and expression specs are validated', () => {
  const refuses = (character: unknown, re: RegExp) => assert.throws(() => readMotion({ duration: 6, character }, drawing), re);
  const g = (over: Record<string, unknown>) => ({ gestures: [{ target: 'arm', pivot: [100, 110], start: 1, end: 3, value: 30, ...over }] });
  refuses(g({ end: 0.5 }), /end after it starts/);
  refuses(g({ value: 400 }), /gesture angle/);
  refuses(g({ in: 1.5, out: 1.5 }), /room for its ease/);
  refuses(g({ pivot: undefined }), /pivot/);
  refuses(g({ property: 'scale' }), /turns \(rotate\) or moves/);
  refuses(g({ property: 'translate', value: [1, 1], wave: { count: 2, amount: 5 } }), /Only a turning gesture/);
  refuses(g({ wave: { count: 20, amount: 5 } }), /wave count/);
  refuses({ gestures: [] }, /1–24/);
  refuses({ gestures: [{ target: 'arm', pivot: [1, 1], start: 0, end: 3, value: 10 }, { target: 'arm', pivot: [2, 2], start: 1, end: 2, value: 5 }] }, /share one pivot/);
  refuses({ expressions: { groups: { a: 'faceHappy' }, cues: [{ time: 0, expression: 'a' }] } }, /2–12/);
  refuses({ expressions: { groups: { a: 'faceHappy', b: 'faceNeutral' }, cues: [{ time: 1, expression: 'c' }] } }, /no group/);
  refuses({ expressions: { groups: { a: 'faceHappy', b: 'faceNeutral' }, cues: [{ time: 2, expression: 'a' }, { time: 1, expression: 'b' }] } }, /increasing/);
});

test('expression fade cross-fades between faces instead of switching, and totals one face at every instant', () => {
  const m = readMotion({ duration: 6, character: { expressions: { fade: 0.4, groups: { neutral: 'faceNeutral', happy: 'faceHappy', surprised: 'faceSurprised' }, cues: [{ time: 2, expression: 'happy' }, { time: 4, expression: 'surprised' }] } } }, drawing);
  const op = (t: number, id: string) => Number(parseArtwork(drawFrame(drawing, m, t, 200, 300)).ids.get(id)?.attr.opacity ?? 1);
  assert.deepEqual([op(1, 'faceNeutral'), op(1, 'faceHappy')], [1, 0], 'before the cue only the first face shows');
  assert.ok(op(2.2, 'faceNeutral') > 0.1 && op(2.2, 'faceNeutral') < 0.9 && op(2.2, 'faceHappy') > 0.1 && op(2.2, 'faceHappy') < 0.9, 'halfway through, both are partly visible');
  for (const t of [0.5, 2, 2.1, 2.2, 2.3, 2.4, 3, 4.2, 5]) {
    const total = op(t, 'faceNeutral') + op(t, 'faceHappy') + op(t, 'faceSurprised');
    assert.ok(Math.abs(total - 1) < 0.05, `the faces add up to one face at ${t}s: ${total}`);
  }
  assert.deepEqual([op(3, 'faceNeutral'), op(3, 'faceHappy'), op(3, 'faceSurprised')], [0, 1, 0]);
  assert.deepEqual([op(5, 'faceHappy'), op(5, 'faceSurprised')], [0, 1]);
  assert.throws(() => readMotion({ duration: 6, character: { expressions: { fade: 0.5, groups: { a: 'faceNeutral', b: 'faceHappy' }, cues: [{ time: 1, expression: 'b' }, { time: 1.2, expression: 'a' }] } } }, drawing), /one fade apart/);
});
