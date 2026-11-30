import assert from 'node:assert/strict';
import test from 'node:test';
import { parseArtwork, readMotion, readRig } from '../src/animation/model.ts';
import { retimeMotion } from '../src/animation/motion-editor.ts';
import { inspectMotion } from '../src/animation/pose.ts';
import { activeSpan, buildMotionTimeline, laneOf } from '../src/animation/motion-timeline.ts';

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 640">
  <g id="placement" transform="translate(80 160)"><g id="walker">
    <g id="leftThigh"><path d="M-13 142L13 143L10 196L-9 197Z" fill="#62847b"/><g id="leftShin"><path d="M-9 192L10 193L7 238L-5 238Z" fill="#789"/><g id="leftFoot"><path d="M-5 232L24 237L22 244L-7 244Z" fill="#283137"/></g></g></g>
    <g id="rightThigh"><path d="M-7 142L20 145L16 197L-5 199Z" fill="#365858"/><g id="rightShin"><path d="M-6 192L15 193L12 238L-2 238Z" fill="#4b6866"/><g id="rightFoot"><path d="M-2 232L25 237L22 244L-4 244Z" fill="#171c21"/></g></g></g>
    <g id="pelvis"><path d="M-14 120h30v24h-30z" fill="#456"/></g><g id="eyes"><path d="M0 50h10v5h-10z" fill="#fff"/></g><g id="cape"><path d="M-20 60h8v60h-8z" fill="#a33"/></g>
  </g></g><g id="leaves"><path d="M10 10h20v20h-20z" fill="#3a3"/></g><g id="lantern"><path d="M200 300h10v14h-10z" fill="#fc6"/></g>
