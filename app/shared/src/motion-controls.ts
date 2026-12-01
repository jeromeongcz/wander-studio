// Per-subject motion controls and deterministic corrections (ME-07, ME-09), as ordinary editor operations. The editor
// shows them as a preview and saves them only when the person applies them. Solved walk and IK tracks (foot locking),
// physics tracks and procedural visibility are never rewritten; rig limits cap the result and every skip is reported.
import { motionProtection, trackLock } from './motion-ops.ts';
import type { EditorOp, IsWithin, OpKey, OpMotion, OpTrack } from './motion-ops.ts';
import type { Curve } from './motion-eval.ts';
import { segmentTurn } from './motion-segments.ts';

export interface Controls {
  /** Scales every movement away from the starting pose. */
  intensity?: number;
  /** Scales travel only. */
  amplitude?: number;
  /** Above 1 plays sooner and then holds. */
  speed?: number;
  /** Plays the movement this many times in its present stretch. Needs a movement that returns to its start. */
  frequency?: number;
  delay?: number;
  reverse?: boolean;
  mirrorX?: boolean;
  mirrorY?: boolean;
  mirrorTurn?: boolean;
  /** 0 to 1: eases hard keys and pulls jittery ones toward their neighbours. */
  smoothing?: number;
  /** 0 to 0.4: a small move the other way before the biggest move. */
  anticipation?: number;
  /** 0 to 0.4: overshoot and settle after the biggest move. */
  followThrough?: number;
}
export interface ControlJoint { target: string; min?: number; max?: number }
export interface ControlResult { ops: EditorOp[]; changed: string[]; skipped: string[] }

const KEYS = ['translate', 'rotate', 'scale', 'opacity'];
const round = (x: number) => Math.round(x * 10000) / 10000;
const values = (k: OpKey): number[] => (Array.isArray(k.value) ? k.value : [k.value as number]);
const shaped = (k: OpKey, v: number[]): OpKey => ({ ...k, value: v.length > 1 ? [round(v[0]), round(v[1])] : round(v[0]) });
const mirroredEase = (e?: string) => (e === 'easeIn' ? 'easeOut' : e === 'easeOut' ? 'easeIn' : e);
const mirroredCurve = (c?: Curve): Curve | undefined => (c ? [round(1 - c[2]), round(1 - c[3]), round(1 - c[0]), round(1 - c[1])] : undefined);
const clean = (k: OpKey): OpKey => Object.fromEntries(Object.entries(k).filter(([, v]) => v !== undefined)) as unknown as OpKey;
export const returnsToStart = (track: OpTrack) => values(track.keys[0]).every((v, i) => Math.abs(v - values(track.keys.at(-1)!)[i]) < 1e-3);

function reversed(keys: OpKey[]): OpKey[] {
  const from = keys[0].time, to = keys.at(-1)!.time;
  // the timing and bend that led into a key now lead into the key that comes before it
  return keys.map((_, i) => {
    const k = keys[keys.length - 1 - i], into = i ? keys[keys.length - i] : undefined;
    return clean({ time: round(from + to - k.time), value: k.value, ease: mirroredEase(into?.ease), curve: mirroredCurve(into?.curve), via: into?.via });
  });
}

/** The move between two neighbouring keys that changes the most. */
function biggestMove(keys: OpKey[]): number {
  const size = (i: number) => Math.hypot(...values(keys[i]).map((v, j) => v - values(keys[i - 1])[j]));
  let best = 1;
  for (let i = 2; i < keys.length; i++) if (size(i) > size(best)) best = i;
  return size(best) > 1e-4 ? best : -1;
}

