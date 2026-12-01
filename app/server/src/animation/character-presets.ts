import { normalizeEasing, type EasingWarning } from './easing.ts';
// Deterministic character presets (V3-CHAR-02): breathing, blinking and eye tracking, compiled into the motion tracks
// the renderer already plays. Nothing here calls an AI, uses a clock or random source; the same spec always gives the
// same tracks (blink timing comes from a seeded generator). Pivots are explicit so the artwork decides where each part
// turns; the existing motion validation still checks targets, pivots, key counts and limits.
import { EngineError } from '../engine.ts';
import { sine } from './environment-presets.ts';

const bad = (message: string): never => { throw new EngineError('VALIDATION', message); };
type Point = [number, number];
const record = (v: unknown, what: string): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : bad(`${what} must be an object.`));
const num = (v: unknown, lo: number, hi: number, what: string): number => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : bad(`Invalid ${what}: use a number from ${lo} to ${hi}.`));
const pair = (v: unknown, what: string): Point => (Array.isArray(v) && v.length === 2 ? [num(v[0], -10000, 10000, what), num(v[1], -10000, 10000, what)] : bad(`${what} must be [x,y].`));
const text = (v: unknown, what: string): string => (typeof v === 'string' && v.length > 0 && v.length <= 80 ? v : bad(`${what} must name an SVG group.`));
const round = (x: number) => Number(x.toFixed(4));

/** Small seeded generator (mulberry32), so blink timing is repeatable and never depends on Math.random. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Moments at which blinks start: about every `interval` seconds, varied ±30% by the seed, never overlapping. */
export function blinkTimes(duration: number, interval: number, blinkSeconds: number, seed: number): number[] {
  const rand = seeded(seed);
  const times: number[] = [];
  let t = interval * (0.5 + rand() * 0.5);
  while (t + blinkSeconds < duration - 0.05) {
    times.push(round(t));
    t += blinkSeconds + interval * (0.7 + rand() * 0.6);
  }
  return times;
}

type Track = { target: string; property: 'translate' | 'rotate' | 'scale' | 'opacity' | 'visibility'; pivot?: Point; keys: { time: number; value: number | Point | string; ease?: string }[] };

/**
 * spec = {
 *   breathing?: { target, pivot, amount?, period? }      // the chest/torso group rises and settles
 *   blink?:     { target, pivot, interval?, seconds?, seed? } // the eyes group closes briefly at seeded moments
 *   eyes?:      { target, max?, look: [{ time, x, y }] }  // the pupils glance toward points, clamped to `max` pixels
 *   idle?:      { target, pivot, degrees?, shift?, period?, seed?, head?: { target, pivot, degrees? } }  // standing still: a slow weight shift, a faint lean, the head answering it
 *   gestures?:  [{ target, property?, pivot?, start, end, value, in?, out?, wave? }]  // a raised arm, a nod; overlaps blend smoothly
 *   bends?:     [{ targets: [seg1..segN], pivots: [[x,y]..], keys: [{ time, degrees, ease? }], curve? }]  // layered deformation: one total bend spread along a chain of nested segments (a spine, a tail, a tentacle), more at the tip
 *   expressions?: { groups: { name: groupId }, cues: [{ time, expression }], fade? }  // which face group shows when; `fade` seconds cross-fades instead of switching instantly
 * }
 */