</svg>`;
const art = parseArtwork(svg);
const walk = { root: 'walker', left: { upper: 'leftThigh', lower: 'leftShin', foot: 'leftFoot', hip: [0, 150], thigh: 45, shin: 42 },
  right: { upper: 'rightThigh', lower: 'rightShin', foot: 'rightFoot', hip: [4, 150], thigh: 45, shin: 42 }, groundY: 230, start: 0.2, steps: 4, stepSeconds: 0.55, stepLength: 24, lift: 11, bob: 2 };
const cycles = [
  { target: 'eyes', property: 'scale', pivot: [5, 52], from: [1, 1], to: [1, 0.1], period: 1, ease: 'smooth' },
  { target: 'cape', property: 'rotate', pivot: [-16, 60], from: 0, to: 4, period: 1.3 },
  { target: 'leaves', property: 'rotate', pivot: [20, 20], from: 0, to: 5, period: 1.7 },
  { target: 'lantern', property: 'rotate', pivot: [205, 300], from: 0, to: 6, period: 1.5 },
];
const motion = readMotion({ duration: 2.6, walk, cycles }, art);
const rigSpec = { joints: [
  { id: 'hip', target: 'pelvis', pivot: [0, 130] },
  { id: 'leftHip', target: 'leftThigh', pivot: [0, 150] }, { id: 'leftKnee', target: 'leftShin', pivot: [0, 195], parent: 'leftHip' }, { id: 'leftFoot', target: 'leftFoot', pivot: [0, 237], parent: 'leftKnee' },
  { id: 'rightHip', target: 'rightThigh', pivot: [4, 150] }, { id: 'rightKnee', target: 'rightShin', pivot: [4, 195], parent: 'rightHip' }, { id: 'rightFoot', target: 'rightFoot', pivot: [4, 237], parent: 'rightKnee' },
] };

test('each track lands on the right lane: plan words first, then names, else the body', () => {
  const tl = buildMotionTimeline({ motion, plan: { scene_id: 's', mode: 'animated', prop_motion: [{ prop: 'lantern', motion: 'swing' }], environment_motion: [{ element: 'leaves', motion: 'sway' }] } });
  const lane = (l: string) => tl.lanes.find((x) => x.lane === l)?.items.map((i) => i.target) ?? [];
  assert.ok(lane('body').includes('walker') && lane('body').includes('leftThigh'), 'the walk is body motion');
  assert.deepEqual(lane('face'), ['eyes']);
  assert.deepEqual(lane('clothing'), ['cape']);
  assert.deepEqual(lane('environment'), ['leaves']);
  assert.deepEqual(lane('object'), ['lantern'], 'a prop named in the plan is an object even without a telling name');
  assert.equal(laneOf({ target: 'dustpuff', property: 'opacity', keys: [{ time: 0, value: 1 }] } as never), 'particles');
  assert.equal(laneOf({ target: 'x', id: 'phys-1', property: 'translate', keys: [] } as never), 'physics');
  assert.equal(laneOf({ target: 'mystery', property: 'visibility', keys: [] } as never), 'face', 'visibility switches are face/expression changes');
});

test('items carry their keys, easing and the stretch where something actually changes', () => {
  const tl = buildMotionTimeline({ motion });
  const eyes = tl.lanes.find((l) => l.lane === 'face')!.items[0];
  assert.ok(eyes.keys.length > 3 && eyes.keys.some((k) => k.ease === 'smooth'));
  assert.equal(eyes.loops, true, 'blinking returns to open');
  const body = tl.lanes.find((l) => l.lane === 'body')!.items.find((i) => i.target === 'walker')!;
  assert.ok(body.start >= 0.19 && body.end <= motion.duration, `the walk starts at 0.2s, not 0: ${body.start}`);
  assert.deepEqual(activeSpan([{ time: 0, value: 1 }, { time: 2, value: 1 }]), { start: 0, end: 0 }, 'a track that never changes is idle');
  assert.deepEqual(activeSpan([{ time: 0, value: 0 }, { time: 1, value: 0 }, { time: 2, value: 5 }, { time: 3, value: 5 }]), { start: 1, end: 2 });
});

test('camera, narration and sound lanes come from saved scene data; continuity names open tracks', () => {
  const tl = buildMotionTimeline({ motion, sceneSeconds: 3.2, camera: { movement: 'zoom', intensity: 'subtle' }, narration: [{ lang: 'en', seconds: 3.4 }], sfxCues: ['door creak'] });
  assert.equal(tl.lanes.find((l) => l.lane === 'camera')!.items[0].label, 'zoom · subtle');
  assert.equal(tl.lanes.find((l) => l.lane === 'narration')!.items[0].label, 'Narration (en) · 3.4s');
  assert.equal(tl.lanes.find((l) => l.lane === 'sound')!.items[0].label, 'door creak');
  assert.equal(tl.continuity.motion_vs_scene, -0.6);
  assert.ok(tl.continuity.open_tracks.some((t) => t.startsWith('walker')), 'the walk travels and does not return to its start');
  assert.equal(tl.continuity.loopable, false);
  assert.equal(buildMotionTimeline({ motion: readMotion({ duration: 3, cycles: [cycles[1]] }, art) }).continuity.loopable, true);
});

test('retiming keeps every value and easing, moves only times, and leaves the artwork and rig alone', () => {
  const rig = readRig(rigSpec, art, motion)!;
  const before = JSON.stringify(motion);
  const longer = retimeMotion(art, motion, rig, 3.9);
  assert.equal(longer.duration, 3.9);
  assert.equal(JSON.stringify(motion), before, 'the original is untouched, so the earlier revision stays as it was');
  longer.tracks.forEach((t, i) => {
    const orig = motion.tracks[i];
    assert.equal(t.keys.length, orig.keys.length);
    t.keys.forEach((k, j) => { assert.deepEqual(k.value, orig.keys[j].value); assert.equal(k.ease, orig.keys[j].ease); assert.ok(Math.abs(k.time - orig.keys[j].time * 1.5) < 1e-4 || k.time === 3.9); });
  });
  assert.ok(longer.tracks.every((t) => t.keys.every((k, j, all) => j === 0 || k.time > all[j - 1].time)), 'key order is preserved');
  const shorter = retimeMotion(art, motion, rig, 1.3);
  assert.equal(shorter.duration, 1.3);
});

test('a retimed walk still holds its planted feet; unreasonable or pointless retimes are refused', () => {
  const rig = readRig(rigSpec, art, motion)!;
  const walkOnly = readMotion({ duration: 2.6, walk }, art);
  const slower = retimeMotion(art, walkOnly, rig, 3.4);
  const r = inspectMotion(art, slower, rig);
  assert.ok(r.max_slip_px < 0.75, `still no sliding after retiming: ${r.max_slip_px}`);
  assert.throws(() => retimeMotion(art, motion, rig, 2.6), /already has this length/);
  assert.throws(() => retimeMotion(art, motion, rig, 12), /four times/);
  assert.throws(() => retimeMotion(art, motion, rig, 0.3), /four times/);
  assert.throws(() => retimeMotion(art, motion, rig, 'long'), /between 0.1 and 60/);
  assert.throws(() => retimeMotion(art, motion, rig, 90), /between 0.1 and 60/);
});
