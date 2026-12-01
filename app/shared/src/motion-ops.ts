// Manual motion edits (the Motion Editor's only way to change saved motion). The editor applies them to preview a change
// and the server applies the very same code before validating and saving, so what is previewed is what is stored.
// Pure: no DOM, no Node. Artwork nesting is asked through `isWithin`.
import { sampleNumber } from './motion-eval.ts';
import type { Curve, LayerEdit, NumericValue } from './motion-eval.ts';
import { checkEffect, needsPivot, segmentProblem } from './motion-segments.ts';
import { checkView } from './motion-camera.ts';
import type { CameraKey, CameraView, Shot } from './motion-camera.ts';
import type { Effect, Segments, Slot, SubjectSegments } from './motion-segments.ts';

export interface OpKey { time: number; value: any; ease?: string; curve?: Curve; via?: [number, number] }
export interface OpTrack { id?: string; target: string; property: string; pivot?: [number, number]; keys: OpKey[] }
export interface OpMotion { duration: number; tracks: OpTrack[]; layers?: Record<string, LayerEdit>; segments?: Segments; view?: CameraView }

export type EditorOp =
  /** Change a layer's base placement. A null field returns it to the drawn state; `set: null` resets the whole layer. */
  | { op: 'layer'; target: string; set: { [K in keyof LayerEdit]?: LayerEdit[K] | null } | null }
  /** Add or replace the keyframe of one property at a time, creating the track when the layer has none. */
  | { op: 'key'; target: string; property: 'translate' | 'rotate' | 'scale' | 'opacity'; time: number; value: NumericValue; ease?: string | null; curve?: Curve | null; via?: [number, number] | null; pivot?: [number, number] }
  /** Replace (or create) one whole property track, for pasting and presets. */
  | { op: 'set-track'; target: string; property: 'translate' | 'rotate' | 'scale' | 'opacity'; keys: OpKey[]; pivot?: [number, number] }
  /** Set or clear a subject's Intro, Main Motion or Outro. */
  | { op: 'segment'; target: string; slot: Slot; effect: Effect | null; pivot?: [number, number] }
  /** Replace or remove the whole camera. */
  | { op: 'view'; keys: CameraKey[] | null }
  /** Add or replace the camera key at a time. A first key later than 0 also needs the shot to start from. */
  | { op: 'view-key'; time: number; x: number; y: number; zoom: number; ease?: string; start?: Shot }
  | { op: 'view-move'; from: number; to: number }
  | { op: 'view-delete'; time: number }
  | { op: 'move-key'; trackId: string; from: number; to: number }
  | { op: 'delete-key'; trackId: string; time: number }
  | { op: 'delete-track'; trackId: string }
  /** Move a whole track along the clock. */
  | { op: 'shift-track'; trackId: string; offset: number }
  /** Fit a track's keys into a new stretch of the clock. */
  | { op: 'trim-track'; trackId: string; start: number; end: number }
  /** When a layer appears and disappears. */
  | { op: 'visibility'; target: string; appear: number; disappear: number }
  | { op: 'duration'; duration: number };

export const KEYABLE = ['translate', 'rotate', 'scale', 'opacity'] as const;
export const MAX_OPS = 120;
const SAME_TIME = 1e-3;
const VISIBILITY_ID = 'edit-vis-';
const transformProperties = new Set(['translate', 'rotate', 'scale']);
const round = (x: number) => Number(x.toFixed(4));

export class MotionOpError extends Error {}
const refuse = (message: string): never => { throw new MotionOpError(message); };

export type IsWithin = (node: string, ancestor: string) => boolean;

/** Layers whose turning is solved by walk or IK: their keys were computed for foot and joint contact. */
export function solvedTargets(tracks: OpTrack[], isWithin: IsWithin): Set<string> {
  const solved = new Set(tracks.filter((t) => t.id?.startsWith('walk-v1-') || t.id?.startsWith('ik-v1-')).map((t) => t.target));
  const rotations = tracks.filter((t) => t.property === 'rotate' && t.pivot);
  for (const child of rotations) for (const parent of rotations) {
    if (parent === child || parent.keys.length !== child.keys.length) continue;
    if (isWithin(child.target, parent.target) && parent.keys.every((k, i) => k.time === child.keys[i].time)) {
      solved.add(child.target);
      solved.add(parent.target);
    }
  }
  return solved;
}

