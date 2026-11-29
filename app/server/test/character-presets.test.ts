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
