// Forward-kinematics pose evaluation and deterministic motion inspection (V3-CHAR-01 / V3-TIME-03). The pose of a rig at
// a moment is read from the frame the renderer itself produces, so what is measured is exactly what is drawn: every
// ancestor's transform is composed down to each joint's pivot. No AI, no randomness, CPU only.
import { EngineError } from '../engine.ts';
import { drawFrame, parseArtwork, sampleTrack } from './model.ts';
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

export const worldMatrix = (el: DrawingElement): Mat => {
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

export interface MotionFinding { id: string; severity: 'error' | 'warn' | 'info'; message: string; at?: number; fix?: { operation: 'smooth' | 'clamp'; targets: string[]; label: string } }
export interface MotionReport {
  sampled: number; fps: number; feet: string[]; hip: string | null;
  planted_samples: number; max_slip_px: number; max_balance_ratio: number | null;
  visibility_score: number | null; loops: boolean | null;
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
  const empty: MotionReport = { sampled: 0, fps, feet: [], hip: null, planted_samples: 0, max_slip_px: 0, max_balance_ratio: null, visibility_score: null, loops: null, findings: [], passed: true };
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

  // ---- naturalness, visibility, collision, joint limits, continuity ----
  const diag = Math.hypot(width, height);
  const targetOf = new Map(rig.joints.map((j) => [j.id, j.target]));
  const snapPx = Math.max(30, width * 0.1), snapDeg = 40;
  for (const j of rig.joints) {
    let worstPx = 0, atPx = 0, worstDeg = 0, atDeg = 0;
    for (let i = 1; i < series.length; i++) {
      const a = series[i - 1].pose.get(j.id)!, b = series[i].pose.get(j.id)!;
      const px = Math.hypot(b.x - a.x, b.y - a.y);
      let dd = Math.abs(b.degrees - a.degrees); dd = Math.min(dd, 360 - dd);
      if (px > worstPx) { worstPx = px; atPx = series[i].t; }
      if (dd > worstDeg) { worstDeg = dd; atDeg = series[i].t; }
    }
    const fix = { operation: 'smooth' as const, targets: [j.target], label: `Soften ${j.target}` };
    if (worstPx > snapPx) findings.push({ id: `jump:${j.id}`, severity: 'warn', at: round(atPx), message: `${j.id} jumps ${worstPx.toFixed(0)} px in one frame at ${atPx.toFixed(1)}s, which reads as a cut rather than motion.`, fix });
    else if (worstDeg > snapDeg) findings.push({ id: `snap:${j.id}`, severity: 'warn', at: round(atDeg), message: `${j.id} turns ${worstDeg.toFixed(0)}° in one frame at ${atDeg.toFixed(1)}s, which looks like a snap.`, fix });
    // jitter: the joint keeps reversing direction by a visible amount within a few frames
    const rev: number[] = [];
    for (let i = 2; i < series.length; i++) {
      const d1 = series[i - 1].pose.get(j.id)!.x - series[i - 2].pose.get(j.id)!.x, d2 = series[i].pose.get(j.id)!.x - series[i - 1].pose.get(j.id)!.x;
      rev.push(Math.abs(d1) > 1.5 && Math.abs(d2) > 1.5 && Math.sign(d1) !== Math.sign(d2) ? 1 : 0);
    }
    for (let i = 0; i + 8 <= rev.length; i++) if (rev.slice(i, i + 8).reduce((n, v) => n + v, 0) >= 6) { findings.push({ id: `jitter:${j.id}`, severity: 'warn', at: round(series[i + 2].t), message: `${j.id} shakes back and forth at ${series[i + 2].t.toFixed(1)}s.`, fix }); break; }
  }
  // anticipation: a big, quick turn that starts from rest with no small wind-up the other way reads as stiff (a note, not a fault)
  for (const j of rig.joints) {
    const deg = series.map((q) => q.pose.get(j.id)!.degrees);
    const d0 = deg[0];
    const onset = deg.findIndex((v) => Math.abs(v - d0) > 1.5);
    if (onset < 1) continue;
    const t0 = series[onset].t;
    const after = series.filter((q) => q.t >= t0 && q.t <= t0 + 0.5).map((q) => q.pose.get(j.id)!.degrees - deg[onset - 1]);
    const swing = after.reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a), 0);
    if (Math.abs(swing) < 25) continue;
    const windup = after.some((v) => Math.sign(v) === -Math.sign(swing) && Math.abs(v) >= 2);
    if (!windup) findings.push({ id: `no-anticipation:${j.id}`, severity: 'info', at: round(t0), message: `${j.id} turns ${Math.abs(swing).toFixed(0)}° within half a second at ${t0.toFixed(1)}s with no small wind-up the other way first, which can look stiff. A few degrees back before the move gives it anticipation.` });
  }
  // arcs: a joint that travels a long way in a perfectly straight line looks mechanical; living parts move in curves (a note, not a fault)
  for (const j of rig.joints) {
    if (FOOT.test(j.id) || FOOT.test(j.target)) continue; // planted feet and steps have their own rules
    const pts = series.map((q) => q.pose.get(j.id)!);
    const moving = pts.filter((_, i) => i === 0 || Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y) > 0.05);
    if (moving.length < 8) continue;
    let run: typeof pts = [pts[0]]; let found = false;
    const flush = () => {
      if (run.length >= 8 && !found) {
        const a = run[0], b = run.at(-1)!, chord = Math.hypot(b.x - a.x, b.y - a.y);
        if (chord > 0.12 * diag) {
          const dev = Math.max(...run.map((q) => Math.abs((b.x - a.x) * (a.y - q.y) - (a.x - q.x) * (b.y - a.y)) / chord));
          if (dev < 0.012 * chord) { found = true; findings.push({ id: `straight-path:${j.id}`, severity: 'info', message: `${j.id} travels ${chord.toFixed(0)} px in an almost perfectly straight line, which reads as mechanical. Arms and heads usually move in a gentle arc.` }); }
        }
      }
      run = [];
    };
    for (let i = 1; i < pts.length; i++) {
      run.push(pts[i - 1]);
      const turn = i >= 2 ? (pts[i].x - pts[i - 1].x) * (pts[i - 1].x - pts[i - 2].x) + (pts[i].y - pts[i - 1].y) * (pts[i - 1].y - pts[i - 2].y) : 1;
      if (turn < 0) flush(); // reversed direction: a new stroke
    }
    run.push(pts.at(-1)!); flush();
  }
  // follow-through: a part that turns fast and then stops dead in a single frame, with no settle, looks stiff (a note, not a fault)
  for (const j of rig.joints) {
    const deg = series.map((q) => q.pose.get(j.id)!.degrees);
    const dt = series.length > 1 ? series[1].t - series[0].t : 1 / 8;
    for (let i = 2; i < deg.length - 3; i++) {
      const v0 = Math.abs(deg[i - 1] - deg[i - 2]) / dt, v1 = Math.abs(deg[i] - deg[i - 1]) / dt;
      const after = Math.max(...[1, 2, 3].map((k) => Math.abs(deg[i + k] - deg[i + k - 1]) / dt));
      if (v0 > 150 && v1 < 6 && after < 6) {
        const overshoot = Math.sign(deg[i - 1] - deg[i - 2]) * (deg[i + 3] - deg[i]);
        if (overshoot <= 0.5) { findings.push({ id: `no-follow-through:${j.id}`, severity: 'info', at: round(series[i].t), message: `${j.id} turns at about ${v0.toFixed(0)}°/s and then stops dead at ${series[i].t.toFixed(1)}s. A little overshoot and settle (follow-through) makes it feel weighted.` }); break; }
      }
    }
  }
  // mechanical motion: a long slide at one constant speed with no easing reads as a machine, not a living thing (a note, not a fault)
  for (const tr of motion.tracks) {
    if (tr.property !== 'translate' || tr.keys.length < 2 || tr.id?.startsWith('walk-v1-') || tr.id?.startsWith('ik-')) continue;
    const pts = tr.keys.map((k) => ({ t: k.time, v: k.value as [number, number] })).filter((p) => Array.isArray(p.v));
    if (pts.length < 2 || tr.keys.slice(1).some((k) => k.ease && k.ease !== 'linear')) continue;
    const span = pts.at(-1)!.t - pts[0].t;
    const dist = Math.hypot(pts.at(-1)!.v[0] - pts[0].v[0], pts.at(-1)!.v[1] - pts[0].v[1]);
    if (span < 1 || dist < 0.08 * diag) continue;
    const speeds = pts.slice(1).map((p, i) => Math.hypot(p.v[0] - pts[i].v[0], p.v[1] - pts[i].v[1]) / (p.t - pts[i].t));
    if (Math.max(...speeds) - Math.min(...speeds) > 0.02 * Math.max(...speeds)) continue;
    findings.push({ id: `constant-speed:${tr.target}`, severity: 'info', at: round(pts[0].t), message: `${tr.target} slides ${dist.toFixed(0)} px at one constant speed with no easing, which looks mechanical. Easing the start and stop makes it feel alive.`, fix: { operation: 'smooth', targets: [tr.target], label: `Ease ${tr.target}` } });
  }
  // visibility: how far the best-moving joint travels, against the picture size
  let best = 0;
  for (const j of rig.joints) { let path = 0; for (let i = 1; i < series.length; i++) { const a = series[i - 1].pose.get(j.id)!, b = series[i].pose.get(j.id)!; path += Math.hypot(b.x - a.x, b.y - a.y); } best = Math.max(best, path); }
  const visibility = round(Math.min(1, best / (0.08 * diag)));
  if (visibility < 0.25) findings.push({ id: 'barely-visible', severity: 'warn', message: `The motion is hard to see: the most-moving joint travels only ${(best / diag * 100).toFixed(1)}% of the picture size in the whole clip.` });
  // collision: parts of the body that should not pass through each other (neighbouring bones and foot-with-foot are expected to meet)
  const parent = new Map(rig.joints.map((j) => [j.id, j.parent]));
  const near = Math.max(4, width * 0.012);
  const meets = (a: string, b: string) => parent.get(a) === b || parent.get(b) === a || (parent.get(a) !== undefined && parent.get(a) === parent.get(b)) || (FOOT.test(a) && FOOT.test(b));
  const start = series[0];
  for (let x = 0; x < rig.joints.length; x++) for (let y = x + 1; y < rig.joints.length; y++) {
    const a = rig.joints[x].id, b = rig.joints[y].id;
    if (meets(a, b)) continue;
    const d0 = Math.hypot(start.pose.get(a)!.x - start.pose.get(b)!.x, start.pose.get(a)!.y - start.pose.get(b)!.y);
    if (d0 < near) continue; // already overlapping at rest: the artwork is built that way
    const hit = series.find((q) => Math.hypot(q.pose.get(a)!.x - q.pose.get(b)!.x, q.pose.get(a)!.y - q.pose.get(b)!.y) < near);
    if (hit) { findings.push({ id: `collide:${a}:${b}`, severity: 'warn', at: round(hit.t), message: `${a} passes through ${b} at ${hit.t.toFixed(1)}s.` }); }
  }
  // joint limits between keys (an easing can overshoot the keys that were checked)
  for (const j of rig.joints) {
    if (j.min === undefined && j.max === undefined) continue;
    const track = motion.tracks.find((t) => t.target === j.target && t.property === 'rotate');
    if (!track) continue;
    for (let i = 0; i < series.length; i++) {
      const v = sampleTrack(track, series[i].t);
      if (typeof v === 'number' && (v < (j.min ?? -720) - 0.01 || v > (j.max ?? 720) + 0.01)) { findings.push({ id: `limit:${j.id}`, severity: 'error', at: round(series[i].t), message: `${j.id} turns to ${v.toFixed(0)}° at ${series[i].t.toFixed(1)}s, past its limit of ${j.min ?? '-∞'}…${j.max ?? '∞'}°.`, fix: { operation: 'clamp', targets: [j.target], label: `Keep ${j.target} within its limits` } }); break; }
    }
  }
  // continuity: does the clip end where it began (so it can repeat or join the next one)?
  const end = series.at(-1)!;
  const drift = Math.max(...rig.joints.map((j) => Math.hypot(end.pose.get(j.id)!.x - start.pose.get(j.id)!.x, end.pose.get(j.id)!.y - start.pose.get(j.id)!.y)));
  const loops = drift < width * 0.03;
  if (!loops) findings.push({ id: 'no-loop', severity: 'info', message: `The clip does not end in its starting pose (the furthest joint is ${drift.toFixed(0)} px away), so it will not repeat smoothly.` });
  void targetOf;

  const rank = { error: 0, warn: 1, info: 2 } as const;
  findings.sort((a, b) => rank[a.severity] - rank[b.severity] || (a.at ?? 0) - (b.at ?? 0));
  return { sampled: series.length, fps, feet, hip, planted_samples: planted, max_slip_px: round(maxSlip), max_balance_ratio: maxBalance, visibility_score: visibility, loops, findings, passed: !findings.some((f) => f.severity === 'error') };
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