export interface Protection {
  /** Solved layers and everything holding them: their transform keyframes cannot be edited. */
  keyframes(target: string): boolean;
  /** Inside a solved chain: its base placement cannot change either. */
  inChain(target: string): boolean;
  /** Holds a solved chain: may be moved, turned or evenly resized as one piece. */
  holds(target: string): boolean;
}

export function motionProtection(tracks: OpTrack[], isWithin: IsWithin): Protection {
  const solved = [...solvedTargets(tracks, isWithin)];
  const holds = (target: string) => solved.some((id) => id !== target && isWithin(id, target));
  const inChain = (target: string) => solved.some((id) => id === target || isWithin(target, id));
  return { inChain, holds, keyframes: (target) => solved.includes(target) || holds(target) };
}

/** Why a track cannot be edited by hand, or null. Removing an added physics effect is still allowed. */
export function trackLock(track: OpTrack, protection: Protection, removing = false): string | null {
  if (/^(walk|ik)-/.test(track.id ?? '')) return 'This track is solved walk or joint motion. Change it in its original motion definition.';
  if (transformProperties.has(track.property) && protection.keyframes(track.target)) return 'This layer carries solved walk or joint motion, so its transform keys are protected.';
  if (!removing && /^phys/i.test(track.id ?? '')) return 'This track is simulated physics. Remove it or apply the effect again instead of editing its keys.';
  return null;
}

const restValue = (property: string): NumericValue => property === 'translate' ? [0, 0] : property === 'scale' ? [1, 1] : property === 'opacity' ? 1 : 0;
const neutral: Record<string, (v: any) => boolean> = {
  x: (v) => v === 0, y: (v) => v === 0, rotate: (v) => v === 0, opacity: (v) => v === 1, hidden: (v) => v === false,
  scale: (v) => Array.isArray(v) && v[0] === 1 && v[1] === 1, pivot: () => false,
};

function withTime(duration: number, time: unknown): number {
  if (typeof time !== 'number' || !Number.isFinite(time) || time < -SAME_TIME || time > duration + SAME_TIME) return refuse(`Keyframe times must stay between 0 and ${round(duration)} seconds.`);
  return round(Math.min(duration, Math.max(0, time)));
}

