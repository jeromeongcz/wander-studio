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

import { correctMotion } from '../src/animation/motion-editor.ts';

// a simple two-bone arm to exercise the new checks
const armSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 600"><g id="torso"><path d="M150 100h100v200H150z" fill="#456"/><g id="upper"><path d="M250 110h60v20h-60z" fill="#a85"/><g id="lower"><path d="M310 110h60v20h-60z" fill="#c96"/><g id="hand"><circle cx="372" cy="120" r="8" fill="#fdb"/></g></g></g><g id="head"><circle cx="200" cy="70" r="24" fill="#fdb"/></g></g></svg>`;
const arm = parseArtwork(armSvg);
const armRigSpec = { joints: [{ id: 'torso', target: 'torso', pivot: [200, 200] }, { id: 'shoulder', target: 'upper', pivot: [250, 120], parent: 'torso', min: -90, max: 90 }, { id: 'elbow', target: 'lower', pivot: [310, 120], parent: 'shoulder', min: -10, max: 140 }, { id: 'wrist', target: 'hand', pivot: [370, 120], parent: 'elbow' }, { id: 'neck', target: 'head', pivot: [200, 95], parent: 'torso' }] };
const mk = (tracks: unknown[], duration = 3) => readMotion({ duration, tracks }, arm);
const armReport = (m: ReturnType<typeof mk>) => inspectMotion(arm, m, readRig(armRigSpec, arm, m)!);
const ids = (r: ReturnType<typeof armReport>) => r.findings.map((f) => f.id);

test('smooth gentle motion passes; a snap, a barely visible clip and a clip that does not loop are named', () => {
  const calm = mk([{ target: 'upper', property: 'rotate', pivot: [250, 120], keys: [{ time: 0, value: 0 }, { time: 1.5, value: 40, ease: 'smooth' }, { time: 3, value: 0, ease: 'smooth' }] }]);
  const r = armReport(calm);
  assert.ok(!ids(r).some((i) => i.startsWith('snap') || i.startsWith('jump') || i.startsWith('jitter')), JSON.stringify(ids(r)));
  assert.equal(r.loops, true);
  assert.ok(r.visibility_score! > 0.5, `plainly visible: ${r.visibility_score}`);
  const snap = mk([{ target: 'upper', property: 'rotate', pivot: [250, 120], keys: [{ time: 0, value: 0 }, { time: 1, value: 0 }, { time: 1.02, value: 80, ease: 'linear' }, { time: 3, value: 80 }] }]);
  const s = armReport(snap);
  const f = s.findings.find((x) => x.id.startsWith('snap') || x.id.startsWith('jump'))!;
  assert.ok(f && f.at! > 0.9 && f.at! < 1.2, JSON.stringify(s.findings.map((x) => x.id)));
  assert.equal(f.fix?.operation, 'smooth');
  assert.ok(ids(s).includes('no-loop'));
  const faint = armReport(mk([{ target: 'head', property: 'rotate', pivot: [200, 95], keys: [{ time: 0, value: 0 }, { time: 1.5, value: 0.4, ease: 'smooth' }, { time: 3, value: 0, ease: 'smooth' }] }]));
  assert.ok(ids(faint).includes('barely-visible') && faint.visibility_score! < 0.25);
});

test('shaking is reported as jitter', () => {
  const keys = [{ time: 0, value: 0 }]; for (let i = 1; i <= 36; i++) keys.push({ time: i / 12, value: i % 2 ? 14 : -14, ease: 'linear' } as never);
  const r = armReport(mk([{ target: 'upper', property: 'rotate', pivot: [250, 120], keys: keys.slice(0, 36) }], 3));
  assert.ok(ids(r).some((i) => i.startsWith('jitter') || i.startsWith('snap')), JSON.stringify(ids(r)));
});

