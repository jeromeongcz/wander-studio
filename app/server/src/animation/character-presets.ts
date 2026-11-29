// Deterministic character presets (V3-CHAR-02): breathing, blinking and eye tracking, compiled into the motion tracks
// the renderer already plays. Nothing here calls an AI, uses a clock or random source; the same spec always gives the
// same tracks (blink timing comes from a seeded generator). Pivots are explicit so the artwork decides where each part
// turns; the existing motion validation still checks targets, pivots, key counts and limits.
import { EngineError } from '../engine.ts';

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

type Track = { target: string; property: 'translate' | 'rotate' | 'scale'; pivot?: Point; keys: { time: number; value: number | Point; ease?: string }[] };

/**
 * spec = {
 *   breathing?: { target, pivot, amount?, period? }      // the chest/torso group rises and settles
 *   blink?:     { target, pivot, interval?, seconds?, seed? } // the eyes group closes briefly at seeded moments
 *   eyes?:      { target, max?, look: [{ time, x, y }] }  // the pupils glance toward points, clamped to `max` pixels
 * }
 */
export function compileCharacter(value: unknown, duration: number): Track[] {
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
  return out;
}
