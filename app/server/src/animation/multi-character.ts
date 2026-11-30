// Multi-character interactions (V3-CHAR-03): two characters (or a character and a prop) meeting, reaching toward each other
// or passing, compiled from positions read out of the artwork into ordinary motion tracks. Deterministic, no AI, bounded.
// Positions come from the groups' own shapes (animation/bounds.ts); a group that cannot be measured is refused, never guessed.
import { EngineError } from '../engine.ts';
import { groupBounds } from './bounds.ts';
import { sampleTrack } from './model.ts';
import { boxSeries } from './shape-inspect.ts';
import type { Drawing, Motion, MotionTrack } from './model.ts';

const bad = (message: string): never => { throw new EngineError('VALIDATION', message); };
const record = (v: unknown, what: string): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : bad(`${what} must be an object.`));
const num = (v: unknown, lo: number, hi: number, what: string): number => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : bad(`Invalid ${what}: use a number from ${lo} to ${hi}.`));
const name = (v: unknown, what: string): string => (typeof v === 'string' && v.length > 0 && v.length <= 80 ? v : bad(`${what} must name an SVG group.`));
const round = (x: number) => Number(x.toFixed(3)) + 0; // + 0 turns -0 into 0

type Point = [number, number];
export interface CharacterReport { items: { kind: string; actor: string; detail: string }[] }
/** Tracks the edit replaces (target|property): used by `separate`, which rewrites a character's own translate track. */
export interface CharacterResult { tracks: MotionTrack[]; report: CharacterReport; replaces: string[] }

/**
 * spec = [
 *   { kind: 'approach', actor, target, start, end, gap? }                    // actor walks (slides) toward target and stops `gap` px short of it
 *   { kind: 'reach', actor, arm, target, start, end, hold?, pivot?, limit? }  // the arm turns about its shoulder to point at the target, holds, and returns
 *   { kind: 'pass', a, b, start, end, offset? }                              // the two swap places; one arcs up, the other down, so they do not overlap
 *   { kind: 'push', actor, prop, start, end, distance, spin? }                // the actor pushes a prop: it slides `distance` px (negative = left) and eases to a stop; `spin` degrees rolls it (a ball, a barrel)
 *   { kind: 'separate', a, b, margin?, max? }                                // keep two moving characters from overlapping: b is nudged away from a only while they would collide
 *   { kind: 'face', actor, mirror, at }                                      // turn round: the mirrored copy of the art replaces the actor at `at`
 *   { kind: 'swap', hide, show, at }                                         // pass behind or in front: a copy drawn in the other layer order replaces this one
 * ]
 */