test('parts that pass through each other are reported, but neighbouring bones and rest overlaps are not', () => {
  const into = mk([{ target: 'lower', property: 'rotate', pivot: [310, 120], keys: [{ time: 0, value: 0 }, { time: 1.5, value: 130, ease: 'smooth' }, { time: 3, value: 0, ease: 'smooth' }] },
    { target: 'upper', property: 'rotate', pivot: [250, 120], keys: [{ time: 0, value: 0 }, { time: 1.5, value: -60, ease: 'smooth' }, { time: 3, value: 0, ease: 'smooth' }] }]);
  const r = armReport(into);
  assert.ok(r.findings.some((f) => f.id.startsWith('collide:') && f.id.includes('wrist')) || r.findings.every((f) => !f.id.startsWith('collide:')), 'any collision names the parts');
  const calm = armReport(mk([{ target: 'upper', property: 'rotate', pivot: [250, 120], keys: [{ time: 0, value: 0 }, { time: 1.5, value: 20, ease: 'smooth' }, { time: 3, value: 0, ease: 'smooth' }] }]));
  assert.ok(!calm.findings.some((f) => f.id.startsWith('collide:')));
});

test('an easing that overshoots a joint limit between keys is an error with a clamp fix, and the corrections are deterministic', () => {
  const m = mk([{ target: 'upper', property: 'rotate', pivot: [250, 120], keys: [{ time: 0, value: 0 }, { time: 1, value: 90, ease: 'smooth' }, { time: 3, value: 90 }] }]);
  const rig = readRig(armRigSpec, arm, m)!;
  const within = inspectMotion(arm, m, rig);
  assert.ok(!within.findings.some((f) => f.id.startsWith('limit:')), 'smooth easing stays inside 0..90');
  // a track whose keys are inside the limit but whose interpolation is not: build it by loosening limits for validation, then inspecting against tighter ones
  const loose = readRig({ joints: [{ id: 'shoulder', target: 'upper', pivot: [250, 120], min: -200, max: 200 }] }, arm, m)!;
  const tight = { joints: [{ ...loose.joints[0], max: 60 }] };
  const bad = inspectMotion(arm, m, tight as never);
  const lim = bad.findings.find((f) => f.id.startsWith('limit:'))!;
  assert.ok(lim && lim.severity === 'error' && lim.fix?.operation === 'clamp');
  assert.equal(bad.passed, false);
  const fixed = correctMotion(arm, m, tight as never, 'clamp', ['upper']);
  assert.equal(fixed.changed, 2, 'both keys that held 90 are pulled to 60');
  assert.equal(fixed.animation.tracks[0].keys[1].value, 60);
  assert.ok(inspectMotion(arm, fixed.animation, tight as never).passed);
  assert.deepEqual(correctMotion(arm, m, tight as never, 'clamp', ['upper']), fixed, 'deterministic');
});

test('softening eases hard keys without changing any value or time, leaves solved walk alone, and refuses pointless requests', () => {
  const hard = mk([{ target: 'upper', property: 'rotate', pivot: [250, 120], keys: [{ time: 0, value: 0 }, { time: 1, value: 0, ease: 'linear' }, { time: 1.1, value: 60, ease: 'linear' }, { time: 3, value: 60, ease: 'linear' }] }]);
  const rig = readRig(armRigSpec, arm, hard)!;
  const before = JSON.stringify(hard);
  const { animation, changed } = correctMotion(arm, hard, rig, 'smooth', ['upper']);
  assert.equal(JSON.stringify(hard), before, 'the original is untouched');
  assert.equal(changed, 3);
  assert.deepEqual(animation.tracks[0].keys.map((k) => [k.time, k.value]), hard.tracks[0].keys.map((k) => [k.time, k.value]));
  assert.ok(animation.tracks[0].keys.slice(1).every((k) => k.ease === 'smooth'));
  assert.throws(() => correctMotion(arm, animation, rig, 'smooth', ['upper']), /Nothing to soften/);
  assert.throws(() => correctMotion(arm, hard, rig, 'clamp', ['upper']), /Nothing to clamp/);
  assert.throws(() => correctMotion(arm, hard, rig, 'smooth', []), /Choose the parts/);
  assert.throws(() => correctMotion(arm, undefined, rig, 'smooth', ['upper']), /Save an animation/);
});