function control(track: OpTrack, c: Controls, duration: number): OpKey[] | string {
  let keys = track.keys.map((k) => ({ ...k }));
  const rest = values(keys[0]);
  const factor = (c.intensity ?? 1) * (track.property === 'translate' ? c.amplitude ?? 1 : 1);
  const flips = (i: number) => (track.property === 'translate' && ((i === 0 && c.mirrorX) || (i === 1 && c.mirrorY))) || (track.property === 'rotate' && c.mirrorTurn) ? -1 : 1;
  const scaled = (v: number[]) => v.map((x, i) => {
    const out = rest[i] + (x - rest[i]) * factor * flips(i);
    return track.property === 'opacity' ? Math.min(1, Math.max(0, out)) : track.property === 'scale' ? Math.min(5, Math.max(0.001, out)) : Math.min(track.property === 'rotate' ? 720 : 10000, Math.max(track.property === 'rotate' ? -720 : -10000, out));
  });
  keys = keys.map((k) => ({ ...shaped(k, scaled(values(k))), ...(k.via ? { via: scaled(k.via) as [number, number] } : {}) }));

  if (c.smoothing) {
    const s = Math.min(1, Math.max(0, c.smoothing));
    keys = keys.map((k, i) => {
      const inner = i > 0 && i < keys.length - 1;
      const blended = inner ? values(k).map((v, j) => v + ((values(keys[i - 1])[j] + values(keys[i + 1])[j]) / 2 - v) * s * 0.5) : values(k);
      return clean({ ...shaped(k, blended), ...(i > 0 && !k.curve && (!k.ease || k.ease === 'linear' || k.ease === 'step') ? { ease: 'smooth' } : {}) });
    });
  }
  if (c.reverse) keys = reversed(keys);
  if (c.anticipation) {
    const i = biggestMove(keys);
    if (i > 0) {
      const a = keys[i - 1], b = keys[i], span = b.time - a.time;
      if (span < 0.2 || keys.length >= 80) return 'there is no room for a wind-up before its biggest move';
      const back = values(a).map((v, j) => v - (values(b)[j] - v) * Math.min(0.4, c.anticipation!));
      keys.splice(i, 0, shaped({ time: round(a.time + span * 0.25), value: 0, ease: 'smooth' }, back));
    }
  }
  if (c.followThrough) {
    const i = biggestMove(keys);
    if (i > 0) {
      const a = keys[i - 1], b = keys[i], span = b.time - a.time;
      if (span < 0.2 || keys.length >= 80) return 'there is no room to overshoot after its biggest move';
      const over = values(b).map((v, j) => v + (v - values(a)[j]) * Math.min(0.4, c.followThrough!));
      keys.splice(i, 0, clean({ ...shaped({ time: round(a.time + span * 0.75), value: 0 }, over), ease: b.ease ?? 'smooth', curve: b.curve }));
      keys[i + 1] = clean({ ...b, ease: 'smooth', curve: undefined, via: undefined });
    }
  }
  if (c.frequency && c.frequency > 1) {
    const n = Math.round(c.frequency);
    if (!returnsToStart(track)) return 'it does not return to its start, so repeating it would jump (make it loop first)';
    if ((keys.length - 1) * n + 1 > 80) return 'repeating it that often needs more than 80 keys';
    const from = keys[0].time, span = keys.at(-1)!.time - from;
    keys = [keys[0], ...Array.from({ length: n }, (_, r) => keys.slice(1).map((k) => ({ ...k, time: round(from + (r * span + (k.time - from)) / n) }))).flat()];
  }
  if (c.speed && c.speed !== 1) {
    const from = keys[0].time;
    keys = keys.map((k) => ({ ...k, time: round(from + (k.time - from) / c.speed!) }));
    if (keys.at(-1)!.time > duration + 1e-6) return 'slowing it that much runs past the end of the clip';
    // a track that filled the clip keeps holding its last value to the end
    if (track.keys.at(-1)!.time >= duration - 1e-3 && keys.at(-1)!.time < duration - 1e-3) keys.push({ time: duration, value: keys.at(-1)!.value });
  }
  if (c.delay) {
    keys = keys.map((k) => ({ ...k, time: round(k.time + c.delay!) }));
    // the closing hold may be cut short, but real movement may not be lost
    while (keys.length > 2 && keys.at(-1)!.time > duration && JSON.stringify(keys.at(-1)!.value) === JSON.stringify(keys.at(-2)!.value)) {
      if (keys.at(-2)!.time >= duration - 1e-3) keys.pop(); else keys[keys.length - 1] = { ...keys.at(-1)!, time: duration };
    }
    if (keys[0].time < -1e-6 || keys.at(-1)!.time > duration + 1e-6) return 'delaying it that much runs past the clip';
  }
  return keys;
}

/** The tracks of a subject: its own, and with `parts` those of everything inside it. */
export function subjectTracks(motion: OpMotion, targets: string[], isWithin: IsWithin, parts: boolean): OpTrack[] {
  return motion.tracks.filter((t) => KEYS.includes(t.property) && targets.some((id) => t.target === id || (parts && isWithin(t.target, id))));
}

