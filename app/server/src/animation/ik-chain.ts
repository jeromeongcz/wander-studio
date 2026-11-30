// N-bone inverse kinematics (V3-CHAR-01): an arm with a hand, a leg with a foot, a tail or a tentacle of up to six bones follows
// target keyframes. Solved with FABRIK (forward-and-backward reaching), seeded from the rest pose and from the previous key, so the
// same inputs always give the same pose and the chain does not flip between keys. The result is baked into ordinary rotation tracks
// (one per bone, about that bone's own rest pivot), exactly like the two-bone solver: nothing is solved while playing.
import { EngineError } from '../engine.ts';

const bad = (m: string): never => { throw new EngineError('VALIDATION', m); };
type Point = [number, number];
const rad = (d: number) => (d * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;
const EASES = ['linear', 'smooth', 'easeIn', 'easeOut', 'step'];
const ease = (e: string | undefined, t: number) => (e === 'smooth' ? t * t * (3 - 2 * t) : e === 'easeIn' ? t * t : e === 'easeOut' ? 1 - (1 - t) * (1 - t) : e === 'step' ? 0 : t);
const num = (v: unknown, lo: number, hi: number, what: string): number => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : bad(`Invalid IK chain ${what}: use a number from ${lo} to ${hi}.`));
const pt = (v: unknown, what: string): Point => (Array.isArray(v) && v.length === 2 ? [num(v[0], -10000, 10000, what), num(v[1], -10000, 10000, what)] : bad(`IK chain ${what} must be [x,y].`));

export interface ChainSolution { joints: Point[]; angles: number[]; reachable: boolean }

/** Joint positions (origin first, tip last) for a chain reaching `target`, starting from `start` joints. Lengths are always preserved. */
export function solveChain(origin: Point, lengths: number[], target: Point, start: Point[]): ChainSolution {
  const n = lengths.length;
  const total = lengths.reduce((a, b) => a + b, 0);
  const p = start.map((q) => [...q] as Point);
  p[0] = [...origin];
  const dist = Math.hypot(target[0] - origin[0], target[1] - origin[1]);
  const reachable = dist <= total + 1e-9;
  if (!reachable) {
    // out of reach: stretch straight toward the target
    const a = Math.atan2(target[1] - origin[1], target[0] - origin[0]);
    for (let i = 0; i < n; i++) p[i + 1] = [p[i][0] + lengths[i] * Math.cos(a), p[i][1] + lengths[i] * Math.sin(a)];
  } else {
    for (let iter = 0; iter < 60; iter++) {
      if (Math.hypot(p[n][0] - target[0], p[n][1] - target[1]) < 0.01) break;
      p[n] = [...target];
      for (let i = n - 1; i >= 0; i--) { const d = Math.hypot(p[i][0] - p[i + 1][0], p[i][1] - p[i + 1][1]) || 1e-9; const k = lengths[i] / d; p[i] = [p[i + 1][0] + (p[i][0] - p[i + 1][0]) * k, p[i + 1][1] + (p[i][1] - p[i + 1][1]) * k]; }
      p[0] = [...origin];
      for (let i = 0; i < n; i++) { const d = Math.hypot(p[i + 1][0] - p[i][0], p[i + 1][1] - p[i][1]) || 1e-9; const k = lengths[i] / d; p[i + 1] = [p[i][0] + (p[i + 1][0] - p[i][0]) * k, p[i][1] + (p[i + 1][1] - p[i][1]) * k]; }
    }
  }
  return { joints: p, angles: lengths.map((_, i) => Math.atan2(p[i + 1][1] - p[i][1], p[i + 1][0] - p[i][0])), reachable };
}

export interface ChainSpec { groups: string[]; origin: Point; lengths: number[]; restDegrees?: number; bend?: 'clockwise' | 'counterclockwise'; keys: { time: number; target: Point; ease?: string }[] }

/**
 * Bake target keyframes into rotation tracks. Between two keys the target travels with the first key's easing and is solved at a few
 * points, so the bones sweep a believable arc instead of cutting straight between two poses.
 */
