// Unified motion timeline (V3-TIME-01): one read model that lays a scene's motion on shared lanes (body, face, clothing,
// objects, environment, particles, physics) together with the camera, narration and sound it plays against. It reads
// saved data only (tracks, the Animation Direction plan, the storyboard scene, measured narration); it never edits,
// generates or calls an AI. Keyframes, easing and blended gestures appear exactly as stored.
import { canonical } from '../engine.ts';
import type { Motion, MotionTrack, Rig } from './model.ts';
import type { SceneDirection } from '../studios/animation-direction.ts';

export const LANES = ['body', 'face', 'clothing', 'object', 'environment', 'particles', 'physics', 'camera', 'narration', 'sound'] as const;
export type Lane = (typeof LANES)[number];
export const LANE_LABEL: Record<Lane, string> = { body: 'Body', face: 'Face', clothing: 'Clothing & hair', object: 'Objects', environment: 'Environment', particles: 'Particles', physics: 'Physics', camera: 'Camera', narration: 'Narration', sound: 'Sound' };

export interface LaneKey { time: number; value: unknown; ease?: string }
export interface LaneItem { id: string; label: string; target?: string; property?: string; start: number; end: number; keys: LaneKey[]; source: 'motion' | 'plan' | 'storyboard' | 'audio'; loops?: boolean }
export interface MotionTimeline {
  duration: number;
  lanes: { lane: Lane; label: string; items: LaneItem[] }[];
  continuity: { loopable: boolean; open_tracks: string[]; scene_seconds: number | null; motion_vs_scene: number | null };
}
export interface TimelineInput {
  motion: Motion;
  rig?: Rig;
  plan?: SceneDirection;
  sceneSeconds?: number;
  camera?: { movement?: string; direction?: string; intensity?: string };
  narration?: { lang: string; seconds: number }[];
  sfxCues?: string[];
}

const FACE = /eye|pupil|brow|lash|mouth|lip|jaw|tongue|teeth|face|blink|expression|viseme|smile|cheek/i;
const CLOTHING = /cloth|cape|cloak|scarf|skirt|dress|sleeve|coat|hat|hair|ponytail|ribbon|tail|sash|robe/i;
const PARTICLES = /particle|dust|spark|splash|ember|snow|petal|bubble|mist|steam|debris/i;
const ENVIRONMENT = /leaf|leaves|tree|grass|bush|cloud|water|wave|ripple|fog|rain|smoke|fire|flame|wind|sky|sun|moon|star|bg|background|foreground|parallax|ground|river/i;
const PHYSICS = /^(phys|physics)/i;
const has = (list: string[] | undefined, id: string) => (list ?? []).some((n) => n.trim() && id.toLowerCase().includes(n.trim().toLowerCase()));

/** Which lane a motion track belongs to: the plan's own words first, then names; anything else moves the body. */
export function laneOf(track: MotionTrack, plan?: SceneDirection): Lane {
  const name = `${track.target} ${track.id ?? ''}`;
  if (PHYSICS.test(track.id ?? '')) return 'physics';
  if (has(plan?.prop_motion?.map((p) => p.prop), track.target) || has(plan?.objects, track.target)) return 'object';
  if (has(plan?.environment_motion?.map((e) => e.element), track.target)) return 'environment';
  if (PARTICLES.test(name)) return 'particles';
  if (FACE.test(name) || track.property === 'visibility') return 'face';
  if (CLOTHING.test(name)) return 'clothing';
  if (ENVIRONMENT.test(name)) return 'environment';
  return 'body';
}

/** The stretch of a track where anything actually changes (it may rest before and after). */
export function activeSpan(keys: LaneKey[]): { start: number; end: number } {
  const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);
  const first = keys.findIndex((k) => !same(k.value, keys[0].value));
  if (first < 0) return { start: keys[0].time, end: keys[0].time };
  let last = -1;
  for (let i = keys.length - 1; i >= 0; i--) if (!same(keys[i].value, keys.at(-1)!.value)) { last = i; break; }
  return { start: keys[Math.max(0, first - 1)].time, end: keys[Math.min(keys.length - 1, last + 1)].time };
}

export function buildMotionTimeline(input: TimelineInput): MotionTimeline {
  const { motion } = input;
  const lanes = LANES.map((lane) => ({ lane, label: LANE_LABEL[lane], items: [] as LaneItem[] }));
  const at = (lane: Lane) => lanes.find((l) => l.lane === lane)!.items;
  const open: string[] = [];
  motion.tracks.forEach((t, i) => {
    const keys = t.keys.map((k) => ({ time: k.time, value: k.value, ...(k.ease ? { ease: k.ease } : {}) }));
    const span = activeSpan(keys);
    const loops = canonical(keys[0].value) === canonical(keys.at(-1)!.value);
    if (!loops) open.push(`${t.target} ${t.property}`);
    at(laneOf(t, input.plan)).push({ id: t.id ?? `${t.target}:${t.property}:${i}`, label: `${t.target} · ${t.property}`, target: t.target, property: t.property, start: span.start, end: span.end, keys, source: 'motion', loops });
  });
  if (input.camera?.movement) at('camera').push({ id: 'camera', label: [input.camera.movement, input.camera.direction, input.camera.intensity].filter(Boolean).join(' · '), start: 0, end: motion.duration, keys: [], source: 'storyboard' });
  for (const n of input.narration ?? []) at('narration').push({ id: `narration:${n.lang}`, label: `Narration (${n.lang}) · ${n.seconds.toFixed(1)}s`, start: 0, end: Math.min(n.seconds, Math.max(n.seconds, 0)), keys: [], source: 'audio' });
  (input.sfxCues ?? []).forEach((c, i) => at('sound').push({ id: `sfx:${i}`, label: c, start: 0, end: 0, keys: [], source: 'storyboard' }));
  const gap = input.sceneSeconds === undefined ? null : Number((motion.duration - input.sceneSeconds).toFixed(3));
  return {
    duration: motion.duration,
    lanes: lanes.filter((l) => l.items.length || ['body', 'face', 'environment', 'camera', 'narration'].includes(l.lane)),
    continuity: { loopable: open.length === 0, open_tracks: open, scene_seconds: input.sceneSeconds ?? null, motion_vs_scene: gap },
  };
}