export function controlOps(motion: OpMotion, targets: string[], c: Controls, isWithin: IsWithin, joints: ControlJoint[], parts = true): ControlResult {
  const protection = motionProtection(motion.tracks, isWithin);
  const result: ControlResult = { ops: [], changed: [], skipped: [] };
  const tracks = subjectTracks(motion, targets, isWithin, parts);
  if (!tracks.length) result.skipped.push('The selection has no numeric motion tracks.');
  for (const track of tracks) {
    const label = `${track.target} ${track.property}`;
    const why = trackLock(track, protection);
    if (why) { result.skipped.push(`${label}: ${why}`); continue; }
    let keys = control(track, c, motion.duration);
    if (typeof keys === 'string') { result.skipped.push(`${label}: ${keys}.`); continue; }
    const joint = track.property === 'rotate' ? joints.find((j) => j.target === track.target) : undefined;
    if (joint) {
      const turned = motion.layers?.[track.target]?.rotate ?? 0, [less, more] = segmentTurn(motion.segments?.[track.target]);
      const lo = (joint.min ?? -720) - turned - less, hi = (joint.max ?? 720) - turned - more;
      let capped = false;
      keys = keys.map((k) => { const v = k.value as number, held = Math.min(hi, Math.max(lo, v)); if (held !== v) capped = true; return { ...k, value: round(held) }; });
      if (capped) result.skipped.push(`${label}: held at its joint limit.`);
    }
    if (JSON.stringify(keys) === JSON.stringify(track.keys)) continue;
    result.ops.push({ op: 'set-track', target: track.target, property: track.property as 'translate', keys, ...(track.pivot ? { pivot: track.pivot } : {}) });
    result.changed.push(label);
  }
  return result;
}

/** Make tracks end where they begin, easing back over the last part of the clip. Subjects with an Intro or Outro are left alone. */
export function loopOps(motion: OpMotion, targets: string[], isWithin: IsWithin): ControlResult {
  const protection = motionProtection(motion.tracks, isWithin);
  const result: ControlResult = { ops: [], changed: [], skipped: [] };
  for (const track of subjectTracks(motion, targets, isWithin, true)) {
    const label = `${track.target} ${track.property}`;
    if (returnsToStart(track)) continue;
    const subject = motion.segments?.[track.target];
    if (subject?.intro || subject?.outro) { result.skipped.push(`${label}: it has an Intro or Outro, so a loop is not forced.`); continue; }
    const why = trackLock(track, protection);
    if (why) { result.skipped.push(`${label}: ${why}`); continue; }
    const last = track.keys.at(-1)!, from = track.keys[0].time, duration = motion.duration;
    // when the track already runs to the end, its movement is fitted into the first part so it can travel back
    const full = last.time >= duration - 1e-3;
    if (track.keys.length >= 80) { result.skipped.push(`${label}: it has no room for another key.`); continue; }
    const keys = track.keys.map((k) => (full ? { ...k, time: round(from + (k.time - from) * 0.75) } : { ...k }));
    keys.push({ time: duration, value: track.keys[0].value, ease: 'smooth' });
    result.ops.push({ op: 'set-track', target: track.target, property: track.property as 'translate', keys, ...(track.pivot ? { pivot: track.pivot } : {}) });
    result.changed.push(label);
  }
  return result;
}

/** Give dead-straight position moves a gentle arc and eased timing. */
export function arcOps(motion: OpMotion, targets: string[], isWithin: IsWithin): ControlResult {
  const protection = motionProtection(motion.tracks, isWithin);
  const result: ControlResult = { ops: [], changed: [], skipped: [] };
  for (const track of subjectTracks(motion, targets, isWithin, true).filter((t) => t.property === 'translate')) {
    const label = `${track.target} ${track.property}`;
    const why = trackLock(track, protection);
    if (why) { result.skipped.push(`${label}: ${why}`); continue; }
    let touched = false;
    const keys = track.keys.map((k, i) => {
      if (!i || k.via) return k;
      const a = track.keys[i - 1].value as [number, number], b = k.value as [number, number];
      const dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx, dy);
      if (length < 1) return k;
      touched = true;
      // the control point sits to the side of the line, on the upper side
      const side = dx >= 0 ? 1 : -1;
      return { ...k, ...(k.curve || (k.ease && k.ease !== 'linear') ? {} : { ease: 'smooth' }), via: [round((a[0] + b[0]) / 2 + side * dy * 0.24), round((a[1] + b[1]) / 2 - side * dx * 0.24)] as [number, number] };
    });
    if (!touched) continue;
    result.ops.push({ op: 'set-track', target: track.target, property: 'translate', keys, ...(track.pivot ? { pivot: track.pivot } : {}) });
    result.changed.push(label);
  }
  return result;
}