export function compileCharacters(drawing: Drawing, motion: Motion, spec: unknown): CharacterResult {
  const list: unknown[] = Array.isArray(spec) && spec.length >= 1 && spec.length <= 8 ? spec : bad('Give 1–8 character interactions.');
  const duration = motion.duration;
  const tracks: MotionTrack[] = [];
  const report: CharacterReport = { items: [] };
  const replaces: string[] = [];
  const taken = new Set(motion.tracks.map((t) => `${t.target}|${t.property}`));
  const claim = (target: string, property: string) => {
    if (!drawing.ids.has(target) || drawing.ids.get(target)!.tag !== 'g') bad(`${target} is not a named SVG group.`);
    if (taken.has(`${target}|${property}`)) bad(`${target} already has a ${property} track. Choose a part that is not already moving this way.`);
    taken.add(`${target}|${property}`);
  };
  // where a group's centre is at time t: its drawn position plus any translate track it already has
  const centre = (id: string, t: number) => {
    const b = groupBounds(drawing, id) ?? bad(`The shapes in ${id} cannot be measured (rotations, arcs or text), so it cannot be placed against another character.`);
    const tr = motion.tracks.find((x) => x.target === id && x.property === 'translate');
    const off = tr ? (sampleTrack(tr, t) as [number, number]) : [0, 0];
    return { x: (b.x0 + b.x1) / 2 + off[0], y: (b.y0 + b.y1) / 2 + off[1], b, off };
  };
  const span = (e: Record<string, unknown>) => {
    const start = num(e.start ?? 0, 0, duration, 'start'), end = num(e.end, 0.1, duration, 'end');
    if (end <= start) bad('An interaction must end after it starts.');
    return { start, end };
  };
  const hold = (keys: { time: number; value: number | [number, number]; ease?: string }[]) => {
    // drop duplicate times (a start at 0 has no lead-in key) and keep times strictly increasing
    const out: typeof keys = [];
    for (const k of keys) if (!out.length || k.time > out.at(-1)!.time + 1e-6) out.push({ ...k, time: round(k.time) });
    return out;
  };
  for (const raw of list) {
    const e = record(raw, 'A character interaction');
    if (e.kind === 'approach') {
      const actor = name(e.actor, 'The actor'), target = name(e.target, 'The target');
      const { start, end } = span(e);
      const gap = num(e.gap ?? 40, 0, 2000, 'gap');
      claim(actor, 'translate');
      const a = centre(actor, 0), b = centre(target, end);
      const dir = b.x >= a.x ? 1 : -1;
      const stop = dir > 0 ? b.b.x0 + b.off[0] - gap - (a.b.x1 - a.b.x0) / 2 : b.b.x1 + b.off[0] + gap + (a.b.x1 - a.b.x0) / 2;
      const dx = round(stop - a.x);
      if (Math.abs(dx) < 1) bad(`${actor} is already within ${gap}px of ${target}.`);
      tracks.push({ target: actor, property: 'translate', keys: hold([{ time: 0, value: [0, 0] }, { time: start, value: [0, 0] }, { time: end, value: [dx, 0], ease: 'smooth' }, { time: duration, value: [dx, 0] }]) });
      report.items.push({ kind: 'approach', actor, detail: `${dx > 0 ? 'right' : 'left'} ${Math.abs(dx).toFixed(0)}px toward ${target}, stopping ${gap}px short` });
    } else if (e.kind === 'reach') {
      const actor = name(e.actor, 'The actor'), arm = name(e.arm, 'The arm'), target = name(e.target, 'The target');
      const { start, end } = span(e);
      const holdFor = num(e.hold ?? 1, 0, 30, 'hold');
      const limit = num(e.limit ?? 120, 10, 170, 'reach limit');
      claim(arm, 'rotate');
      const pivot: [number, number] = Array.isArray(e.pivot) && e.pivot.length === 2 ? [num(e.pivot[0], -10000, 10000, 'pivot'), num(e.pivot[1], -10000, 10000, 'pivot')]
        : bad('A reach needs the shoulder pivot [x, y].');
      const armBox = groupBounds(drawing, arm) ?? bad(`The shapes in ${arm} cannot be measured, so its reach cannot be worked out.`);
      // the arm's rest direction: from the shoulder to the middle of the arm's own box
      const tip: [number, number] = [(armBox.x0 + armBox.x1) / 2, (armBox.y0 + armBox.y1) / 2];
      const t = centre(target, end);
      const actorOff = (motion.tracks.find((x) => x.target === actor && x.property === 'translate') ? (sampleTrack(motion.tracks.find((x) => x.target === actor && x.property === 'translate')!, end) as [number, number]) : [0, 0]);
      const shoulder: [number, number] = [pivot[0] + actorOff[0], pivot[1] + actorOff[1]];
      const rest = Math.atan2(tip[1] - pivot[1], tip[0] - pivot[0]);
      const want = Math.atan2(t.y - shoulder[1], t.x - shoulder[0]);
      let deg = ((want - rest) * 180) / Math.PI;
      deg = ((deg + 540) % 360) - 180;
      if (Math.abs(deg) > limit) bad(`${target} is too far round from ${arm}'s resting direction (${deg.toFixed(0)}°, limit ${limit}°).`);
      const back = Math.min(duration, end + holdFor + (end - start));
      tracks.push({ target: arm, property: 'rotate', pivot, keys: hold([{ time: 0, value: 0 }, { time: start, value: 0 }, { time: end, value: round(deg), ease: 'smooth' }, { time: Math.min(duration, end + holdFor), value: round(deg) }, { time: back, value: 0, ease: 'smooth' }, { time: duration, value: 0 }]) });
      report.items.push({ kind: 'reach', actor, detail: `${arm} turns ${deg.toFixed(0)}° toward ${target}, holds ${holdFor}s and returns` });
    } else if (e.kind === 'pass') {
      const a = name(e.a, 'The first character'), b = name(e.b, 'The second character');
      if (a === b) bad('Two different characters pass each other.');
      const { start, end } = span(e);
      const offset = num(e.offset ?? 30, 0, 600, 'offset');
      claim(a, 'translate'); claim(b, 'translate');
      const ca = centre(a, 0), cb = centre(b, 0);
      const dx = round(cb.x - ca.x), dy = round(cb.y - ca.y);
      if (Math.abs(dx) < 2) bad('They are already at the same place across, so there is nothing to pass.');
      const mid = round((start + end) / 2);
      tracks.push({ target: a, property: 'translate', keys: hold([{ time: 0, value: [0, 0] }, { time: start, value: [0, 0] }, { time: mid, value: [round(dx / 2), round(dy / 2 - offset)], ease: 'smooth' }, { time: end, value: [dx, dy], ease: 'smooth' }, { time: duration, value: [dx, dy] }]) });
      tracks.push({ target: b, property: 'translate', keys: hold([{ time: 0, value: [0, 0] }, { time: start, value: [0, 0] }, { time: mid, value: [round(-dx / 2), round(-dy / 2 + offset)], ease: 'smooth' }, { time: end, value: [round(-dx), round(-dy)], ease: 'smooth' }, { time: duration, value: [round(-dx), round(-dy)] }]) });
      report.items.push({ kind: 'pass', actor: a, detail: `${a} and ${b} swap places, ${a} passing ${offset}px above ${b}` });
    } else if (e.kind === 'push') {
      const actor = name(e.actor, 'The actor'), prop = name(e.prop, 'The prop');
      const { start, end } = span(e);
      const distance = num(e.distance, -3000, 3000, 'push distance');
      if (Math.abs(distance) < 1) bad('Push the prop by at least 1px.');
      const spin = num(e.spin ?? 0, -3600, 3600, 'spin');
      claim(prop, 'translate');
      tracks.push({ target: prop, property: 'translate', keys: hold([{ time: 0, value: [0, 0] }, { time: start, value: [0, 0] }, { time: end, value: [round(distance), 0], ease: 'smooth' }, { time: duration, value: [round(distance), 0] }]) });
      if (spin !== 0) {
        const b = groupBounds(drawing, prop) ?? bad(`The shapes in ${prop} cannot be measured, so it cannot roll about its centre.`);
        claim(prop, 'rotate');
        tracks.push({ target: prop, property: 'rotate', pivot: [round((b.x0 + b.x1) / 2), round((b.y0 + b.y1) / 2)], keys: hold([{ time: 0, value: 0 }, { time: start, value: 0 }, { time: end, value: round(spin), ease: 'smooth' }, { time: duration, value: round(spin) }]) });
      }
      report.items.push({ kind: 'push', actor, detail: `${actor} pushes ${prop} ${Math.abs(distance).toFixed(0)}px ${distance > 0 ? 'right' : 'left'}${spin ? ` and it rolls ${spin}°` : ''}, easing to a stop` });
    } else if (e.kind === 'separate') {
      const a = name(e.a, 'The first character'), b = name(e.b, 'The second character');
      if (a === b) bad('Two different characters can be kept apart.');
      const margin = num(e.margin ?? 6, 0, 200, 'margin'), maxPush = num(e.max ?? 160, 1, 1000, 'largest push');
      const own = motion.tracks.find((x) => x.target === b && x.property === 'translate');
      if (own?.id?.startsWith('walk-v1-')) bad(`${b} is moved by the walk, whose steps are solved exactly. Keep ${a} apart instead, or move ${b} with its own path.`);
      for (const id of [a, b]) if (!groupBounds(drawing, id)) bad(`The shapes in ${id} cannot be measured (rotations, arcs or text), so it cannot be kept clear of another character.`);
      const fps = 12, n = Math.min(76, Math.max(4, Math.ceil(duration * fps)));
      const times = Array.from({ length: n + 1 }, (_, i) => round((i * duration) / n));
      const series = boxSeries(drawing, motion, [a, b], times);
      const A = series.get(a)!, B = series.get(b)!;
      // how far b must move, at each time, to clear a: along the axis where they overlap least
      const need = times.map((_, i) => {
        const ox = Math.min(A[i].x1, B[i].x1) - Math.max(A[i].x0, B[i].x0) + margin, oy = Math.min(A[i].y1, B[i].y1) - Math.max(A[i].y0, B[i].y0) + margin;
        if (ox <= 0 || oy <= 0) return [0, 0] as Point;
        return ox <= oy ? [((B[i].x0 + B[i].x1) / 2 >= (A[i].x0 + A[i].x1) / 2 ? 1 : -1) * ox, 0] as Point : [0, ((B[i].y0 + B[i].y1) / 2 >= (A[i].y0 + A[i].y1) / 2 ? 1 : -1) * oy] as Point;
      });
      if (!need.some((v) => v[0] || v[1])) bad(`${a} and ${b} never come within ${margin}px of each other, so there is nothing to separate.`);
      // widen each push over its neighbours (so b eases away before the contact and back after it), then smooth; the push is never less than needed
      const widen = need.map((_, i) => [0, 1].map((ax) => { let best = 0; for (let k = Math.max(0, i - 3); k <= Math.min(n, i + 3); k++) if (Math.abs(need[k][ax]) > Math.abs(best)) best = need[k][ax] * (1 - Math.abs(k - i) * 0.12); return best; }) as Point);
      const push = widen.map((_, i) => [0, 1].map((ax) => { const lo = widen[Math.max(0, i - 1)][ax], hi = widen[Math.min(n, i + 1)][ax]; const sm = (lo + 2 * widen[i][ax] + hi) / 4; return Math.abs(sm) < Math.abs(need[i][ax]) ? need[i][ax] : sm; }) as Point);
      if (push.some((v) => Math.hypot(v[0], v[1]) > maxPush)) bad(`Keeping ${a} and ${b} apart would move ${b} more than ${maxPush}px. Change one path, or allow a larger push.`);
      const baseAt = (t: number): Point => (own ? (sampleTrack(own, t) as Point) : [0, 0]);
      const keys = times.map((t, i) => { const bv = baseAt(t); return { time: t, value: [round(bv[0] + push[i][0]), round(bv[1] + push[i][1])] as Point, ...(i ? { ease: 'linear' } : {}) }; });
      if (own) replaces.push(`${b}|translate`); else claim(b, 'translate');
      tracks.push({ target: b, property: 'translate', keys });
      const biggest = Math.max(...push.map((v) => Math.hypot(v[0], v[1])));
      report.items.push({ kind: 'separate', actor: b, detail: `${b} is nudged away from ${a} by up to ${biggest.toFixed(0)}px, only while they would overlap` });
    } else if (e.kind === 'face' || e.kind === 'swap') {
      // negative scales are not allowed and tracks cannot change drawing order, so turning round and passing behind something
      // are both done with a second copy of the artwork: one copy is shown before `at`, the other from then on
      const first = name(e.kind === 'face' ? e.actor : e.hide, e.kind === 'face' ? 'The actor' : 'The copy to hide');
      const second = name(e.kind === 'face' ? e.mirror : e.show, e.kind === 'face' ? 'The mirrored copy' : 'The copy to show');
      if (first === second) bad('The two copies must be different groups.');
      const at = num(e.at, 0.05, duration, 'the time of the change');
      const vis = (a: boolean) => hold([{ time: 0, value: (a ? 'visible' : 'hidden') as unknown as number, ease: 'step' }, { time: at, value: (a ? 'hidden' : 'visible') as unknown as number, ease: 'step' }, { time: duration, value: (a ? 'hidden' : 'visible') as unknown as number, ease: 'step' }]);
      claim(first, 'visibility'); claim(second, 'visibility');
      tracks.push({ target: first, property: 'visibility', keys: vis(true) }, { target: second, property: 'visibility', keys: vis(false) });
      // the copy that appears must be where the first one is: repeat the first one's movement on it
      const moving = motion.tracks.find((x) => x.target === first && x.property === 'translate');
      if (moving) { claim(second, 'translate'); tracks.push({ target: second, property: 'translate', keys: moving.keys.map((k) => ({ ...k })) }); }
      report.items.push({ kind: e.kind, actor: first, detail: `${second} replaces ${first} at ${at.toFixed(1)}s${moving ? ' and repeats its movement' : ''}` });
    } else bad('A character interaction is an approach, a reach, a pass, a push, a separate, a face or a swap.');
  }
  return { tracks, report, replaces };
}
