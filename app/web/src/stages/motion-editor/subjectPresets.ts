// A subject's reusable motion: its segments and keyframes, detached from the layer they came from (ME-13). Pivots are
// never copied; each destination supplies its own. Applying goes through the editor's operations, so protection,
// rig limits and timing are checked exactly as for a manual edit.
import { SLOTS } from '../../../../shared/src/motion-segments';
import type { Effect, Slot, SubjectSegments } from '../../../../shared/src/motion-segments';
import { KEYABLE } from '../../../../shared/src/motion-ops';
import type { EditorOp, OpKey, OpMotion } from '../../../../shared/src/motion-ops';

export interface SubjectMotion {
  operation: 'subject-motion';
  duration: number;
  size: [number, number];
  segments: Partial<Record<Slot, Effect>>;
  tracks: { property: typeof KEYABLE[number]; keys: OpKey[] }[];
}

export function copySubject(motion: OpMotion, target: string, size: [number, number]): SubjectMotion | null {
  const subject: SubjectSegments = motion.segments?.[target] ?? {};
  const segments = Object.fromEntries(SLOTS.filter((s) => subject[s]).map((s) => [s, subject[s]]));
  const tracks = motion.tracks.filter((t) => t.target === target && (KEYABLE as readonly string[]).includes(t.property))
    .map((t) => ({ property: t.property as typeof KEYABLE[number], keys: t.keys }));
  return tracks.length || Object.keys(segments).length ? { operation: 'subject-motion', duration: motion.duration, size, segments, tracks } : null;
}

export const isSubjectMotion = (value: any): value is SubjectMotion =>
  value?.operation === 'subject-motion' && value.segments && Array.isArray(value.tracks) && value.duration > 0 && Array.isArray(value.size);

/** What applying would replace on a destination, in words. */
export function overwrites(motion: OpMotion, source: SubjectMotion, target: string): string[] {
  return [
    ...SLOTS.filter((s) => source.segments[s] && motion.segments?.[target]?.[s]).map((s) => (s === 'main' ? 'Main Motion preset' : s)),
    ...source.tracks.filter((t) => motion.tracks.some((x) => x.target === target && x.property === t.property)).map((t) => `${t.property} keys`),
  ];
}

export function applySubject(motion: OpMotion, source: SubjectMotion, target: string, size: [number, number], pivot: [number, number] | null, jointPivot?: [number, number]): EditorOp[] {
  // keys keep their place in the clip, and distances their share of the picture
  const time = motion.duration / source.duration;
  const space: [number, number] = [size[0] / source.size[0], size[1] / source.size[1]];
  const moved = (v: [number, number]): [number, number] => [v[0] * space[0], v[1] * space[1]];
  const ops: EditorOp[] = source.tracks.map((t) => ({
    op: 'set-track', target, property: t.property,
    ...((t.property === 'rotate' || t.property === 'scale') ? { pivot: jointPivot ?? pivot ?? undefined } : {}),
    keys: t.keys.map((k) => ({ ...k, time: Math.min(motion.duration, k.time * time),
      ...(t.property === 'translate' ? { value: moved(k.value as [number, number]), ...(k.via ? { via: moved(k.via) } : {}) } : {}) })),
  }));
  const used = SLOTS.filter((s) => source.segments[s]);
  // clear what is being replaced first, so old timing cannot clash with the new
  for (const slot of used) ops.push({ op: 'segment', target, slot, effect: null });
  for (const slot of (['intro', 'outro', 'main'] as const).filter((s) => used.includes(s))) {
    const effect = { ...source.segments[slot]! };
    for (const key of ['start', 'duration', 'delay'] as const) if (effect[key] !== undefined) effect[key] = Math.round(effect[key]! * time * 1000) / 1000;
    if (effect.x !== undefined) effect.x *= space[0];
    if (effect.y !== undefined) effect.y *= space[1];
    ops.push({ op: 'segment', target, slot, effect, ...((motion.segments?.[target]?.pivot ?? pivot) ? { pivot: (motion.segments?.[target]?.pivot ?? pivot)! } : {}) });
  }
  return ops;
}