export function compileCharacter(value: unknown, duration: number, warn?: EasingWarning): Track[] {
  if (value === undefined) return [];
  const spec = record(value, 'The character motion');
  const out: Track[] = [];
  if (spec.breathing !== undefined) {
    const b = record(spec.breathing, 'Breathing');
    const amount = num(b.amount ?? 0.015, 0.002, 0.06, 'breathing amount');
    const period = num(b.period ?? 3.6, 1.5, 10, 'breathing period');
    const pivot = pair(b.pivot, 'breathing pivot');
    const cycles = Math.floor(duration / period + 1e-6);
    if (cycles < 1) bad('Breathing needs at least one full breath in the clip. Lengthen the clip or shorten the period.');
    if (cycles > 38) bad('Use at most 38 breaths per clip.');
    const keys: Track['keys'] = [{ time: 0, value: [1, 1] }];
    for (let i = 0; i < cycles; i++) keys.push({ time: round((i + 0.5) * period), value: [round(1 + amount * 0.4), round(1 + amount)], ease: 'smooth' }, { time: round((i + 1) * period), value: [1, 1], ease: 'smooth' });
    if (keys.at(-1)!.time < duration) keys.push({ time: duration, value: [1, 1] });
    out.push({ target: text(b.target, 'Breathing target'), property: 'scale', pivot, keys });
  }
  if (spec.blink !== undefined) {
    const b = record(spec.blink, 'Blinking');
    const interval = num(b.interval ?? 3.5, 1, 10, 'blink interval');
    const seconds = num(b.seconds ?? 0.16, 0.06, 0.5, 'blink length');
    const seed = num(b.seed ?? 1, 0, 2 ** 31, 'blink seed');
    const pivot = pair(b.pivot, 'blink pivot');
    const keys: Track['keys'] = [{ time: 0, value: [1, 1] }];
    for (const t of blinkTimes(duration, interval, seconds, Math.floor(seed))) {
      keys.push({ time: t, value: [1, 1], ease: 'smooth' }, { time: round(t + seconds / 2), value: [1, 0.08], ease: 'smooth' }, { time: round(t + seconds), value: [1, 1], ease: 'smooth' });
    }
    if (keys.length === 1) bad('The clip is too short for a blink at this interval. Lengthen the clip or shorten the interval.');
    if (keys.at(-1)!.time < duration) keys.push({ time: duration, value: [1, 1] });
    out.push({ target: text(b.target, 'Blink target'), property: 'scale', pivot, keys });
  }
  if (spec.eyes !== undefined) {
    const e = record(spec.eyes, 'Eye tracking');
    const max = num(e.max ?? 6, 0.5, 40, 'eye travel');
    if (!Array.isArray(e.look) || e.look.length < 1 || e.look.length > 30) bad('Give 1–30 look points for the eyes.');
    const keys: Track['keys'] = [];
    let last = -1;
    for (const p of e.look as unknown[]) {
      const r = record(p, 'A look point');
      const time = num(r.time, 0, duration, 'look time');
      if (time <= last) bad('Look points must be in increasing time order.');
      last = time;
      // clamped, so the pupils always stay inside the eye
      const clamp = (x: number) => round(Math.max(-max, Math.min(max, x)));
      keys.push({ time: round(time), value: [clamp(num(r.x, -10000, 10000, 'look x')), clamp(num(r.y, -10000, 10000, 'look y'))], ease: 'smooth' });
    }
    if (keys[0].time > 0) keys.unshift({ time: 0, value: [0, 0] });
    if (keys.at(-1)!.time < duration) keys.push({ time: duration, value: keys.at(-1)!.value });
    out.push({ target: text(e.target, 'Eye target'), property: 'translate', keys });
  }
  if (spec.idle !== undefined) out.push(...compileIdle(spec.idle, duration));
  out.push(...compileBends(spec.bends, duration, warn));
  out.push(...compileGestures(spec.gestures, duration));
  out.push(...compileExpressions(spec.expressions, duration));
  return out;
}

/**
 * Layered deformation: a single bend angle is shared out along a chain of nested segments, so the whole chain curves smoothly instead
 * of folding at one joint. `curve` 1 spreads it evenly; higher values put more of the bend toward the tip. Each segment turns about
 * its own pivot, and because the segments are nested the turns add up down the chain.
 */
