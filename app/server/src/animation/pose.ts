// Forward-kinematics pose evaluation and deterministic motion inspection (V3-CHAR-01 / V3-TIME-03). The pose of a rig at
// a moment is read from the frame the renderer itself produces, so what is measured is exactly what is drawn: every
// ancestor's transform is composed down to each joint's pivot. No AI, no randomness, CPU only.
import { EngineError } from '../engine.ts';
import { drawFrame, parseArtwork } from './model.ts';
import type { Drawing, DrawingElement, Motion, Rig } from './model.ts';

export type Mat = [number, number, number, number, number, number]; // SVG matrix(a b c d e f)
const I: Mat = [1, 0, 0, 1, 0, 0];
const mul = (m: Mat, n: Mat): Mat => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];
const apply = (m: Mat, p: [number, number]): [number, number] => [m[0] * p[0] + m[2] * p[1] + m[4], m[1] * p[0] + m[3] * p[1] + m[5]];

/** An SVG transform list, as a matrix (applied right to left, like the browser does). */
export function parseTransform(text: string | undefined): Mat {
  let m = I;
  for (const [, fn, raw] of (text ?? '').matchAll(/(\w+)\(([^)]*)\)/g)) {
    const a = raw.trim().split(/[\s,]+/).filter(Boolean).map(Number);
    if (a.some((x) => !Number.isFinite(x))) throw new EngineError('VALIDATION', `Unreadable transform ${fn}(${raw}).`);
    let n: Mat;
    if (fn === 'translate') n = [1, 0, 0, 1, a[0] ?? 0, a[1] ?? 0];
    else if (fn === 'scale') n = [a[0] ?? 1, 0, 0, a[1] ?? a[0] ?? 1, 0, 0];
    else if (fn === 'rotate') {
      const r = ((a[0] ?? 0) * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r);
      n = [c, s, -s, c, 0, 0];
      if (a.length >= 3) n = mul(mul([1, 0, 0, 1, a[1], a[2]], n), [1, 0, 0, 1, -a[1], -a[2]]);
    } else if (fn === 'matrix' && a.length === 6) n = a as Mat;
    else throw new EngineError('VALIDATION', `The ${fn} transform cannot be inspected.`);
    m = mul(m, n);
  }
  return m;
}

const worldMatrix = (el: DrawingElement): Mat => {
  const chain: DrawingElement[] = [];
  for (let at: DrawingElement | undefined = el; at; at = at.parent) chain.unshift(at);
  return chain.reduce<Mat>((m, e) => mul(m, parseTransform(e.attr.transform)), I);
};

export interface JointPose { id: string; x: number; y: number; degrees: number }

/** Where every rig joint is, in the artwork's own coordinates, at time `t`. */
export function poseAt(drawing: Drawing, motion: Motion, rig: Rig, t: number): JointPose[] {
  const frame = parseArtwork(drawFrame(drawing, motion, t, drawing.size[0], drawing.size[1]));
  return rig.joints.map((j) => {
    const el = frame.ids.get(j.target);
    if (!el) throw new EngineError('VALIDATION', `Rig joint ${j.id} has no artwork group.`);
    const w = worldMatrix(el);
    const [x, y] = apply(w, j.pivot);
    return { id: j.id, x, y, degrees: (Math.atan2(w[1], w[0]) * 180) / Math.PI };
  });
}

export interface MotionFinding { id: string; severity: 'error' | 'warn' | 'info'; message: string; at?: number }
export interface MotionReport {
  sampled: number; fps: number; feet: string[]; hip: string | null;
  planted_samples: number; max_slip_px: number; max_balance_ratio: number | null;
  findings: MotionFinding[]; passed: boolean;
}
export interface InspectOptions { fps?: number; feet?: string[]; hip?: string }

const FOOT = /foot|ankle|paw|hoof|toe/i;
const HIP = /hip|pelvis|torso|body|root|waist/i;

