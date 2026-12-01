// Per-subject Intro, Main Motion and Outro (ME-04). Effects are deterministic functions of the clock, laid over a
// subject's own keyframes, which are never changed. Absent means none, so older motion draws exactly as before.
// Intro ends and Outro begins at the resting state, and Main Motion cycles start and end there, so nothing jumps.
import { easeProgress } from './motion-eval.ts';
import { MOTION_EASINGS } from './motion-easing.ts';
import type { MotionEasing } from './motion-easing.ts';

export const INTRO_PRESETS = ['fade', 'slide', 'fly', 'scale-up', 'bounce', 'rotate', 'custom'] as const;
export const OUTRO_PRESETS = ['fade', 'slide', 'fly', 'shrink', 'zoom', 'rotate', 'bounce', 'custom'] as const;
export const MAIN_PRESETS = ['float', 'sway', 'pulse', 'bounce', 'rotate', 'shake', 'idle'] as const;
export const DIRECTIONS = ['left', 'right', 'up', 'down'] as const;
export const SLOTS = ['intro', 'main', 'outro'] as const;
export type Slot = (typeof SLOTS)[number];
export type Direction = (typeof DIRECTIONS)[number];

export interface Effect {
  preset: string;
  /** Seconds on the clip's clock. Main Motion may omit both to fill the time between Intro and Outro. */
  start?: number;
  duration?: number;
  /** Extra wait after `start`. */
  delay?: number;
  /** Intro: where it comes from. Outro: where it goes. */
  direction?: Direction;
  /** Scales how far, how much and how strongly. */
  intensity?: number;
  easing?: MotionEasing;
  /** Main Motion: whole cycles within its window. */
  repeat?: number;
  /** Main Motion: run the cycle the other way. */
  reverse?: boolean;
  /** Custom Intro/Outro: the state it starts from or ends in. */
  x?: number;
  y?: number;
  scale?: number;
  rotate?: number;
  opacity?: number;
}
export interface SubjectSegments {
  /** Where turning and resizing happen, in the layer's own coordinates. */
  pivot?: [number, number];
  intro?: Effect;
  main?: Effect;
  outro?: Effect;
}
export type Segments = Record<string, SubjectSegments>;

export interface Window { start: number; end: number }
export interface EffectState { x: number; y: number; rotate: number; scale: [number, number]; opacity: number }
const REST: EffectState = { x: 0, y: 0, rotate: 0, scale: [1, 1], opacity: 1 };
const MINIMUM = 0.05;
const round = (x: number) => Number(x.toFixed(4));

export const needsPivot = (slot: Slot, effect: Effect) =>
  ['scale-up', 'rotate', 'shrink', 'zoom', 'sway', 'pulse', 'idle'].includes(effect.preset) || (effect.preset === 'custom' && ((effect.scale ?? 1) !== 1 || !!effect.rotate))
  || (slot !== 'main' && effect.preset === 'custom' && effect.scale !== undefined);

/** When each segment of a subject runs. */
export function segmentWindows(subject: SubjectSegments, clip: number): { intro?: Window; main?: Window; outro?: Window } {
  const out: { intro?: Window; main?: Window; outro?: Window } = {};
  const { intro, main, outro } = subject;
  if (intro) { const start = (intro.start ?? 0) + (intro.delay ?? 0); out.intro = { start: round(start), end: round(start + (intro.duration ?? 1)) }; }
  if (outro) {
    const length = outro.duration ?? 1, start = (outro.start ?? clip - length - (outro.delay ?? 0)) + (outro.delay ?? 0);
    out.outro = { start: round(start), end: round(start + length) };
  }
  if (main) {
    const from = main.start === undefined ? out.intro?.end ?? 0 : main.start + (main.delay ?? 0);
    const until = main.duration === undefined ? out.outro?.start ?? clip : from + main.duration;
    out.main = { start: round(from), end: round(until) };
  }
  return out;
}

/** Why a subject's segments cannot be played on a clip of this length, or null. */
export function segmentProblem(subject: SubjectSegments, clip: number): string | null {
  const w = segmentWindows(subject, clip);
  for (const slot of SLOTS) {
    const at = w[slot];
    if (!at) continue;
    const name = slot === 'main' ? 'Main Motion' : slot === 'intro' ? 'Intro' : 'Outro';
    if (at.start < -1e-3 || at.end > clip + 1e-3) return `${name} must stay between 0 and ${round(clip)} seconds.`;
    if (at.end - at.start < MINIMUM - 1e-6) return `${name} needs at least ${MINIMUM} seconds. Shorten the Intro or Outro, or lengthen the clip.`;
  }
  if (w.intro && w.outro && w.intro.end > w.outro.start + 1e-3) return 'The Intro and Outro overlap. Shorten one of them or lengthen the clip.';
  if (w.main && w.intro && w.main.start < w.intro.end - 1e-3) return 'Main Motion cannot start before the Intro ends.';
  if (w.main && w.outro && w.main.end > w.outro.start + 1e-3) return 'Main Motion must end before the Outro starts.';
  return null;
}