function compileBends(value: unknown, duration: number, warn?: EasingWarning): Track[] {
  if (value === undefined) return [];
  const list: unknown[] = Array.isArray(value) && value.length >= 1 && value.length <= 6 ? value : bad('Use 1–6 bends.');
  return list.flatMap((raw, index) => {
    const b = record(raw, 'A bend');
    const targets: unknown[] = Array.isArray(b.targets) && b.targets.length >= 2 && b.targets.length <= 12 ? b.targets : bad('A bend needs 2–12 nested segments, from the root to the tip.');
    const pivots: unknown[] = Array.isArray(b.pivots) && b.pivots.length === targets.length ? b.pivots : bad('Give one pivot per segment.');
    const bendKeys: unknown[] = Array.isArray(b.keys) && b.keys.length >= 1 && b.keys.length <= 40 ? b.keys : bad('Give 1–40 bend keys.');
    const curve = num(b.curve ?? 1, 0.5, 4, 'bend curve');
    const n = targets.length;
    const raw0 = Array.from({ length: n }, (_, i) => ((i + 1) / n) ** curve - (i / n) ** curve); // each segment's share; they add up to 1
    let last = -1;
    const keys = bendKeys.map((k, keyIndex) => { const kk = record(k, 'A bend key'); const time = num(kk.time, 0, duration, 'bend time'); if (time <= last) bad('Bend keys must be in increasing time order.'); last = time; return { time: round(time), degrees: num(kk.degrees, -360, 360, 'bend angle'), ease: normalizeEasing(kk.ease, `character bend ${index+1}, key ${keyIndex+1}`, warn, 'smooth') ?? 'smooth' }; });
    return targets.map((t, i): Track => ({
      target: text(t, 'A bend segment'), property: 'rotate', pivot: pair(pivots[i], 'bend pivot'),
      keys: keys.map((k, j) => ({ time: k.time, value: round(k.degrees * raw0[i]), ...(j ? { ease: k.ease } : {}) })),
    }));
  });
}

const smooth = (x: number) => { const t = Math.max(0, Math.min(1, x)); return t * t * (3 - 2 * t); };
type Gesture = { start: number; end: number; ramp: [number, number]; value: number | Point; wave?: { count: number; amount: number } };

/** Where a gesture is at time t, and how strongly it is applied (0 outside it, easing in and out). */
function gestureAt(g: Gesture, t: number): { weight: number; shape: number[] } {
  if (t <= g.start || t >= g.end) return { weight: 0, shape: Array.isArray(g.value) ? [0, 0] : [0] };
  const weight = smooth((t - g.start) / g.ramp[0]) * smooth((g.end - t) / g.ramp[1]);
  const progress = (t - g.start) / (g.end - g.start);
  const wobble = g.wave ? g.wave.amount * Math.sin(2 * Math.PI * g.wave.count * progress) : 0;
  const v = Array.isArray(g.value) ? g.value : [g.value];
  return { weight, shape: v.map((x, i) => (x + (i === 0 ? wobble : 0)) * weight) };
}

/**
 * Gestures are timed pose changes (raise an arm, nod, wave). Each eases in and out; where two gestures on the same part
 * overlap they blend by weight instead of jumping, so one action flows into the next. Sampled into ordinary keys.
 */
