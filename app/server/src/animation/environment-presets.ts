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

type Track = { target: string; property: 'translate' | 'rotate' | 'scale' | 'opacity' | 'visibility'; pivot?: Point; keys: { time: number; value: number | Point | string; ease?: string }[] };
export const ENVIRONMENT_KINDS = ['sway', 'water', 'clouds', 'fog', 'fire', 'fall', 'rise', 'creature', 'creatures', 'glow', 'daylight', 'chain', 'particles'] as const;
const SAMPLES = 8; // keys per cycle for a smooth sine
const MAX_KEYS = 78;

/** A period close to `wanted` that divides the clip evenly, so the loop is seamless and the track stays within the key limit. */
export function loopPeriod(duration: number, wanted: number, perCycle = SAMPLES): { period: number; cycles: number } {
  const most = Math.max(1, Math.floor((MAX_KEYS - 1) / perCycle));
  const cycles = Math.max(1, Math.min(most, Math.round(duration / wanted)));
  return { period: duration / cycles, cycles };
}

/** A looping sine of `amplitude` about `rest`, started at `phase` (0..1 of a cycle). Equal first and last values. */
export function sine(duration: number, wanted: number, phase: number, at: (s: number) => number | Point): Track['keys'] {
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
 *     { kind: 'creature', target, path, gait?, bob?, mirror?, period?, seed? }       // a background animal walks, flies or hops along `path` and back; `mirror` is a flipped copy of the art, shown on the way back
 *     { kind: 'creatures', targets: [..], path, gait?, bob?, seed? }                // a small crowd: each member gets its own speed, phase, reach and bob from the seed
 *     { kind: 'glow', target, flicker?, seed? }                                     // lamp or window light: opacity flicker
 *     { kind: 'daylight', target, opacity?: [lo, hi] }                              // a shade overlay that darkens and lightens once per clip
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
    const multi = kind === 'creatures' || kind === 'chain' || kind === 'particles';
    const target = multi ? '' : name(e.target, 'The effect target'); // a crowd, a chain or a swarm names its members instead
    if (!multi) {
      const key = `${kind}|${target}`;
      if (used.has(key)) bad(`${target} already has a ${kind} effect.`);
      used.add(key);
    }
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
      case 'creature': {
        out.push(...creatureTracks(duration, { ...e, target }, rand, wanted(8), 1));
        break;
      }
      case 'creatures': {
        // a crowd from one seed: each member varies in speed (through its number of laps), phase, reach and bob, but is repeatable
        if (!Array.isArray(e.targets) || e.targets.length < 1 || e.targets.length > 12) bad('Give 1–12 creature groups.');
        (e.targets as unknown[]).forEach((t, i) => {
          const member = name(t, 'A creature');
          const k = `creature|${member}`;
          if (used.has(k)) bad(`${member} already has a creature effect.`);
          used.add(k);
          const mr = seeded(Math.floor(num(e.seed ?? 1, 0, 2 ** 31, 'effect seed')) * 7919 + i * 104729);
          out.push(...creatureTracks(duration, { ...e, target: member }, mr, wanted(8) * (0.7 + 0.6 * mr()), 0.7 + 0.6 * mr()));
        });
        break;
      }
      case 'chain': {
        // a wave travelling down a chain of segments (a tentacle, tail, rope, long hair): each segment turns about its own joint, a
        // little later than the one before it and a little further, which reads as bending along its length. Segment art is nested or not.
        const segs: unknown[] = Array.isArray(e.targets) && e.targets.length >= 2 && e.targets.length <= 12 ? e.targets : bad('Give 2–12 segment groups, from the root to the tip.');
        const joints: unknown[] = Array.isArray(e.pivots) && e.pivots.length === segs.length ? e.pivots : bad('Give one pivot per segment.');
        const degrees = num(e.degrees ?? 8, 0.5, 40, 'chain bend');
        const lag = num(e.lag ?? 0.12, 0, 0.5, 'chain lag');
        const grow = num(e.grow ?? 0.25, 0, 1, 'chain growth');
        segs.forEach((t, i) => {
          const seg = name(t, 'A chain segment');
          const k = `sway|${seg}`;
          if (used.has(k)) bad(`${seg} already has a turning effect.`);
          used.add(k);
          out.push({ target: seg, property: 'rotate', pivot: pair(joints[i], 'chain pivot'), keys: sine(duration, wanted(2.4), phase - i * lag, (v) => round(degrees * (1 + grow * i) * v)) });
        });
        break;
      }
      case 'particles': {
        // fireflies, sparks, dust motes: each named group wanders on its own small loop and twinkles. Seeded, so repeatable; a whole
        // number of cycles per clip, so the clip loops. Needs one drawn group per particle.
        const swarm: unknown[] = Array.isArray(e.targets) && e.targets.length >= 1 && e.targets.length <= 24 ? e.targets : bad('Give 1–24 particle groups.');
        const op = Array.isArray(e.opacity) ? e.opacity : [];
        const reach = num(e.reach ?? 24, 1, 400, 'particle reach');
        const lo = num(op[0] ?? 0.25, 0, 1, 'particle opacity'), hi = num(op[1] ?? 1, 0, 1, 'particle opacity');
        if (lo > hi) bad('Particle opacity needs the lower value first.');
        swarm.forEach((t, i) => {
          const p = name(t, 'A particle');
          for (const prop of ['translate', 'opacity']) { const k = `${prop}|${p}`; if (used.has(k)) bad(`${p} already has a ${prop} effect.`); used.add(k); }
          const pr = seeded(Math.floor(num(e.seed ?? 1, 0, 2 ** 31, 'effect seed')) * 6151 + i * 7727);
          const ph1 = pr(), ph2 = pr(), ax = reach * (0.5 + 0.5 * pr()), ay = reach * (0.5 + 0.5 * pr());
          const per = wanted(6) * (0.7 + 0.6 * pr());
          const { period, cycles } = loopPeriod(duration, per);
          const keys: Track['keys'] = [];
          for (let j = 0; j <= cycles * SAMPLES; j++) {
            const a = 2 * Math.PI * (j / SAMPLES);
            keys.push({ time: round(Math.min(duration, (j * period) / SAMPLES)), value: [round(ax * Math.sin(a + 2 * Math.PI * ph1)), round(ay * Math.sin(2 * a + 2 * Math.PI * ph2))] as Point, ease: 'smooth' });
          }
          keys[keys.length - 1].time = duration;
          out.push({ target: p, property: 'translate', keys });
          out.push({ target: p, property: 'opacity', keys: sine(duration, per * 0.5, pr(), (v) => round(lo + ((hi - lo) * (v + 1)) / 2)) });
        });
        break;
      }
      case 'glow': {
        const flicker = num(e.flicker ?? 0.25, 0.02, 0.8, 'glow flicker');
        const beats = Math.max(4, Math.min(MAX_KEYS - 2, Math.round(duration * 10)));
        const keys: Track['keys'] = [{ time: 0, value: 1, ease: 'smooth' }];
        for (let i = 1; i < beats; i++) keys.push({ time: round((i * duration) / beats), value: round(1 - flicker * rand()), ease: 'smooth' });
        keys.push({ time: duration, value: 1, ease: 'smooth' });
        out.push({ target, property: 'opacity', keys });
        break;
      }
      case 'daylight': {
        const range = Array.isArray(e.opacity) && e.opacity.length === 2 ? [num(e.opacity[0], 0, 1, 'shade opacity'), num(e.opacity[1], 0, 1, 'shade opacity')] : [0, 0.55];
        if (range[0] > range[1]) bad('Shade opacity needs the lower value first.');
        const mid = (range[0] + range[1]) / 2, half = (range[1] - range[0]) / 2;
        const keys: Track['keys'] = [];
        for (let i = 0; i <= 12; i++) keys.push({ time: round((i * duration) / 12), value: round(mid - half * Math.cos((2 * Math.PI * i) / 12)), ease: 'smooth' }); // one full day per clip, starting and ending at the same light
        out.push({ target, property: 'opacity', keys });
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

const PER_CYCLE = 24;
/**
 * A creature walks (or flies, or hops) along `path` and back again, so the clip loops. Speed eases at each turnaround, the
 * bob follows the gait, and with `flip` it faces the way it is going. `reach` and `bobScale` let a crowd vary its members.
 */
function creatureTracks(duration: number, e: Record<string, unknown>, rand: () => number, wantedPeriod: number, bobScale: number): Track[] {
  const target = e.target as string;
  if (!Array.isArray(e.path) || e.path.length < 2 || e.path.length > 8) bad('Give a path of 2–8 points for the creature.');
  const reach = bobScale === 1 ? 1 : 0.8 + 0.4 * rand();
  const path = (e.path as unknown[]).map((p) => pair(p, 'path point')).map((p): Point => [p[0] * reach, p[1] * reach]);
  const gait = e.gait === undefined ? 'walk' : e.gait === 'walk' || e.gait === 'fly' || e.gait === 'hop' ? e.gait : bad('A gait is walk, fly or hop.');
  const bob = num(e.bob ?? (gait === 'fly' ? 6 : 3), 0, 60, 'creature bob') * bobScale;
  const legs: number[] = [0];
  for (let i = 1; i < path.length; i++) legs.push(legs[i - 1] + Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]));
  const total = legs[legs.length - 1] || 1;
  const along = (f: number): Point => { // f in 0..1 of the path length
    const d = f * total;
    let i = 1;
    while (i < legs.length - 1 && legs[i] < d) i++;
    const span = legs[i] - legs[i - 1] || 1, w = (d - legs[i - 1]) / span;
    return [path[i - 1][0] + (path[i][0] - path[i - 1][0]) * w, path[i - 1][1] + (path[i][1] - path[i - 1][1]) * w];
  };
  const { period, cycles } = loopPeriod(duration, wantedPeriod, PER_CYCLE);
  const phase = rand();
  const steps = Math.max(2, Math.min(24, Math.round(total / 12))); // one bob per step, about every 12 px travelled
  const keys: Track['keys'] = [];
  const flips: Track['keys'] = [];
  for (let c = 0; c < cycles; c++) {
    for (let i = 0; i < PER_CYCLE; i++) {
      const u = (((i / PER_CYCLE) + phase) % 1 + 1) % 1; // where this creature is in its out-and-back cycle
      const out = u < 0.5, f = out ? u * 2 : (1 - u) * 2;
      const eased = f * f * (3 - 2 * f); // slows at the turnarounds
      const [x, y] = along(eased);
      const lift = gait === 'fly' ? Math.sin(2 * Math.PI * u * 2) * bob : -Math.abs(Math.sin(Math.PI * u * steps * 2)) * bob * (gait === 'hop' ? 2 : 1);
      keys.push({ time: round(Math.min(duration, (c * PER_CYCLE + i) * (period / PER_CYCLE))), value: [round(x), round(y + lift)], ease: 'linear' });
      if (e.mirror !== undefined && keys.length > 1) {
        const prevOut = (((((i - 1 + PER_CYCLE) % PER_CYCLE) / PER_CYCLE) + phase) % 1) < 0.5;
        if (i === 0 || prevOut !== out) flips.push({ time: keys.at(-1)!.time, value: out ? 1 : 0, ease: 'step' });
      }
    }
  }
  const first = keys[0].value;
  keys.push({ time: duration, value: first, ease: 'linear' }); // the loop returns to where it began
  const tracks: Track[] = [{ target, property: 'translate', keys }];
  if (e.mirror !== undefined) {
    // negative scales are not allowed, so facing is done with a mirrored copy of the artwork: one shows going out, the other coming back
    const mirror = name(e.mirror, 'The mirrored creature');
    const goingOut = [{ time: 0, value: phase < 0.5 ? 1 : 0, ease: 'step' }, ...flips].filter((k, i, a) => i === 0 || k.time > a[i - 1].time);
    if (goingOut.at(-1)!.time < duration) goingOut.push({ time: duration, value: goingOut.at(-1)!.value, ease: 'step' });
    const vis = (show: (v: number) => boolean) => goingOut.map((k) => ({ time: k.time, value: (show(k.value as number) ? 'visible' : 'hidden') as unknown as number, ease: 'step' }));
    tracks.push({ target: mirror, property: 'translate', keys: keys.map((k) => ({ ...k })) });
    tracks.push({ target, property: 'visibility' as Track['property'], keys: vis((v) => v === 1) }, { target: mirror, property: 'visibility' as Track['property'], keys: vis((v) => v === 0) });
  }
  // limbs: parts of the creature (legs, wings, a tail) that swing in time with its steps, each about its own joint; they loop with the path
  if (e.limbs !== undefined) {
    if (!Array.isArray(e.limbs) || e.limbs.length < 1 || e.limbs.length > 8) bad('Give 1–8 limbs.');
    (e.limbs as unknown[]).forEach((raw, k) => {
      const l = record(raw, 'A limb');
      const swing = num(l.degrees ?? 25, 1, 90, 'limb swing'), lag = num(l.phase ?? (k % 2 ? 0.5 : 0), 0, 1, 'limb phase');
      const limbKeys: Track['keys'] = [];
      for (let c = 0; c < cycles; c++) for (let i = 0; i < PER_CYCLE; i++) {
        const u = (((i / PER_CYCLE) + phase) % 1 + 1) % 1;
        limbKeys.push({ time: round(Math.min(duration, (c * PER_CYCLE + i) * (period / PER_CYCLE))), value: round(swing * Math.sin(2 * Math.PI * (u * steps * (gait === 'fly' ? 2 : 1) + lag))), ease: 'linear' });
      }
      limbKeys.push({ time: duration, value: limbKeys[0].value, ease: 'linear' });
      tracks.push({ target: name(l.target, 'A limb'), property: 'rotate', pivot: pair(l.pivot, 'limb pivot'), keys: limbKeys });
    });
  }
  return tracks;
}
