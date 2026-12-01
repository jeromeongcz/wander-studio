import { MOTION_EASINGS, type MotionEasing } from '../../../shared/src/motion-easing.ts';
export type { MotionEasing } from '../../../shared/src/motion-easing.ts';

// Motion is data, never executable CSS or a provider-supplied GSAP expression.
export type EasingWarning = (message: string) => void;
export const MOTION_EASING_ENUM = MOTION_EASINGS.map((name) => JSON.stringify(name)).join('|');
const names = new Set<string>(MOTION_EASINGS);
export function isMotionEasing(value: unknown): value is MotionEasing {
  return typeof value === 'string' && names.has(value);
}

// Approximate the intent of familiar names with the engine's existing curves.
const aliases = new Map<string, MotionEasing>([
  ['linear', 'linear'], ['none', 'linear'], ['power0', 'linear'],
  ['smooth', 'smooth'], ['smoothstep', 'smooth'], ['ease', 'smooth'],
  ['easeinout', 'smooth'], ['inout', 'smooth'], ['easeinoutquad', 'smooth'], ['power1inout', 'smooth'],
  ['easein', 'easeIn'], ['in', 'easeIn'], ['easeinquad', 'easeIn'], ['quadin', 'easeIn'], ['power1in', 'easeIn'],
  ['easeout', 'easeOut'], ['out', 'easeOut'], ['easeoutquad', 'easeOut'], ['quadout', 'easeOut'], ['power1out', 'easeOut'],
  ['step', 'step'], ['hold', 'step'], ['constant', 'step'], ['discrete', 'step'], ['stepend', 'step'],
]);

export function normalizeEasing(value: unknown, at: string, warn?: EasingWarning, fallback: MotionEasing = 'linear'): MotionEasing | undefined {
  if (value === undefined) return undefined;
  if (isMotionEasing(value)) return value;
  const alias = typeof value === 'string' && value.length <= 64
    ? aliases.get(value.trim().toLowerCase().replace(/[-_.\s]+/g, '')) : undefined;
  if (alias) return alias;
  // Do not echo arbitrary provider strings into logs or the UI.
  warn?.(`Unsupported easing at ${at}; using ${fallback}.`);
  return fallback;
}

export function easingProgress(ease: MotionEasing | undefined, progress: number): number {
  switch (ease) {
    case 'smooth': return progress * progress * (3 - 2 * progress);
    case 'easeIn': return progress * progress;
    case 'easeOut': return 1 - (1 - progress) * (1 - progress);
    case 'step': return progress < 1 ? 0 : 1;
    default: return progress;
  }
}