function compileGestures(value: unknown, duration: number): Track[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length < 1 || value.length > 24) bad('Use 1–24 gestures.');
  const groups = new Map<string, { target: string; property: 'rotate' | 'translate'; pivot?: Point; gestures: Gesture[] }>();
  for (const raw of value as unknown[]) {
    const g = record(raw, 'A gesture');
    const target = text(g.target, 'Gesture target');
    const property = g.property === undefined ? 'rotate' : g.property === 'rotate' || g.property === 'translate' ? g.property : bad('A gesture turns (rotate) or moves (translate) a part.');
    const start = num(g.start, 0, duration, 'gesture start');
    const end = num(g.end, 0, duration, 'gesture end');
    if (end <= start) bad('A gesture must end after it starts.');
    const inn = num(g.in ?? 0.25, 0.05, 2, 'gesture ease-in');
    const out = num(g.out ?? 0.25, 0.05, 2, 'gesture ease-out');
    if (inn + out > end - start + 1e-9) bad('A gesture needs room for its ease-in and ease-out. Lengthen it or shorten the eases.');
    const amount = property === 'rotate' ? num(g.value, -180, 180, 'gesture angle') : pair(g.value, 'gesture move');
    const gesture: Gesture = { start, end, ramp: [inn, out], value: amount };
    if (g.wave !== undefined) {
      if (property !== 'rotate') bad('Only a turning gesture can wave.');
      const w = record(g.wave, 'A wave');
      gesture.wave = { count: Math.floor(num(w.count, 1, 8, 'wave count')), amount: num(w.amount, 0, 90, 'wave size') };
    }
    const pivot = property === 'rotate' ? pair(g.pivot, 'gesture pivot') : undefined;
    const key = `${target}|${property}`;
    const entry = groups.get(key) ?? { target, property, pivot, gestures: [] };
    if (property === 'rotate' && entry.pivot && (entry.pivot[0] !== pivot![0] || entry.pivot[1] !== pivot![1])) bad(`Gestures on ${target} must share one pivot.`);
    entry.gestures.push(gesture);
    groups.set(key, entry);
  }
  return [...groups.values()].map(({ target, property, pivot, gestures }): Track => {
    if (gestures.length > 12) bad(`Use at most 12 gestures on ${target}.`);
    const times = new Set<number>([0, duration]);
    for (const g of gestures) {
      for (const t of [g.start, g.end, g.start + g.ramp[0], g.end - g.ramp[1]]) times.add(round(t));
      for (const f of [0.25, 0.5, 0.75]) { times.add(round(g.start + g.ramp[0] * f)); times.add(round(g.end - g.ramp[1] * f)); }
      if (g.wave) for (let i = 1; i < g.wave.count * 8; i++) times.add(round(g.start + ((g.end - g.start) * i) / (g.wave.count * 8)));
    }
    for (let i = 0; i < gestures.length; i++) for (let j = i + 1; j < gestures.length; j++) {
      const lo = Math.max(gestures[i].start, gestures[j].start), hi = Math.min(gestures[i].end, gestures[j].end);
      if (hi > lo) for (let k = 1; k < 8; k++) times.add(round(lo + ((hi - lo) * k) / 8));
    }
    const sorted = [...times].filter((t) => t >= 0 && t <= duration).sort((a, b) => a - b);
    if (sorted.length > 78) bad(`The gestures on ${target} need too many keys. Use fewer waves or shorter gestures.`);
    const keys = sorted.map((t) => {
      const parts = gestures.map((g) => gestureAt(g, t));
      const total = parts.reduce((n, p) => n + p.weight, 0);
      const norm = total > 1 ? total : 1; // overlapping gestures blend by weight; a lone gesture is applied as is
      const dims = parts[0].shape.length;
      const v = Array.from({ length: dims }, (_, d) => round(parts.reduce((n, p) => n + p.shape[d], 0) / norm));
      return { time: t, value: (dims === 1 ? v[0] : [v[0], v[1]]) as number | Point, ease: 'linear' };
    });
    return { target, property, ...(pivot ? { pivot } : {}), keys };
  });
}

