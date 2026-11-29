// Living environments (V3-ENV-01): wind, tree and grass sway, water, clouds, fog, fire, and falling weather, compiled into
// the ordinary motion tracks the renderer already plays. Every effect is deterministic (a seeded generator, no clock) and
// loops seamlessly: periods are fitted so a whole number of cycles fills the clip, and the first and last keys are equal,
// so repeating the clip shows no jump. Effects are independent: each has its own seed, phase and wind weight. CPU-light by
// construction (a handful of keys per effect, no per-frame work).
import { EngineError } from '../engine.ts';
import { seeded } from './character-presets.ts';

const bad = (message: string): never => { throw new EngineError('VALIDATION', message); };
type Point = [number, number];
const record = (v: unknown, what: string): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : bad(`${what} must be an object.`));
const num = (v: unknown, lo: number, hi: number, what: string): number => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : bad(`Invalid ${what}: use a number from ${lo} to ${hi}.`));
const pair = (v: unknown, what: string): Point => (Array.isArray(v) && v.length === 2 ? [num(v[0], -10000, 10000, what), num(v[1], -10000, 10000, what)] : bad(`${what} must be [x,y].`));
const name = (v: unknown, what: string): string => (typeof v === 'string' && v.length > 0 && v.length <= 80 ? v : bad(`${what} must name an SVG group.`));
const round = (x: number) => Number(x.toFixed(4));

type Track = { target: string; property: 'translate' | 'rotate' | 'scale' | 'opacity'; pivot?: Point; keys: { time: number; value: number | Point; ease?: string }[] };
export const ENVIRONMENT_KINDS = ['sway', 'water', 'clouds', 'fog', 'fire', 'fall', 'rise'] as const;
const SAMPLES = 8; // keys per cycle for a smooth sine
const MAX_KEYS = 78;

/** A period close to `wanted` that divides the clip evenly, so the loop is seamless and the track stays within the key limit. */
export function loopPeriod(duration: number, wanted: number, perCycle = SAMPLES): { period: number; cycles: number } {
  const most = Math.max(1, Math.floor((MAX_KEYS - 1) / perCycle));
  const cycles = Math.max(1, Math.min(most, Math.round(duration / wanted)));
  return { period: duration / cycles, cycles };
}

/** A looping sine of `amplitude` about `rest`, started at `phase` (0..1 of a cycle). Equal first and last values. */
function sine(duration: number, wanted: number, phase: number, at: (s: number) => number | Point): Track['keys'] {
  const { period, cycles } = loopPeriod(duration, wanted);
  const keys: Track['keys'] = [];
  for (let i = 0; i <= cycles * SAMPLES; i++) keys.push({ time: round(Math.min(duration, (i * period) / SAMPLES)), value: at(Math.sin(2 * Math.PI * (i / SAMPLES + phase))), ease: 'smooth' });
  keys[keys.length - 1].time = duration;
  return keys;
}
const scalar = (a: number) => (s: number) => round(a * s);
const vec = (ax: number, ay: number) => (s: number): Point => [round(ax * s), round(ay * s)];

/**
 * spec = {
 *   wind?: { strength?: 0..1, direction?: 1|-1 },                  // shared by effects that say `wind`
 *   effects: [
 *     { kind: 'sway',   target, pivot, degrees?, period?, wind?, seed? }          // trees, grass, banners: rotate about the base
 *     { kind: 'water',  target, flow?, ripple?, pivot?, period?, seed? }           // drift one way and back; a swell about `pivot` when given
 *     { kind: 'clouds', target, travel?, period?, seed? }                          // a slow drift across the sky and back
 *     { kind: 'fog',    target, travel?, opacity?: [lo, hi], period?, seed? }       // drifts and thickens
 *     { kind: 'fire',   target, pivot, flicker?, seed? }                           // irregular height flicker from a seeded generator
 *     { kind: 'fall' | 'rise', target, tile, period?, opacity? }                   // rain, snow, smoke: a repeating pattern slides by exactly one tile
 *   ]
 * }
 */