/**
 * Inspect a clip by sampling it like the renderer. Checks (each measured, none guessed):
 * - foot sliding: a foot that is on the ground must not move sideways between frames;
 * - weight transfer: the hips stay over the feet that are on the ground;
 * - leaving the frame: a joint that travels outside the picture.
 * Feet and hip are the joints named in `options`, else found by name (foot/ankle/paw…, hip/pelvis/torso…).
 */
export function inspectMotion(drawing: Drawing, motion: Motion, rig: Rig | undefined, options: InspectOptions = {}): MotionReport {
  const fps = Math.max(4, Math.min(60, Math.round(options.fps ?? 24)));
  const empty: MotionReport = { sampled: 0, fps, feet: [], hip: null, planted_samples: 0, max_slip_px: 0, max_balance_ratio: null, findings: [], passed: true };
  if (!rig?.joints.length) return { ...empty, findings: [{ id: 'no-rig', severity: 'info', message: 'There is no rig, so foot contact and balance were not checked.' }] };
  const ids = new Set(rig.joints.map((j) => j.id));
  for (const id of [...(options.feet ?? []), ...(options.hip ? [options.hip] : [])]) if (!ids.has(id)) throw new EngineError('VALIDATION', `There is no rig joint called "${id}".`);
  const feet = options.feet ?? rig.joints.filter((j) => FOOT.test(j.id) || FOOT.test(j.target)).map((j) => j.id);
  const hip = options.hip ?? rig.joints.find((j) => HIP.test(j.id) || HIP.test(j.target))?.id ?? null;
  const [width, height] = drawing.size;
  const count = Math.max(1, Math.floor(motion.duration * fps));
  const series = Array.from({ length: count + 1 }, (_, i) => ({ t: Math.min(motion.duration, i / fps), pose: new Map(poseAt(drawing, motion, rig, Math.min(motion.duration, i / fps)).map((p) => [p.id, p])) }));
  const findings: MotionFinding[] = [];

  // leaving the frame
  const margin = Math.max(width, height) * 0.1;
  for (const j of rig.joints) {
    const out = series.find((s) => { const p = s.pose.get(j.id)!; return p.x < -margin || p.x > width + margin || p.y < -margin || p.y > height + margin; });
    if (out) findings.push({ id: `offscreen:${j.id}`, severity: 'warn', at: round(out.t), message: `${j.id} leaves the picture at ${out.t.toFixed(1)}s.` });
  }

  let planted = 0, maxSlip = 0, maxBalance: number | null = null;
  if (feet.length) {
    const lowest = Math.max(...series.flatMap((s) => feet.map((f) => s.pose.get(f)!.y)));
    const onGround = Math.max(0.5, height * 0.0008); // a foot barely off the floor is still swinging, so only a truly grounded foot counts
    const slipTol = Math.max(0.75, width * 0.002); // px per frame
    const isPlanted = (s: typeof series[number], f: string) => s.pose.get(f)!.y >= lowest - onGround;
    for (const f of feet) {
      let worst = 0, when = 0;
      for (let i = 1; i < series.length; i++) {
        if (isPlanted(series[i - 1], f) && isPlanted(series[i], f)) {
          const slip = Math.abs(series[i].pose.get(f)!.x - series[i - 1].pose.get(f)!.x);
          if (slip > worst) { worst = slip; when = series[i].t; }
        }
      }
      maxSlip = Math.max(maxSlip, worst);
      if (worst > slipTol) findings.push({ id: `slide:${f}`, severity: 'error', at: round(when), message: `${f} slides ${worst.toFixed(1)} px between frames while it is on the ground (at ${when.toFixed(1)}s).` });
    }
    for (const s of series) planted += feet.filter((f) => isPlanted(s, f)).length ? 1 : 0;
    if (hip) {
      const leg = Math.max(...series.flatMap((s) => feet.map((f) => Math.hypot(s.pose.get(hip)!.x - s.pose.get(f)!.x, s.pose.get(hip)!.y - s.pose.get(f)!.y))));
      let worst = 0, when = 0;
      for (const s of series) {
        const down = feet.filter((f) => isPlanted(s, f));
        if (!down.length || leg <= 0) continue;
        const support = down.reduce((n, f) => n + s.pose.get(f)!.x, 0) / down.length;
        const ratio = Math.abs(s.pose.get(hip)!.x - support) / leg;
        if (ratio > worst) { worst = ratio; when = s.t; }
      }
      maxBalance = round(worst);
      if (worst > 0.75) findings.push({ id: 'balance', severity: 'warn', at: round(when), message: `The hips are ${(worst * 100).toFixed(0)}% of a leg's length away from the feet on the ground at ${when.toFixed(1)}s, so the weight does not look supported.` });
    }
  } else findings.push({ id: 'no-feet', severity: 'info', message: 'No foot joints were found, so foot contact and balance were not checked. Name the feet to check them.' });

  const rank = { error: 0, warn: 1, info: 2 } as const;
  findings.sort((a, b) => rank[a.severity] - rank[b.severity] || (a.at ?? 0) - (b.at ?? 0));
  return { sampled: series.length, fps, feet, hip, planted_samples: planted, max_slip_px: round(maxSlip), max_balance_ratio: maxBalance, findings, passed: !findings.some((f) => f.severity === 'error') };
}
const round = (x: number) => Number(x.toFixed(3));

