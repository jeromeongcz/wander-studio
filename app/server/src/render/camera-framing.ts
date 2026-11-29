// Camera framing for a moving subject (V3-CAM-01). The existing camera keeps a fixed focal point in frame; a character who
// walks across the picture needs the frame to follow. This module measures where the camera window is at any moment
// (the same zoom and centre keyframes and easing the renderer uses), checks a subject's path against it, and works out a
// tracking camera that follows the path. Pure functions, no AI, no random.
import { cameraMove } from './camera.ts';
import type { Easing } from './camera.ts';
import { motionPlan } from './motion.ts';
import type { Camera } from './motion.ts';

export interface SubjectPoint { t: number; x: number; y: number } // x, y relative to the picture (0..1)
export interface FramingFinding { id: string; severity: 'error' | 'warn' | 'info'; message: string; at?: number }
export interface FramingReport { samples: number; worst_margin: number; findings: FramingFinding[]; passed: boolean }

/** The easing the renderer applies (same curves as camera.ts `easingExpr`), evaluated for p in 0..1. */
export function easeAt(easing: Easing, p: number, curve = 1.6): number {
  const x = Math.max(0, Math.min(1, p));
  switch (easing) {
    case 'linear': return x;
    case 'ease_in': return x * x;
    case 'ease_out': return 1 - (1 - x) ** 2;
    case 'ease_in_out': return x < 0.5 ? 2 * x * x : 1 - (2 - 2 * x) ** 2 / 2;
    case 'cinematic': return x ** 3 * (x * (x * 6 - 15) + 10);
    case 'dramatic': return x ** 3;
    case 'custom': return x ** curve;
  }
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round = (x: number) => Number(x.toFixed(4));

/** The camera window (centre and half-size, in picture units) at time `t` of a clip of `duration` seconds. */
export function windowAt(cam: Camera, focal: { x: number; y: number }, duration: number, t: number) {
  const m = cameraMove(cam, focal, motionPlan);
  const moveSeconds = cam.move_seconds ?? duration;
  const p = easeAt(m.easing, moveSeconds > 0 ? t / moveSeconds : 1, cam.curve);
  const z = lerp(m.plan.z0, m.plan.z1, p);
  return { cx: lerp(m.plan.cx0, m.plan.cx1, p), cy: lerp(m.plan.cy0, m.plan.cy1, p), half: 0.5 / z, zoom: z };
}

/**
 * Check a subject's path against the camera. `margin` is the share of the window kept clear on each side (0.1 = the
 * subject should stay in the inner 80%). Leaving the window is an error; leaving the safe inner area is a warning.
 */
export function inspectFraming(cam: Camera, focal: { x: number; y: number }, subject: SubjectPoint[], duration: number, margin = 0.1, captions?: { top: number; severity: 'warn' | 'info' }): FramingReport {
  const findings: FramingFinding[] = [];
  let captionAt: number | undefined;
  let worst = 1;
  let outAt: number | undefined, edgeAt: number | undefined;
  for (const s of subject) {
    const w = windowAt(cam, focal, duration, s.t);
    // distance from the window's edge, as a share of the window (negative = outside)
    const dx = (w.half - Math.abs(s.x - w.cx)) / (2 * w.half), dy = (w.half - Math.abs(s.y - w.cy)) / (2 * w.half);
    const edge = Math.min(dx, dy);
    if (edge < worst) worst = edge;
    if (edge < 0 && outAt === undefined) outAt = s.t;
    else if (edge < margin && edgeAt === undefined) edgeAt = s.t;
    // where the subject lands on the screen: captions sit in the band below `top` (a share of the frame height)
    if (captions && captionAt === undefined && edge >= 0 && 0.5 + (s.y - w.cy) / (2 * w.half) > captions.top) captionAt = s.t;
  }
  if (outAt !== undefined) findings.push({ id: 'out-of-frame', severity: 'error', at: round(outAt), message: `The subject leaves the camera frame at ${outAt.toFixed(1)}s.` });
  if (edgeAt !== undefined && outAt === undefined) findings.push({ id: 'near-edge', severity: 'warn', at: round(edgeAt), message: `The subject comes within ${(margin * 100).toFixed(0)}% of the frame edge at ${edgeAt.toFixed(1)}s.` });
  if (captions && captionAt !== undefined) findings.push({ id: 'under-captions', severity: captions.severity, at: round(captionAt), message: `The subject is in the caption band (the bottom ${Math.round((1 - captions.top) * 100)}% of the frame) at ${captionAt.toFixed(1)}s, so subtitles will cover it.` });
  return { samples: subject.length, worst_margin: round(worst), findings, passed: !findings.some((f) => f.severity === 'error') };
}

/**
 * A camera that follows the subject: it starts on the subject's first position and ends on its last, at a steady zoom,
 * with even speed, clamped so the window never leaves the picture. Existing camera fields only (tracking, start, end,
 * start_zoom, end_zoom, easing, move_seconds), so the renderer needs nothing new.
 */
export function suggestTracking(subject: SubjectPoint[], duration: number, zoom = 1.35, intensity: Camera['intensity'] = 'medium'): Camera {
  const z = clamp(zoom, 1.05, 2.5);
  const first = subject[0], last = subject.at(-1)!;
  // rounded inward, so the window can never poke outside the picture by a rounding hair
  const lo = Math.ceil((0.5 / z) * 1e4) / 1e4, hi = Math.floor((1 - 0.5 / z) * 1e4) / 1e4;
  const keep = (c: number) => clamp(c, lo, hi);
  const dx = last.x - first.x;
  return {
    movement: 'tracking',
    ...(Math.abs(dx) > 0.02 ? { direction: dx > 0 ? 'left_to_right' : 'right_to_left' } : {}),
    intensity,
    start_zoom: z, end_zoom: z,
    start: { x: keep(first.x), y: keep(first.y) },
    end: { x: keep(last.x), y: keep(last.y) },
    easing: 'linear',
    move_seconds: Number(duration.toFixed(2)),
    focal: { x: round(last.x), y: round(last.y) },
  };
}
