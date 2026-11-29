import assert from 'node:assert/strict';
import test from 'node:test';
import { EASINGS, easingExpr, validateCamera } from '../src/render/camera.ts';
import { easeAt, inspectFraming, suggestTracking, windowAt } from '../src/render/camera-framing.ts';
import type { SubjectPoint } from '../src/render/camera-framing.ts';
import { parseArtwork, readMotion, readRig } from '../src/animation/model.ts';
import { poseAt } from '../src/animation/pose.ts';

/** Evaluate the exact FFmpeg expression the renderer uses, so the JavaScript easing can be proven to match it. */
const ffmpeg = (easing: (typeof EASINGS)[number], p: number, curve: number) =>
  new Function('pow', 'if_', 'lt', `return ${easingExpr(easing, String(p), curve).replace(/\bif\(/g, 'if_(')};`)(Math.pow, (c: number, a: number, b: number) => (c ? a : b), (a: number, b: number) => (a < b ? 1 : 0)) as number;

test('the framing check uses the same easing curves as the renderer', () => {
  for (const e of EASINGS) for (const p of [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1]) assert.ok(Math.abs(easeAt(e, p, 2.2) - ffmpeg(e, p, 2.2)) < 1e-9, `${e} at ${p}`);
});

// a walker crossing the picture, read from the real FK pose of the real walk
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 640"><g id="placement" transform="translate(80 160)"><g id="walker">
  <g id="leftThigh"><path d="M-13 142L13 143L10 196L-9 197Z" fill="#62847b"/><g id="leftShin"><path d="M-9 192L10 193L7 238L-5 238Z" fill="#789"/><g id="leftFoot"><path d="M-5 232L24 237L22 244L-7 244Z" fill="#283137"/></g></g></g>
  <g id="rightThigh"><path d="M-7 142L20 145L16 197L-5 199Z" fill="#365858"/><g id="rightShin"><path d="M-6 192L15 193L12 238L-2 238Z" fill="#4b6866"/><g id="rightFoot"><path d="M-2 232L25 237L22 244L-4 244Z" fill="#171c21"/></g></g></g>
  <g id="pelvis"><path d="M-14 120h30v24h-30z" fill="#456"/></g></g></g></svg>`;
const art = parseArtwork(svg);
const walk = { root: 'walker', left: { upper: 'leftThigh', lower: 'leftShin', foot: 'leftFoot', hip: [0, 150], thigh: 45, shin: 42 },
  right: { upper: 'rightThigh', lower: 'rightShin', foot: 'rightFoot', hip: [4, 150], thigh: 45, shin: 42 }, groundY: 230, start: 0.2, steps: 4, stepSeconds: 1.1, stepLength: 56, lift: 11, bob: 2 };
const motion = readMotion({ duration: 5, walk }, art);
const rig = readRig({ joints: [{ id: 'hip', target: 'pelvis', pivot: [0, 130] }] }, art, motion)!;
const subject: SubjectPoint[] = Array.from({ length: 61 }, (_, i) => { const t = i / 12; const p = poseAt(art, motion, rig, t)[0]; return { t, x: p.x / 360, y: p.y / 640 }; });

test('a walker crossing the picture leaves a fixed camera, and the report says when', () => {
  assert.ok(subject.at(-1)!.x - subject[0].x > 0.3, `the walker really travels: ${subject[0].x} -> ${subject.at(-1)!.x}`);
  const at = { x: subject[0].x, y: subject[0].y };
  const fixed = { movement: 'static' as const, start_zoom: 2, end_zoom: 2, start: at, end: at }; // framed on the walker's first position and held
  const r = inspectFraming(fixed, { x: subject[0].x, y: subject[0].y }, subject, 5);
  assert.equal(r.passed, false);
  const f = r.findings.find((x) => x.id === 'out-of-frame')!;
  assert.ok(f && f.at! > 1 && f.at! < 5, `reported when it leaves: ${f?.at}`);
  assert.ok(r.worst_margin < 0);
});

test('a suggested tracking camera follows the walker and keeps it framed throughout', () => {
  const cam = suggestTracking(subject, 5, 2);
  assert.equal(cam.movement, 'tracking');
  assert.equal(cam.direction, 'left_to_right');
  assert.equal(cam.easing, 'linear');
  assert.deepEqual(validateCamera(cam), cam, 'it is a valid camera the renderer already accepts');
  const r = inspectFraming(cam, cam.focal!, subject, 5);
  assert.equal(r.passed, true, JSON.stringify(r.findings));
  assert.ok(r.worst_margin > 0.1, `the walker stays well inside the frame: ${r.worst_margin}`);
  // the window really moves with the subject
  const early = windowAt(cam, cam.focal!, 5, 0.5), late = windowAt(cam, cam.focal!, 5, 4.5);
  assert.ok(late.cx - early.cx > 0.2, `the camera pans along: ${early.cx} -> ${late.cx}`);
  assert.ok(Math.abs(early.zoom - 2) < 1e-6 && Math.abs(late.zoom - 2) < 1e-6, 'at a steady zoom');
});

test('the tracking window never leaves the picture, and a still subject gets no direction', () => {
  const edge: SubjectPoint[] = [{ t: 0, x: 0.02, y: 0.5 }, { t: 2, x: 0.98, y: 0.5 }];
  const cam = suggestTracking(edge, 2, 1.5);
  for (const t of [0, 1, 2]) { const w = windowAt(cam, cam.focal!, 2, t); assert.ok(w.cx - w.half >= -1e-9 && w.cx + w.half <= 1 + 1e-9, `inside the picture at ${t}s`); }
  const still = suggestTracking([{ t: 0, x: 0.5, y: 0.5 }, { t: 2, x: 0.505, y: 0.5 }], 2);
  assert.equal(still.direction, undefined);
  assert.equal(suggestTracking([{ t: 0, x: 0.1, y: 0.1 }, { t: 1, x: 0.1, y: 0.1 }], 1, 9).start_zoom, 2.5, 'zoom is bounded to what the renderer supports');
});

test('a subject near the edge is a warning, not an error', () => {
  const cam = { movement: 'static' as const, start_zoom: 1.6, end_zoom: 1.6, focal: { x: 0.5, y: 0.5 } };
  const nearEdge: SubjectPoint[] = [{ t: 0, x: 0.5, y: 0.5 }, { t: 1, x: 0.5 + 0.27, y: 0.5 }];
  const r = inspectFraming(cam, { x: 0.5, y: 0.5 }, nearEdge, 1);
  assert.equal(r.passed, true);
  assert.deepEqual(r.findings.map((f) => f.id), ['near-edge']);
});

test('a subject that sits in the caption band is reported, as a warning when space was reserved', async () => {
  const { inspectFraming } = await import('../src/render/camera-framing.ts');
  const cam = { movement: 'static' as const };
  const high = [{ t: 0, x: 0.5, y: 0.4 }, { t: 1, x: 0.5, y: 0.5 }];
  const low = [{ t: 0, x: 0.5, y: 0.5 }, { t: 1, x: 0.5, y: 0.84 }];
  assert.deepEqual(inspectFraming(cam, { x: 0.5, y: 0.5 }, high, 1, 0.1, { top: 0.8, severity: 'warn' }).findings, []);
  const r = inspectFraming(cam, { x: 0.5, y: 0.5 }, low, 1, 0.1, { top: 0.8, severity: 'warn' });
  assert.deepEqual(r.findings.map((f) => [f.id, f.severity, f.at]), [['under-captions', 'warn', 1]]);
  assert.equal(r.passed, true, 'a warning does not fail the check');
  assert.equal(inspectFraming(cam, { x: 0.5, y: 0.5 }, low, 1, 0.1).findings.length, 0, 'not asked, not reported');
  assert.equal(inspectFraming(cam, { x: 0.5, y: 0.5 }, low, 1, 0.1, { top: 0.8, severity: 'info' }).findings[0].severity, 'info');
});