export interface Contact { t: number; foot: string; x: number; y: number }
export interface Track2 { t: number; x: number; y: number; height: number }

/**
 * When and where each foot touches the ground, and where the body is over time, read from the rig's real pose. A contact is
 * the moment a foot arrives on the ground (it was off it a moment before). `height` is how far the hips are above the
 * lowest ground reached, so a jump or a bounce lifts it. Feet and hip are found by name unless given.
 */
export function footContacts(drawing: Drawing, motion: Motion, rig: Rig, options: InspectOptions = {}): { contacts: Contact[]; body: Track2[]; feet: string[]; hip: string | null; ground: number } {
  const fps = Math.max(4, Math.min(60, Math.round(options.fps ?? 24)));
  const ids = new Set(rig.joints.map((j) => j.id));
  for (const id of [...(options.feet ?? []), ...(options.hip ? [options.hip] : [])]) if (!ids.has(id)) throw new EngineError('VALIDATION', `There is no rig joint called "${id}".`);
  const feet = options.feet ?? rig.joints.filter((j) => FOOT.test(j.id) || FOOT.test(j.target)).map((j) => j.id);
  const hip = options.hip ?? rig.joints.find((j) => HIP.test(j.id) || HIP.test(j.target))?.id ?? feet[0] ?? null;
  if (!feet.length) throw new EngineError('VALIDATION', 'No foot joints were found. Name the feet to place contact effects.');
  const count = Math.max(1, Math.floor(motion.duration * fps));
  const series = Array.from({ length: count + 1 }, (_, i) => { const t = Math.min(motion.duration, i / fps); return { t, pose: new Map(poseAt(drawing, motion, rig, t).map((p) => [p.id, p])) }; });
  const ground = Math.max(...series.flatMap((s) => feet.map((f) => s.pose.get(f)!.y)));
  const tol = Math.max(0.5, drawing.size[1] * 0.0008);
  const down = (s: typeof series[number], f: string) => s.pose.get(f)!.y >= ground - tol;
  const contacts: Contact[] = [];
  for (let i = 1; i < series.length; i++) for (const f of feet) if (down(series[i], f) && !down(series[i - 1], f)) contacts.push({ t: round(series[i].t), foot: f, x: round(series[i].pose.get(f)!.x), y: round(series[i].pose.get(f)!.y) });
  const body = series.map((s) => { const p = s.pose.get(hip ?? feet[0])!; return { t: round(s.t), x: round(p.x), y: round(p.y), height: round(Math.max(0, ground - Math.max(...feet.map((f) => s.pose.get(f)!.y)) + 0)) }; });
  return { contacts: contacts.sort((a, b) => a.t - b.t), body, feet, hip, ground };
}