export function bakeChain(spec: ChainSpec) {
  const groups = Array.isArray(spec.groups) && spec.groups.length >= 3 && spec.groups.length <= 6 && spec.groups.every((g) => typeof g === 'string' && /^[A-Za-z_][A-Za-z0-9_.:-]{0,95}$/.test(g)) && new Set(spec.groups).size === spec.groups.length ? spec.groups : bad('An IK chain is 3 to 6 distinct named groups (use the two-bone IK for two).');
  const n = groups.length;
  const lengths = Array.isArray(spec.lengths) && spec.lengths.length === n ? spec.lengths.map((l) => num(l, 0.01, 10000, 'bone length')) : bad('Give one length per bone.');
  const origin = pt(spec.origin, 'origin');
  const restDeg = num(spec.restDegrees ?? 90, -720, 720, 'rest direction');
  const bend = spec.bend === undefined ? 'clockwise' : spec.bend === 'clockwise' || spec.bend === 'counterclockwise' ? spec.bend : bad('Bend is clockwise or counterclockwise.');
  if (!Array.isArray(spec.keys) || spec.keys.length < 2 || spec.keys.length > 40) bad('Use 2–40 IK chain target keys.');
  // rest pose: straight along the rest direction; a small sideways nudge (the bend) lets the solver choose a side deterministically
  const sign = bend === 'clockwise' ? 1 : -1;
  const restPivots: Point[] = [origin];
  for (let i = 0; i < n; i++) { const r = rad(restDeg); restPivots.push([restPivots[i][0] + lengths[i] * Math.cos(r), restPivots[i][1] + lengths[i] * Math.sin(r)]); }
  const seed: Point[] = restPivots.map((q, i) => { const r = rad(restDeg + 90 * sign); const bump = Math.sin((Math.PI * i) / n) * lengths[0] * 0.02; return [q[0] + bump * Math.cos(r), q[1] + bump * Math.sin(r)] as Point; });
  const sub = Math.max(1, Math.min(6, Math.floor(76 / Math.max(1, spec.keys.length - 1))));
  const samples: { time: number; angles: number[]; reachable: boolean; ease?: string }[] = [];
  let last = -1, joints = seed;
  let prevAngles: number[] | undefined;
  const solveAt = (time: number, target: Point, e?: string) => {
    const s = solveChain(origin, lengths, target, joints);
    joints = s.joints;
    // continuous angles: no jump of a whole turn between neighbouring samples
    const angles = s.angles.map((a, i) => { let d = deg(a); if (prevAngles) d += 360 * Math.round((prevAngles[i] - d) / 360); return d; });
    prevAngles = angles;
    samples.push({ time, angles, reachable: s.reachable, ease: e });
  };
  const keys = spec.keys.map((k) => {
    const time = num(k.time, 0, 60, 'key time');
    if (time <= last) bad('IK chain target keys must be in strictly increasing order.');
    last = time;
    if (k.ease !== undefined && !EASES.includes(k.ease)) bad('Invalid IK chain key easing.');
    return { time, target: pt(k.target, 'target'), ease: k.ease };
  });
  keys.forEach((k, i) => {
    if (i > 0) {
      const a = keys[i - 1];
      for (let s = 1; s < sub; s++) { const f = ease(a.ease, s / sub); solveAt(a.time + ((k.time - a.time) * s) / sub, [a.target[0] + (k.target[0] - a.target[0]) * f, a.target[1] + (k.target[1] - a.target[1]) * f], 'linear'); }
    }
    solveAt(k.time, k.target, k.ease);
  });
  const r = (x: number) => Number(x.toFixed(4));
  const tracks = groups.map((g, i) => ({
    target: g, property: 'rotate' as const, pivot: restPivots[i].map(r) as Point,
    keys: samples.map((s) => ({ time: r(s.time), value: r(i === 0 ? s.angles[0] - restDeg : s.angles[i] - s.angles[i - 1]), ...(s.ease ? { ease: s.ease } : {}) })),
  }));
  return { tracks, clampedKeyTimes: samples.filter((s) => !s.reachable).map((s) => s.time) };
}