const NUMBER_LIMITS: Record<string, [number, number]> = {
  start: [0, 60], duration: [MINIMUM, 60], delay: [0, 60], intensity: [0.1, 3], repeat: [1, 40],
  x: [-10000, 10000], y: [-10000, 10000], scale: [0.001, 5], rotate: [-720, 720], opacity: [0, 1],
};

/** The checked form of one effect, or the reason it is refused. */
export function checkEffect(slot: Slot, value: unknown): Effect | string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'Describe the effect.';
  const o = value as Record<string, unknown>;
  const presets: readonly string[] = slot === 'intro' ? INTRO_PRESETS : slot === 'outro' ? OUTRO_PRESETS : MAIN_PRESETS;
  if (typeof o.preset !== 'string' || !presets.includes(o.preset)) return `Choose one of: ${presets.join(', ')}.`;
  const out: Record<string, unknown> = { preset: o.preset };
  for (const [key, v] of Object.entries(o)) {
    if (key === 'preset' || v === undefined || v === null) continue;
    if (Object.hasOwn(NUMBER_LIMITS, key)) {
      const [min, max] = NUMBER_LIMITS[key];
      if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) return `${key} must be between ${min} and ${max}.`;
      out[key] = key === 'repeat' ? Math.round(v) : v;
    } else if (key === 'direction') {
      if (!(DIRECTIONS as readonly unknown[]).includes(v)) return 'A direction is left, right, up or down.';
      out[key] = v;
    } else if (key === 'easing') {
      // an unknown name falls back to the default curve rather than breaking playback
      if ((MOTION_EASINGS as readonly unknown[]).includes(v)) out[key] = v;
    } else if (key === 'reverse') {
      if (typeof v !== 'boolean') return 'Reverse is on or off.';
      if (v) out[key] = v;
    } else return `Unknown effect setting: ${key.slice(0, 20)}.`;
  }
  return out as unknown as Effect;
}

const axis = (d: Direction): [number, number] => (d === 'left' ? [-1, 0] : d === 'right' ? [1, 0] : d === 'up' ? [0, -1] : [0, 1]);
/** The classic bounce landing: 0 to 1 with shrinking rebounds. */
function landing(t: number): number {
  const n = 7.5625, d = 2.75;
  if (t < 1 / d) return n * t * t;
  if (t < 2 / d) return n * (t - 1.5 / d) ** 2 + 0.75;
  if (t < 2.5 / d) return n * (t - 2.25 / d) ** 2 + 0.9375;
  return n * (t - 2.625 / d) ** 2 + 0.984375;
}

/** How far from rest an Intro/Outro is at its far end. */
function farState(slot: Slot, e: Effect, size: [number, number]): EffectState {
  const k = e.intensity ?? 1;
  const [dx, dy] = axis(e.direction ?? (e.preset === 'bounce' ? 'up' : 'left'));
  const span = dx ? size[0] : size[1];
  const move = (share: number): EffectState => ({ ...REST, x: dx * span * share, y: dy * span * share });
  switch (e.preset) {
    case 'slide': return { ...move(0.25 * k), opacity: 0 };
    case 'fly': return { ...move(Math.max(1, k)), opacity: 1 };
    case 'bounce': return { ...move(0.35 * k), opacity: 0 };
    case 'scale-up': return { ...REST, scale: [Math.max(0.001, 1 - 0.8 * Math.min(1.2, k)), Math.max(0.001, 1 - 0.8 * Math.min(1.2, k))], opacity: 0 };
    case 'shrink': return { ...REST, scale: [Math.max(0.001, 1 - 0.8 * Math.min(1.2, k)), Math.max(0.001, 1 - 0.8 * Math.min(1.2, k))], opacity: 0 };
    case 'zoom': return { ...REST, scale: [Math.min(5, 1 + k), Math.min(5, 1 + k)], opacity: 0 };
    case 'rotate': return { ...REST, rotate: (slot === 'intro' ? -1 : 1) * 90 * k * (e.direction === 'left' ? -1 : 1), opacity: 0 };
    case 'custom': return { x: e.x ?? 0, y: e.y ?? 0, rotate: e.rotate ?? 0, scale: [e.scale ?? 1, e.scale ?? 1], opacity: e.opacity ?? 1 };
    default: return { ...REST, opacity: 0 }; // fade
  }
}