/** Apply edits in order. Throws `MotionOpError` and changes nothing when one is not allowed. The result still needs model validation. */
export function applyMotionOps<M extends OpMotion>(motion: M, ops: EditorOp[], isWithin: IsWithin): M {
  let duration = motion.duration;
  let tracks: OpTrack[] = motion.tracks;
  const layers: Record<string, LayerEdit> = { ...(motion.layers ?? {}) };
  const segments: Segments = { ...(motion.segments ?? {}) };
  let view: CameraView | undefined = motion.view;
  const filmed = (keys: CameraKey[]) => {
    if (!keys.length) { view = undefined; return; }
    const checked = checkView({ keys: [...keys].sort((a, b) => a.time - b.time) }, duration);
    if (typeof checked === 'string') refuse(checked);
    view = checked as CameraView;
  };
  const find = (id: string) => tracks.find((t) => t.id === id) ?? refuse('That motion track no longer exists.');
  const protection = () => motionProtection(tracks, isWithin);
  const unlocked = (track: OpTrack, removing = false) => { const why = trackLock(track, protection(), removing); if (why) refuse(why); return track; };
  const replace = (old: OpTrack, next: OpTrack | null) => { tracks = tracks.flatMap((t) => (t === old ? (next ? [next] : []) : [t])); };
  const ordered = (keys: OpKey[]) => {
    for (let i = 1; i < keys.length; i++) if (keys[i].time - keys[i - 1].time < SAME_TIME) refuse('Two keyframes of one track cannot share or cross a time.');
    return keys;
  };
  for (const op of ops) {
    switch (op.op) {
      case 'layer': {
        if (op.set === null) {
          if (protection().inChain(op.target)) refuse('This layer is part of a solved walk or joint chain. Move the whole character instead.');
          delete layers[op.target];
          break;
        }
        const next: Record<string, unknown> = { ...(layers[op.target] ?? {}) };
        const moved = Object.keys(op.set).some((k) => k !== 'opacity' && k !== 'hidden');
        if (moved && protection().inChain(op.target)) refuse('This layer is part of a solved walk or joint chain. Move the whole character instead.');
        const scale = op.set.scale;
        if (scale && protection().holds(op.target) && Math.abs(scale[0] - scale[1]) > 1e-6) refuse('A character with solved walk or joint motion can only be resized evenly.');
        for (const [key, value] of Object.entries(op.set)) {
          if (!Object.hasOwn(neutral, key)) refuse('Unknown layer setting.');
          if (value === null || neutral[key](value)) delete next[key]; else next[key] = value;
        }
        // a pivot only means something with a turn or a resize, unless this edit is placing it ahead of one
        if (op.set.pivot === undefined && next.rotate === undefined && next.scale === undefined) delete next.pivot;
        if (Object.keys(next).length) layers[op.target] = next as LayerEdit; else delete layers[op.target];
        break;
      }
      case 'key': {
        if (!KEYABLE.includes(op.property)) refuse('Keyframes can be added for position, rotation, scale and opacity.');
        const time = withTime(duration, op.time);
        const old = tracks.find((t) => t.target === op.target && t.property === op.property);
        if (old) unlocked(old);
        else if (op.property !== 'opacity' && protection().keyframes(op.target)) refuse('This layer carries solved walk or joint motion, so its transform keys are protected.');
        const ease = op.ease === null ? undefined : op.ease;
        // a custom curve and a named easing replace each other; a bend belongs to positions only
        const shape: Partial<OpKey> = {
          ...(op.curve ? { curve: op.curve, ease: undefined } : op.curve === null || op.ease !== undefined ? { curve: undefined } : {}),
          ...(op.via !== undefined ? { via: op.property === 'translate' ? op.via ?? undefined : undefined } : {}),
        };
        const tidy = (k: OpKey) => Object.fromEntries(Object.entries(k).filter(([, v]) => v !== undefined)) as unknown as OpKey;
        if (!old) {
          const keys: OpKey[] = time < SAME_TIME
            ? [tidy({ time: 0, value: op.value, ease, ...shape }), { time: duration, value: op.value }]
            : [{ time: 0, value: restValue(op.property) }, tidy({ time, value: op.value, ease, ...shape })];
          tracks = [...tracks, { id: `edit-${op.property}-${op.target}`.slice(0, 96), target: op.target, property: op.property, ...(op.pivot ? { pivot: op.pivot } : {}), keys }];
          break;
        }
        const at = old.keys.findIndex((k) => Math.abs(k.time - time) < SAME_TIME * 5);
        const keys = at >= 0
          ? old.keys.map((k, i) => (i === at ? tidy({ ...k, value: op.value, ...(op.ease === undefined ? {} : { ease }), ...shape }) : k))
          : [...old.keys, tidy({ time, value: op.value, ease, ...shape })].sort((a, b) => a.time - b.time);
        replace(old, { ...old, keys, ...(!old.pivot && op.pivot ? { pivot: op.pivot } : {}) });
        break;
      }
      case 'set-track': {
        if (!KEYABLE.includes(op.property)) refuse('Keyframes can be added for position, rotation, scale and opacity.');
        if (!Array.isArray(op.keys) || op.keys.length < 2 || op.keys.length > 80) refuse('A track needs 2 to 80 keyframes.');
        const old = tracks.find((t) => t.target === op.target && t.property === op.property);
        if (old) unlocked(old);
        else if (op.property !== 'opacity' && protection().keyframes(op.target)) refuse('This layer carries solved walk or joint motion, so its transform keys are protected.');
        const keys = ordered(op.keys.map((k) => ({ ...k, time: withTime(duration, k.time) })));
        const next: OpTrack = { id: old?.id ?? `edit-${op.property}-${op.target}`.slice(0, 96), target: op.target, property: op.property, ...(op.pivot ? { pivot: op.pivot } : {}), keys };
        if (old) replace(old, next); else tracks = [...tracks, next];
        break;
      }
      case 'segment': {
        if (!['intro', 'main', 'outro'].includes(op.slot)) refuse('Choose Intro, Main Motion or Outro.');
        const next: SubjectSegments = { ...(segments[op.target] ?? {}) };
        if (op.effect === null) delete next[op.slot];
        else {
          if (protection().inChain(op.target)) refuse('This layer is part of a solved walk or joint chain. Apply the effect to the whole character.');
          const effect = checkEffect(op.slot, op.effect);
          if (typeof effect === 'string') refuse(effect);
          next[op.slot] = effect as Effect;
          if (op.pivot) next.pivot = op.pivot;
          if (needsPivot(op.slot, effect as Effect) && !next.pivot) refuse('This effect turns or resizes the layer, so it needs a pivot.');
          const problem = segmentProblem(next, duration);
          if (problem) refuse(problem);
        }
        if (next.intro || next.main || next.outro) segments[op.target] = next; else delete segments[op.target];
        break;
      }
      case 'view': {
        if (op.keys === null) view = undefined; else filmed(op.keys);
        break;
      }
      case 'view-key': {
        const time = withTime(duration, op.time);
        const keys = view?.keys.filter((k) => Math.abs(k.time - time) >= SAME_TIME * 5) ?? [];
        const old = view?.keys.find((k) => Math.abs(k.time - time) < SAME_TIME * 5);
        if (!view && time >= SAME_TIME) {
          if (!op.start) refuse('The first camera key after the start needs the shot to begin from.');
          keys.push({ time: 0, ...op.start! });
        }
        keys.push({ ...old, time, x: op.x, y: op.y, zoom: op.zoom, ...(op.ease ? { ease: op.ease } : {}) });
        filmed(keys);
        break;
      }
      case 'view-move': {
        const at = view?.keys.find((k) => Math.abs(k.time - op.from) < SAME_TIME);
        if (!at) refuse('That camera key no longer exists.');
        const time = withTime(duration, op.to);
        if (view!.keys.some((k) => k !== at && Math.abs(k.time - time) < SAME_TIME)) refuse('Another camera key is already at that time.');
        filmed(view!.keys.map((k) => (k === at ? { ...k, time } : k)));
        break;
      }
      case 'view-delete': {
        if (!view?.keys.some((k) => Math.abs(k.time - op.time) < SAME_TIME)) refuse('That camera key no longer exists.');
        filmed(view!.keys.filter((k) => Math.abs(k.time - op.time) >= SAME_TIME));
        break;
      }
      case 'move-key': {
        const track = unlocked(find(op.trackId));
        const at = track.keys.findIndex((k) => Math.abs(k.time - op.from) < SAME_TIME);
        if (at < 0) refuse('That keyframe no longer exists.');
        const time = withTime(duration, op.to);
        if (track.keys.some((k, i) => i !== at && Math.abs(k.time - time) < SAME_TIME)) refuse('Another keyframe of this track is already at that time.');
        replace(track, { ...track, keys: ordered(track.keys.map((k, i) => (i === at ? { ...k, time } : k)).sort((a, b) => a.time - b.time)) });
        break;
      }
      case 'delete-key': {
        const track = unlocked(find(op.trackId));
        const keys = track.keys.filter((k) => Math.abs(k.time - op.time) >= SAME_TIME);
        if (keys.length === track.keys.length) refuse('That keyframe no longer exists.');
        if (keys.length < 2) refuse('A track needs at least two keyframes. Delete the whole track instead.');
        replace(track, { ...track, keys });
        break;
      }
      case 'delete-track': {
        replace(unlocked(find(op.trackId), true), null);
        if (!tracks.length) refuse('An animation needs at least one motion track.');
        break;
      }
      case 'shift-track': {
        const track = unlocked(find(op.trackId));
        if (typeof op.offset !== 'number' || !Number.isFinite(op.offset)) refuse('Choose how far to move the track.');
        replace(track, { ...track, keys: ordered(track.keys.map((k) => ({ ...k, time: withTime(duration, k.time + op.offset) }))) });
        break;
      }
      case 'trim-track': {
        const track = unlocked(find(op.trackId));
        const start = withTime(duration, op.start), end = withTime(duration, op.end);
        if (end - start < 0.05) refuse('A track segment must be at least 0.05 seconds long.');
        const from = track.keys[0].time, span = track.keys.at(-1)!.time - from;
        replace(track, { ...track, keys: ordered(track.keys.map((k) => ({ ...k, time: round(start + ((k.time - from) / span) * (end - start)) }))) });
        break;
      }
      case 'visibility': {
        const old = tracks.find((t) => t.target === op.target && t.property === 'visibility');
        if (old && !old.id?.startsWith(VISIBILITY_ID)) refuse('This layer already has generated visibility cues (for example mouth shapes), which are protected.');
        const appear = withTime(duration, op.appear), disappear = withTime(duration, op.disappear);
        if (disappear - appear < 0.05) refuse('A layer must disappear after it appears.');
        if (old) replace(old, null);
        if (appear < SAME_TIME && duration - disappear < SAME_TIME) { if (!tracks.length) refuse('An animation needs at least one motion track.'); break; }
        const keys: OpKey[] = [{ time: 0, value: appear < SAME_TIME ? 'visible' : 'hidden', ease: 'step' }];
        if (appear >= SAME_TIME) keys.push({ time: appear, value: 'visible', ease: 'step' });
        if (duration - disappear >= SAME_TIME) keys.push({ time: disappear, value: 'hidden', ease: 'step' });
        if (duration - keys.at(-1)!.time >= SAME_TIME) keys.push({ time: duration, value: keys.at(-1)!.value, ease: 'step' });
        tracks = [...tracks, { id: `${VISIBILITY_ID}${op.target}`.slice(0, 96), target: op.target, property: 'visibility', keys }];
        break;
      }
      case 'duration': {
        const next = op.duration;
        if (typeof next !== 'number' || !Number.isFinite(next) || next < 0.1 || next > 60) refuse('Choose a length between 0.1 and 60 seconds.');
        const last = Math.max(...tracks.filter((t) => !t.id?.startsWith(VISIBILITY_ID)).flatMap((t) => t.keys.map((k) => k.time)), 0);
        if (next < last - SAME_TIME) refuse(`Keyframes run to ${round(last)} seconds. Move or delete them first, or retime the whole motion.`);
        // the editor's own appear/disappear tracks end with the clip, so their closing key follows the new length
        tracks = tracks.map((t) => {
          if (!t.id?.startsWith(VISIBILITY_ID)) return t;
          const inner = t.keys.filter((k, i) => i < t.keys.length - 1 || t.keys.at(-1)!.value !== t.keys.at(-2)?.value);
          if (inner.some((k) => k.time >= next - SAME_TIME)) return refuse('A layer appears or disappears after that time. Change its timing first.');
          return { ...t, keys: [...inner, { time: next, value: inner.at(-1)!.value, ease: 'step' }] };
        });
        for (const subject of Object.values(segments)) {
          const problem = segmentProblem(subject, next);
          if (problem) refuse(`${problem} Change the segments before shortening the clip.`);
        }
        if (view?.keys.some((k) => k.time > next + SAME_TIME)) refuse('Camera keys run past that time. Move or delete them first.');
        duration = round(next);
        break;
      }
      default:
        refuse('Unknown motion edit.');
    }
  }
  const { layers: _old, segments: _segments, view: _view, ...rest } = motion;
  return { ...rest, duration, tracks, ...(Object.keys(layers).length ? { layers } : {}), ...(Object.keys(segments).length ? { segments } : {}), ...(view ? { view } : {}) } as M;
}

/** The value a numeric track shows at a moment, or the untouched value when the layer has no such track. */
export function valueAt(motion: OpMotion, target: string, property: string, time: number): NumericValue {
  const track = motion.tracks.find((t) => t.target === target && t.property === property);
  return track ? sampleNumber(track.keys, time) : restValue(property);
}