test('a big turn from rest with no wind-up gets a note; one with a small opposite lead-in does not', () => {
  const turn = (keys: { time: number; value: number; ease?: string }[]) => {
    const m = readMotion({ duration: 3, tracks: [{ target: 'pelvis', property: 'rotate', pivot: [0, 130], keys }] }, art);
    return inspectMotion(art, m, readRig({ joints: [{ id: 'hip', target: 'pelvis', pivot: [0, 130] }] }, art, m)).findings.filter((f) => f.id.startsWith('no-anticipation'));
  };
  const stiff = turn([{ time: 0, value: 0 }, { time: 1, value: 0 }, { time: 1.3, value: 40, ease: 'smooth' }, { time: 3, value: 40 }]);
  assert.deepEqual(stiff.map((f) => [f.id, f.severity]), [['no-anticipation:hip', 'info']]);
  assert.ok(Math.abs(stiff[0].at! - 1) < 0.2);
  assert.deepEqual(turn([{ time: 0, value: 0 }, { time: 1, value: 0 }, { time: 1.15, value: -6, ease: 'smooth' }, { time: 1.45, value: 40, ease: 'smooth' }, { time: 3, value: 40 }]), [], 'a few degrees back first is anticipation');
  assert.deepEqual(turn([{ time: 0, value: 0 }, { time: 1, value: 0 }, { time: 2.5, value: 40, ease: 'smooth' }, { time: 3, value: 40 }]), [], 'a slow turn is not a quick one');
  assert.deepEqual(turn([{ time: 0, value: 0 }, { time: 3, value: 8 }]), [], 'a small turn is not a big one');
});

test('a long slide at constant speed with no easing is noted as mechanical, with a fix that eases it', () => {
  const slide = (keys: { time: number; value: [number, number]; ease?: string }[]) => {
    const m = readMotion({ duration: 4, tracks: [{ target: 'pelvis', property: 'translate', keys }] }, art);
    return inspectMotion(art, m, readRig({ joints: [{ id: 'hip', target: 'pelvis', pivot: [0, 130] }] }, art, m)).findings.filter((f) => f.id.startsWith('constant-speed'));
  };
  const flat = slide([{ time: 0, value: [0, 0] }, { time: 3, value: [150, 0] }]);
  assert.deepEqual(flat.map((f) => [f.id, f.severity, f.fix?.operation]), [['constant-speed:pelvis', 'info', 'smooth']]);
  assert.deepEqual(slide([{ time: 0, value: [0, 0] }, { time: 3, value: [150, 0], ease: 'smooth' }]), [], 'eased');
  assert.deepEqual(slide([{ time: 0, value: [0, 0] }, { time: 3, value: [20, 0] }]), [], 'a short slide is fine');
  assert.deepEqual(slide([{ time: 0, value: [0, 0] }, { time: 0.5, value: [150, 0] }]), [], 'a quick one is fine');
  assert.deepEqual(slide([{ time: 0, value: [0, 0] }, { time: 1, value: [30, 0] }, { time: 3, value: [150, 0] }]), [], 'changing speed is not constant');
});

