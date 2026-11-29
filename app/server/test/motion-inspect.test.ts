import assert from 'node:assert/strict';
import test from 'node:test';
import { parseArtwork, readMotion, readRig } from '../src/animation/model.ts';
import { inspectMotion, parseTransform, poseAt } from '../src/animation/pose.ts';

// the same walker the walk tests use
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 640">
  <rect width="360" height="640" fill="#172932"/>
  <g id="placement" transform="translate(80 160)"><g id="walker">
    <g id="leftThigh"><path d="M-13 142Q0 133 13 143L10 196L-9 197Z" fill="#62847b"/>
      <g id="leftShin"><path d="M-9 192L10 193L7 238L-5 238Z" fill="#78958a"/>
        <g id="leftFoot"><path d="M-5 232L7 233Q15 238 24 237Q34 244 22 244L-7 244Z" fill="#283137"/></g></g></g>
    <g id="rightThigh"><path d="M-7 142Q10 133 20 145L16 197L-5 199Z" fill="#365858"/>
      <g id="rightShin"><path d="M-6 192L15 193L12 238L-2 238Z" fill="#4b6866"/>
        <g id="rightFoot"><path d="M-2 232L12 233Q18 238 25 237Q34 244 22 244L-4 244Z" fill="#171c21"/></g></g></g>
    <g id="pelvis"><path d="M-14 120h30v24h-30z" fill="#456"/></g>
  </g></g>
</svg>`;
const walk = { root: 'walker', left: { upper: 'leftThigh', lower: 'leftShin', foot: 'leftFoot', hip: [0, 150], thigh: 45, shin: 42 },
  right: { upper: 'rightThigh', lower: 'rightShin', foot: 'rightFoot', hip: [4, 150], thigh: 45, shin: 42 },
  groundY: 230, start: 0.2, steps: 4, stepSeconds: 0.55, stepLength: 24, lift: 11, bob: 2 };
const art = parseArtwork(svg);
// pivots match what the walk derives: knee = hip + thigh, ankle = hip + thigh + shin
const rigSpec = { joints: [
  { id: 'hip', target: 'pelvis', pivot: [0, 130] },
  { id: 'leftHip', target: 'leftThigh', pivot: [0, 150] }, { id: 'leftKnee', target: 'leftShin', pivot: [0, 195], parent: 'leftHip' }, { id: 'leftFoot', target: 'leftFoot', pivot: [0, 237], parent: 'leftKnee' },
  { id: 'rightHip', target: 'rightThigh', pivot: [4, 150] }, { id: 'rightKnee', target: 'rightShin', pivot: [4, 195], parent: 'rightHip' }, { id: 'rightFoot', target: 'rightFoot', pivot: [4, 237], parent: 'rightKnee' },
] };

test('transform lists compose like the browser: right to left, rotate about a point', () => {
  const [x, y] = [10, 0];
  const m = parseTransform('translate(100 50) rotate(90 10 0)');
  assert.deepEqual([m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]].map((v) => Math.round(v)), [110, 50], 'the point on the pivot only translates');
  const r = parseTransform('rotate(90)');
  assert.deepEqual([Math.round(r[0] * 1 + r[2] * 0), Math.round(r[1] * 1 + r[3] * 0)], [0, 1]);
  assert.deepEqual(parseTransform(undefined), [1, 0, 0, 1, 0, 0]);
  assert.throws(() => parseTransform('skewX(10)'), /cannot be inspected/);
});

test('FK pose reads each joint from the rendered frame, including the placement transform', () => {
  const motion = readMotion({ duration: 2, tracks: [{ target: 'walker', property: 'translate', keys: [{ time: 0, value: [0, 0] }, { time: 2, value: [40, 0] }] }] }, art);
  const rig = readRig(rigSpec, art, motion)!;
  const at0 = poseAt(art, motion, rig, 0).find((p) => p.id === 'leftFoot')!;
  assert.deepEqual([Math.round(at0.x), Math.round(at0.y)], [80, 397], 'placement translate(80 160) plus the pivot (0,237)');
  const at2 = poseAt(art, motion, rig, 2).find((p) => p.id === 'leftFoot')!;
  assert.deepEqual([Math.round(at2.x), Math.round(at2.y)], [120, 397], 'and the animated body move');
});

test('a real walk has planted feet that do not slide and a supported body', () => {
  const motion = readMotion({ duration: 2.6, walk }, art);
  const rig = readRig(rigSpec, art, motion)!;
  const r = inspectMotion(art, motion, rig, { fps: 24 });
  assert.deepEqual(r.feet.sort(), ['leftFoot', 'rightFoot']);
  assert.equal(r.hip, 'hip');
  assert.ok(r.planted_samples > 20, `feet were on the ground for part of the clip: ${r.planted_samples}`);
  assert.ok(r.max_slip_px < 0.75, `no sliding: ${r.max_slip_px}`);
  assert.equal(r.findings.filter((f) => f.severity === 'error').length, 0, JSON.stringify(r.findings));
  assert.ok(r.passed);
  assert.ok(r.max_balance_ratio !== null && r.max_balance_ratio < 0.75, `balance ${r.max_balance_ratio}`);
});

test('gliding the whole body across the ground with the feet planted is reported as sliding', () => {
  const motion = readMotion({ duration: 2.6, tracks: [{ target: 'walker', property: 'translate', keys: [{ time: 0, value: [0, 0] }, { time: 2.6, value: [260, 0] }] }] }, art);
  const rig = readRig(rigSpec, art, motion)!;
  const r = inspectMotion(art, motion, rig);
  assert.ok(r.findings.some((f) => f.id.startsWith('slide:') && f.severity === 'error'), JSON.stringify(r.findings));
  assert.equal(r.passed, false);
  assert.ok(r.max_slip_px > 3, `about 4 px per frame: ${r.max_slip_px}`);
});

test('leaving the picture, missing feet, no rig and unknown joints are handled', () => {
  const away = readMotion({ duration: 2, tracks: [{ target: 'walker', property: 'translate', keys: [{ time: 0, value: [0, 0] }, { time: 2, value: [900, 0] }] }] }, art);
  const rig = readRig(rigSpec, art, away)!;
  assert.ok(inspectMotion(art, away, rig).findings.some((f) => f.id.startsWith('offscreen:')));
  const noFeet = readRig({ joints: [{ id: 'hip', target: 'pelvis', pivot: [0, 130] }] }, art, away)!;
  assert.ok(inspectMotion(art, away, noFeet).findings.some((f) => f.id === 'no-feet' && f.severity === 'info'));
  const none = inspectMotion(art, away, undefined);
  assert.ok(none.findings.some((f) => f.id === 'no-rig') && none.passed);
  assert.throws(() => inspectMotion(art, away, rig, { feet: ['ghost'] }), /no rig joint called/);
});

test('inspection is repeatable and reads, never changes, the motion', () => {
  const motion = readMotion({ duration: 2.6, walk }, art);
  const rig = readRig(rigSpec, art, motion)!;
  const before = JSON.stringify(motion);
  assert.deepEqual(inspectMotion(art, motion, rig), inspectMotion(art, motion, rig));
  assert.equal(JSON.stringify(motion), before);
});