/** Facial expressions: exactly one face group is shown at a time; a cue switches which. Switches are instant and exact. */
function compileExpressions(value: unknown, duration: number): Track[] {
  if (value === undefined) return [];
  const spec = record(value, 'Expressions');
  const groups = record(spec.groups, 'Expression groups');
  const names = Object.keys(groups);
  if (names.length < 2 || names.length > 12) bad('Use 2–12 expressions.');
  if (!Array.isArray(spec.cues) || spec.cues.length < 1 || spec.cues.length > 40) bad('Give 1–40 expression cues.');
  const cues: { time: number; expression: string }[] = [];
  let last = -1;
  for (const raw of spec.cues as unknown[]) {
    const c = record(raw, 'An expression cue');
    const time = num(c.time, 0, duration, 'cue time');
    if (time <= last) bad('Expression cues must be in increasing time order.');
    last = time;
    if (typeof c.expression !== 'string' || !names.includes(c.expression)) bad('A cue names an expression that has no group.');
    cues.push({ time: round(time), expression: c.expression as string });
  }
  if (cues[0].time > 0) cues.unshift({ time: 0, expression: names.includes('neutral') ? 'neutral' : cues[0].expression });
  const fade = num(spec.fade ?? 0, 0, 1, 'expression fade');
  if (fade > 0) {
    // cross-fade: at each cue the old face fades out while the new one fades in, so both are partly visible for `fade` seconds
    for (let i = 1; i < cues.length; i++) if (cues[i].time - cues[i - 1].time < fade) bad('Expression cues must be at least one fade apart.');
    return names.map((name): Track => {
      const keys: Track['keys'] = [{ time: 0, value: cues[0].expression === name ? 1 : 0 }];
      for (let i = 1; i < cues.length; i++) {
        const was = cues[i - 1].expression === name ? 1 : 0, now = cues[i].expression === name ? 1 : 0;
        if (was === now) continue;
        if (cues[i].time > keys.at(-1)!.time) keys.push({ time: cues[i].time, value: was, ease: 'linear' });
        keys.push({ time: round(Math.min(duration, cues[i].time + fade)), value: now, ease: 'smooth' });
      }
      if (keys.at(-1)!.time < duration) keys.push({ time: duration, value: keys.at(-1)!.value as number, ease: 'linear' });
      return { target: text(groups[name], `The ${name} group`), property: 'opacity', keys };
    });
  }
  return names.map((name): Track => ({
    target: text(groups[name], `The ${name} group`), property: 'visibility',
    keys: [
      ...cues.map((c) => ({ time: c.time, value: c.expression === name ? 'visible' : 'hidden', ease: 'step' })),
      ...(cues.at(-1)!.time < duration ? [{ time: duration, value: cues.at(-1)!.expression === name ? 'visible' : 'hidden', ease: 'step' }] : []),
    ],
  }));
}

/**
 * Idle standing: the body shifts its weight from one foot to the other and leans very slightly, and the head tilts a little
 * the other way to stay level. Slow, small, and an exact number of cycles per clip, so it loops. `seed` only sets where in
 * the cycle it starts, so two characters standing together do not sway in step.
 */
function compileIdle(value: unknown, duration: number): Track[] {
  const i = record(value, 'Idle');
  const target = text(i.target, 'Idle target');
  const pivot = pair(i.pivot, 'idle pivot');
  const degrees = num(i.degrees ?? 1.2, 0.1, 6, 'idle lean');
  const shift = num(i.shift ?? 2, 0, 30, 'idle weight shift');
  const wanted = num(i.period ?? 4.5, 1.5, 20, 'idle period');
  const phase = seeded(Math.floor(num(i.seed ?? 1, 0, 2 ** 31, 'idle seed')))();
  const out: Track[] = [{ target, property: 'rotate', pivot, keys: sine(duration, wanted, phase, (s) => round(degrees * s)) as Track['keys'] }];
  if (shift > 0) out.push({ target, property: 'translate', keys: sine(duration, wanted, phase, (s) => [round(shift * s), 0] as Point) as Track['keys'] });
  if (i.head !== undefined) {
    const h = record(i.head, 'The head');
    const hd = num(h.degrees ?? degrees * 1.5, 0.1, 10, 'head tilt');
    out.push({ target: text(h.target, 'Head target'), property: 'rotate', pivot: pair(h.pivot, 'head pivot'), keys: sine(duration, wanted, phase + 0.1, (s) => round(-hd * s)) as Track['keys'] });
  }
  return out;
}