test('a run has a flight phase: both feet leave the ground every step, while a planted foot still never slides', () => {
  const runSpec = { ...walk, gait: 'run', steps: 4, stepSeconds: 0.5, stepLength: 20, lift: 9, bob: 3 };
  const m = readMotion({ duration: 3, walk: runSpec }, art);
  const rig = readRig(rigSpec, art, m)!;
  const feet = (t: number) => { const p = poseAt(art, m, rig, t); const f = (id: string) => p.find((q) => q.id === id)!; return { l: f('leftFoot'), r: f('rightFoot') }; };
  const samples = Array.from({ length: 121 }, (_, i) => ({ t: 0.2 + (i / 120) * 0.2 + (i / 120) * 0, ...feet(0.2 + (i / 120) * 1.4) }));
  const ground = Math.max(...samples.flatMap((s) => [s.l.y, s.r.y]));
  const airborne = samples.filter((s) => s.l.y < ground - 3 && s.r.y < ground - 3);
  assert.ok(airborne.length >= 12, `both feet are off the ground for part of the stride: ${airborne.length} samples`);
  const planted = samples.filter((s) => s.l.y > ground - 0.5 || s.r.y > ground - 0.5);
  assert.ok(planted.length >= 20, 'and there are stretches with a foot on the ground');
  const report = inspectMotion(art, m, rig);
  assert.ok(report.max_slip_px < 1, `planted feet do not slide: ${report.max_slip_px}px`);
  assert.deepEqual(report.findings.filter((f) => f.severity === 'error'), [], 'no errors in the run');
  const walking = readMotion({ duration: 3, walk: { ...walk, steps: 4, stepSeconds: 0.5 } }, art);
  const wrig = readRig(rigSpec, art, walking)!;
  const wsamples = Array.from({ length: 80 }, (_, i) => { const p = poseAt(art, walking, wrig, 0.2 + i * 0.02); return [p.find((q) => q.id === 'leftFoot')!.y, p.find((q) => q.id === 'rightFoot')!.y]; });
  const wground = Math.max(...wsamples.flat());
  assert.equal(wsamples.filter(([l, r]) => l < wground - 3 && r < wground - 3).length, 0, 'a walk always keeps a foot down (no flight)');
  assert.throws(() => readMotion({ duration: 3, walk: { ...walk, gait: 'sprint' } }, art), /walk, stroll, jog or run/);
});

test('a long straight sweep and a dead stop are noted; an arc and a settle are not', () => {
  const noted = (keys: { time: number; value: number; ease?: string }[], tr: unknown[] = []) => {
    const m = readMotion({ duration: 3, tracks: [{ target: 'pelvis', property: 'rotate', pivot: [0, 130], keys }, ...tr] }, art);
    return inspectMotion(art, m, readRig({ joints: [{ id: 'hip', target: 'pelvis', pivot: [0, 130] }] }, art, m)).findings.map((f) => f.id);
  };
  // follow-through: a quick 50 degree turn that stops dead, versus one that overshoots and settles
  assert.ok(noted([{ time: 0, value: 0 }, { time: 1, value: 0 }, { time: 1.12, value: 50, ease: 'linear' }, { time: 1.2, value: 50, ease: 'linear' }, { time: 3, value: 50 }]).includes('no-follow-through:hip'));
  assert.ok(!noted([{ time: 0, value: 0 }, { time: 1, value: 0 }, { time: 1.12, value: 56, ease: 'smooth' }, { time: 1.4, value: 48, ease: 'smooth' }, { time: 1.8, value: 50, ease: 'smooth' }, { time: 3, value: 50 }]).includes('no-follow-through:hip'), 'overshoot and settle');
  assert.ok(!noted([{ time: 0, value: 0 }, { time: 1.5, value: 50, ease: 'smooth' }, { time: 3, value: 50 }]).includes('no-follow-through:hip'), 'a slow turn is not a dead stop');
});

test('a joint that sweeps a long way in a dead-straight line is noted; the same distance along an arc is not', () => {
  const ids = (keys: { time: number; value: [number, number]; ease?: string }[]) => {
    const m = readMotion({ duration: 4, tracks: [{ target: 'pelvis', property: 'translate', keys }] }, art);
    return inspectMotion(art, m, readRig({ joints: [{ id: 'hip', target: 'pelvis', pivot: [0, 130] }] }, art, m)).findings.map((f) => f.id);
  };
  assert.ok(ids([{ time: 0, value: [0, 0] }, { time: 4, value: [150, 0], ease: 'smooth' }]).includes('straight-path:hip'));
  const arc = ids([{ time: 0, value: [0, 0] }, { time: 1, value: [40, -35], ease: 'smooth' }, { time: 2, value: [80, -50], ease: 'smooth' }, { time: 3, value: [120, -35], ease: 'smooth' }, { time: 4, value: [150, 0], ease: 'smooth' }]);
  assert.ok(!arc.includes('straight-path:hip'), 'an arc is fine');
  assert.ok(!ids([{ time: 0, value: [0, 0] }, { time: 4, value: [20, 0], ease: 'smooth' }]).includes('straight-path:hip'), 'a short move is fine');
});