const mix = (far: EffectState, amount: number): EffectState => ({
  x: far.x * amount, y: far.y * amount, rotate: far.rotate * amount,
  scale: [1 + (far.scale[0] - 1) * amount, 1 + (far.scale[1] - 1) * amount], opacity: 1 + (far.opacity - 1) * amount,
});

function cycle(e: Effect, p: number, seconds: number, size: [number, number]): EffectState {
  const k = e.intensity ?? 1, cycles = e.repeat ?? Math.max(1, Math.round(seconds / (e.preset === 'shake' ? 0.25 : e.preset === 'rotate' ? 4 : 2)));
  const turn = 2 * Math.PI * cycles * p * (e.reverse ? -1 : 1);
  const wave = Math.sin(turn), swell = (1 - Math.cos(turn)) / 2;
  const [dx, dy] = axis(e.direction ?? (e.preset === 'shake' ? 'right' : 'up'));
  const span = dx ? size[0] : size[1];
  switch (e.preset) {
    case 'float': return { ...REST, x: dx * span * 0.02 * k * swell, y: dy * span * 0.02 * k * swell };
    case 'bounce': { const hop = Math.abs(Math.sin(turn / 2)); return { ...REST, x: dx * span * 0.05 * k * hop, y: dy * span * 0.05 * k * hop }; }
    case 'shake': return { ...REST, x: dx * span * 0.008 * k * wave, y: dy * span * 0.008 * k * wave };
    case 'sway': return { ...REST, rotate: 6 * k * wave };
    case 'rotate': return { ...REST, rotate: p >= 1 ? 0 : 360 * cycles * p * (e.reverse ? -1 : 1) };
    case 'pulse': return { ...REST, scale: [1 + 0.08 * k * swell, 1 + 0.08 * k * swell] };
    default: return { ...REST, scale: [1 - 0.006 * k * swell, 1 + 0.015 * k * swell] }; // idle breathing
  }
}

/** Everything a subject's segments contribute at one moment, or null when it is at rest. */
export function segmentState(subject: SubjectSegments | undefined, clip: number, time: number, size: [number, number]): EffectState | null {
  if (!subject) return null;
  const w = segmentWindows(subject, clip);
  const parts: EffectState[] = [];
  const { intro, main, outro } = subject;
  if (intro && w.intro && time < w.intro.end) {
    const p = Math.max(0, (time - w.intro.start) / (w.intro.end - w.intro.start));
    const eased = intro.preset === 'bounce' ? landing(p) : easeProgress(intro.easing ?? 'easeOut', p);
    parts.push(mix(farState('intro', intro, size), 1 - eased));
  }
  if (outro && w.outro && time > w.outro.start) {
    const p = Math.min(1, (time - w.outro.start) / (w.outro.end - w.outro.start));
    const eased = outro.preset === 'bounce' ? 1 - landing(1 - p) : easeProgress(outro.easing ?? 'easeIn', p);
    parts.push(mix(farState('outro', outro, size), eased));
  }
  if (main && w.main && time > w.main.start && time < w.main.end) {
    parts.push(cycle(main, (time - w.main.start) / (w.main.end - w.main.start), w.main.end - w.main.start, size));
  }
  if (!parts.length) return null;
  return parts.reduce((a, b) => ({ x: a.x + b.x, y: a.y + b.y, rotate: a.rotate + b.rotate, scale: [a.scale[0] * b.scale[0], a.scale[1] * b.scale[1]], opacity: a.opacity * b.opacity }), REST);
}

/** The most a subject's effects can turn it, either way. Used to keep rig joints within their limits. */
export function segmentTurn(subject: SubjectSegments | undefined): [number, number] {
  let low = 0, high = 0;
  for (const slot of SLOTS) {
    const e = subject?.[slot];
    if (!e) continue;
    const k = e.intensity ?? 1;
    const reach = slot === 'main' ? (e.preset === 'sway' ? 6 * k : 0) : e.preset === 'rotate' ? 90 * k : e.preset === 'custom' ? e.rotate ?? 0 : 0;
    if (slot === 'main' && e.preset === 'rotate') return [-360, 360];
    if (slot === 'main') { low = Math.min(low, -Math.abs(reach)); high = Math.max(high, Math.abs(reach)); }
    else {
      const signed = e.preset === 'rotate' ? farState(slot, e, [0, 0]).rotate : reach;
      low = Math.min(low, signed); high = Math.max(high, signed);
    }
  }
  return [low, high];
}