export function compileEnvironment(value: unknown, duration: number): Track[] {
  if (value === undefined) return [];
  const spec = record(value, 'The environment motion');
  const wind = spec.wind === undefined ? { strength: 0.5, direction: 1 } : (() => { const w = record(spec.wind, 'Wind'); return { strength: num(w.strength ?? 0.5, 0, 1, 'wind strength'), direction: w.direction === -1 ? -1 : 1 }; })();
  if (!Array.isArray(spec.effects) || spec.effects.length < 1 || spec.effects.length > 24) bad('Give 1–24 environment effects.');
  const out: Track[] = [];
  const used = new Set<string>();
  for (const raw of spec.effects as unknown[]) {
    const e = record(raw, 'An environment effect');
    const kind = e.kind;
    if (typeof kind !== 'string' || !(ENVIRONMENT_KINDS as readonly string[]).includes(kind)) bad(`An effect is one of: ${ENVIRONMENT_KINDS.join(', ')}.`);
    const target = name(e.target, 'The effect target');
    const key = `${kind}|${target}`;
    if (used.has(key)) bad(`${target} already has a ${kind} effect.`);
    used.add(key);
    const rand = seeded(Math.floor(num(e.seed ?? 1, 0, 2 ** 31, 'effect seed')));
    const phase = rand(); // independent per effect, repeatable per seed
    const wanted = (fallback: number) => num(e.period ?? fallback, 0.5, 60, 'effect period');
    switch (kind) {
      case 'sway': {
        const degrees = num(e.degrees ?? 4, 0.2, 30, 'sway angle');
        const weight = num(e.wind ?? 1, 0, 1, 'wind weight');
        // wind strengthens the sway and leans it the way the wind blows; a calm day still moves a little
        const amp = degrees * (0.25 + 0.75 * wind.strength * weight);
        const lean = wind.direction * degrees * 0.35 * wind.strength * weight;
        out.push({ target, property: 'rotate', pivot: pair(e.pivot, 'sway pivot'), keys: sine(duration, wanted(3.2), phase, (s) => round(lean + amp * s)) });
        break;
      }
      case 'water': {
        const flow = num(e.flow ?? 6, 0, 80, 'water flow');
        const ripple = num(e.ripple ?? 0.02, 0, 0.1, 'water ripple');
        if (flow > 0) out.push({ target, property: 'translate', keys: sine(duration, wanted(5), phase, vec(flow, 0)) });
        // the swell scales the surface about a point the artwork chooses (its waterline), so nothing shifts
        if (ripple > 0 && e.pivot !== undefined) out.push({ target, property: 'scale', pivot: pair(e.pivot, 'water pivot'), keys: sine(duration, wanted(5) * 0.6, phase, (s) => [1, round(1 + ripple * s)] as Point) });
        break;
      }
      case 'clouds': {
        const travel = num(e.travel ?? 40, 1, 400, 'cloud travel');
        out.push({ target, property: 'translate', keys: sine(duration, wanted(Math.max(8, duration)), phase, vec(travel, 0)) });
        break;
      }
      case 'fog': {
        const travel = num(e.travel ?? 25, 0, 300, 'fog travel');
        const range = Array.isArray(e.opacity) && e.opacity.length === 2 ? [num(e.opacity[0], 0, 1, 'fog opacity'), num(e.opacity[1], 0, 1, 'fog opacity')] : [0.5, 0.85];
        if (range[0] > range[1]) bad('Fog opacity needs the lower value first.');
        if (travel > 0) out.push({ target, property: 'translate', keys: sine(duration, wanted(Math.max(8, duration)), phase, vec(travel, 0)) });
        const mid = (range[0] + range[1]) / 2, half = (range[1] - range[0]) / 2;
        out.push({ target, property: 'opacity', keys: sine(duration, wanted(6), phase + 0.25, (s) => round(mid + half * s)) });
        break;
      }
      case 'fire': {
        const flicker = num(e.flicker ?? 0.12, 0.02, 0.4, 'flame flicker');
        // irregular but repeatable: a seeded height for each beat, returning to rest so the loop is seamless
        const beats = Math.max(4, Math.min(MAX_KEYS - 2, Math.round(duration * 8)));
        const keys: Track['keys'] = [{ time: 0, value: [1, 1], ease: 'smooth' }];
        for (let i = 1; i < beats; i++) keys.push({ time: round((i * duration) / beats), value: [round(1 - flicker * 0.3 * rand()), round(1 + flicker * (rand() * 2 - 0.6))], ease: 'smooth' });
        keys.push({ time: duration, value: [1, 1], ease: 'smooth' });
        out.push({ target, property: 'scale', pivot: pair(e.pivot, 'flame pivot'), keys });
        break;
      }
      case 'fall':
      case 'rise': {
        // a repeating pattern (rain streaks, snow, smoke puffs) moves by exactly one tile per cycle, so each cycle ends where it began
        const tile = num(e.tile, 2, 4000, 'pattern tile height');
        const { period, cycles } = loopPeriod(duration, wanted(kind === 'fall' ? 1.4 : 4), 2);
        const sign = kind === 'fall' ? 1 : -1;
        const keys: Track['keys'] = [];
        for (let c = 0; c < cycles; c++) {
          keys.push({ time: round(c * period), value: [0, 0], ease: 'linear' }, { time: round(Math.min(duration, (c + 1) * period) - (c + 1 < cycles ? 0.001 : 0)), value: [0, sign * tile], ease: 'linear' });
        }
        keys[keys.length - 1] = { time: duration, value: [0, sign * tile], ease: 'linear' };
        out.push({ target, property: 'translate', keys });
        if (e.opacity !== undefined && kind === 'rise') {
          const peak = num(e.opacity, 0.1, 1, 'smoke opacity');
          const ok: Track['keys'] = [];
          for (let c = 0; c < cycles; c++) ok.push({ time: round(c * period), value: peak, ease: 'smooth' }, { time: round(Math.min(duration, (c + 1) * period) - (c + 1 < cycles ? 0.001 : 0)), value: 0, ease: 'smooth' });
          ok[ok.length - 1] = { time: duration, value: 0, ease: 'smooth' };
          out.push({ target, property: 'opacity', keys: ok });
        }
        break;
      }
    }
  }
  return out.map((t) => (t.pivot === undefined ? { target: t.target, property: t.property, keys: t.keys } : t));
}
