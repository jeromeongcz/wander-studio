// Character and environment interactions (V3-PHY-02): footprints, dust, splashes, contact shadows and vegetation that
// bends as someone passes. Each is worked out from the rig's real pose (when and where the feet land, where the body is)
// or from explicit contact events (for example a drop's impact times), and stored as ordinary motion tracks on the
// artwork groups you name. Deterministic, no AI. Occlusion (hiding the subject behind foreground art) is not here: tracks
// cannot change drawing order, so it needs the artwork layered that way.
import { groupBounds } from './bounds.ts';
import { EngineError } from '../engine.ts';
import { footContacts } from './pose.ts';
import type { Contact } from './pose.ts';
import type { Drawing, Motion, MotionTrack, Rig } from './model.ts';

const bad = (message: string): never => { throw new EngineError('VALIDATION', message); };
const record = (v: unknown, what: string): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : bad(`${what} must be an object.`));
const num = (v: unknown, lo: number, hi: number, what: string): number => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : bad(`Invalid ${what}: use a number from ${lo} to ${hi}.`));
const text = (v: unknown, what: string): string => (typeof v === 'string' && v.length > 0 && v.length <= 80 ? v : bad(`${what} must name an SVG group.`));
const round = (x: number) => Number(x.toFixed(4));
type Pt = [number, number];
type Key = { time: number; value: number | Pt; ease?: string };

export interface InteractionReport { contacts: number; items: { kind: string; target: string; events?: number; tracks: number }[] }

/**
 * spec = {
 *   source?: { feet?: [jointId], hip?: jointId } | { events: [{ time, x, y }] },     // where contacts come from (default: the rig's feet)
 *   footprints?: { targets: [groupId...], anchor?: [x,y] },                          // one print group per step, in order, top-level groups
 *   dust?:   { target, anchor?, seconds?, size?, opacity? },                          // a puff at every contact (also splash: kind 'splash' rises)
 *   splash?: { target, anchor?, seconds?, rise?, opacity? },
 *   shadow?: { target, anchor?, fall?: 0..1, opacity?: 0..1 },                        // under the body: smaller and fainter as it leaves the ground
 *   vegetation?: [{ target, pivot, x, radius?, degrees? }]                            // bends away while the body is near
 *   reflection?: { target, source, waterline }                                        // a mirrored copy of the source's moving and turning, about the waterline
 *   cast_shadow?: { target, source, offset?: [x,y], light?: { angle, height, pivot } }  // a shadow that moves with the source, offset along the light; with `light` it is thrown by the light's angle (degrees from straight above, positive = from the left) and stretches with it
 * }
 */
export function compileInteractions(drawing: Drawing, motion: Motion, rig: Rig | undefined, spec: unknown): { tracks: MotionTrack[]; report: InteractionReport } {
  const s = record(spec, 'The interactions');
  const taken = new Set(motion.tracks.map((t) => `${t.target}|${t.property}`));
  const claim = (target: string, property: string) => {
    const el = drawing.ids.get(target);
    if (!el || el.tag !== 'g') return bad(`${target} is not a named SVG group.`);
    if (el.parent !== drawing.root && property === 'translate') return bad(`${target} must be a top-level group so its position matches the picture.`);
    if (taken.has(`${target}|${property}`)) bad(`${target} already has a ${property} track.`);
    taken.add(`${target}|${property}`);
  };
  const src = s.source === undefined ? {} : record(s.source, 'The contact source');
  let contacts: Contact[] = [];
  let body: { t: number; x: number; y: number; height: number }[] = [];
  let groundLine = drawing.size[1];
  const needsBody = s.shadow !== undefined || s.vegetation !== undefined;
  const standalone = s.footprints === undefined && s.dust === undefined && s.splash === undefined && !needsBody; // reflections and cast shadows need no contacts
  if (Array.isArray(src.events)) {
    if (src.events.length < 1 || src.events.length > 40) bad('Give 1–40 contact events.');
    let last = -1;
    contacts = (src.events as unknown[]).map((raw) => {
      const e = record(raw, 'A contact event');
      const t = num(e.time, 0, motion.duration, 'contact time');
      if (t < last) bad('Contact events must be in time order.');
      last = t;
      return { t: round(t), foot: 'event', x: num(e.x, -10000, 10000, 'contact x'), y: num(e.y, -10000, 10000, 'contact y') };
    });
  }
  if (!standalone && (!Array.isArray(src.events) || needsBody)) {
    if (!rig?.joints.length) {
      if (!Array.isArray(src.events)) bad('Contact effects need a rig with foot joints, or explicit contact events.');
      if (needsBody) bad('A shadow or vegetation response follows the body, which needs a rig joint.');
    } else {
      const found = footContacts(drawing, motion, rig, { feet: Array.isArray(src.feet) ? (src.feet as string[]) : undefined, hip: typeof src.hip === 'string' ? src.hip : undefined });
      if (!Array.isArray(src.events)) contacts = found.contacts;
      body = found.body;
      groundLine = found.ground;
    }
  }
  const tracks: MotionTrack[] = [];
  const items: InteractionReport['items'] = [];
  const anchorOf = (o: Record<string, unknown>): Pt => (o.anchor === undefined ? [0, 0] : Array.isArray(o.anchor) && o.anchor.length === 2 ? [num(o.anchor[0], -10000, 10000, 'anchor'), num(o.anchor[1], -10000, 10000, 'anchor')] : bad('An anchor must be [x,y].'));

  if (s.footprints !== undefined) {
    const f = record(s.footprints, 'Footprints');
    if (!Array.isArray(f.targets) || f.targets.length < 1 || f.targets.length > 24) return bad('Give 1–24 footprint groups.');
    const prints = f.targets as unknown[];
    const anchor = anchorOf(f);
    prints.forEach((raw, i) => {
      const target = text(raw, 'A footprint');
      const c = contacts[i];
      claim(target, 'translate'); claim(target, 'opacity');
      if (!c) { tracks.push({ target, property: 'opacity', keys: [{ time: 0, value: 0 }, { time: motion.duration, value: 0 }] }); return; } // no such step in this clip: stays hidden
      // hidden until its step, then placed on the ground where the foot landed and left there
      const at = Math.max(0.001, c.t);
      tracks.push({ target, property: 'translate', keys: [{ time: 0, value: [round(c.x - anchor[0]), round(c.y - anchor[1])] as Pt, ease: 'step' }, { time: motion.duration, value: [round(c.x - anchor[0]), round(c.y - anchor[1])] as Pt }] });
      // hidden until its step (a hold, not a fade), then there for the rest of the clip
      const shown: Key[] = at < 0.01 ? [{ time: 0, value: 0.85 }] : [{ time: 0, value: 0 }, { time: round(at - 0.001), value: 0 }, { time: round(at), value: 0.85 }];
      if (shown.at(-1)!.time < motion.duration) shown.push({ time: motion.duration, value: 0.85 });
      tracks.push({ target, property: 'opacity', keys: shown });
    });
    items.push({ kind: 'footprints', target: prints.join(','), events: Math.min(contacts.length, prints.length), tracks: prints.length * 2 });
  }

  for (const kind of ['dust', 'splash'] as const) {
    if (s[kind] === undefined) continue;
    const d = record(s[kind], kind);
    const target = text(d.target, `The ${kind} group`);
    const anchor = anchorOf(d);
    const seconds = num(d.seconds ?? 0.5, 0.15, 3, `${kind} length`);
    const size = num(d.size ?? 1.5, 1, 4, `${kind} size`);
    const opacity = num(d.opacity ?? 0.8, 0.1, 1, `${kind} opacity`);
    const rise = kind === 'splash' ? num(d.rise ?? 30, 0, 300, 'splash height') : 0;
    if (!contacts.length) bad(`There are no contacts to put ${kind} on.`);
    claim(target, 'translate'); claim(target, 'scale'); claim(target, 'opacity');
    const move: Key[] = [], grow: Key[] = [], fade: Key[] = [];
    let end = -1;
    for (const c of contacts.slice(0, 40)) {
      const t0 = Math.max(round(c.t), end + 0.001);
      const t1 = Math.min(motion.duration, round(t0 + seconds));
      if (t1 <= t0) continue;
      const pos: Pt = [round(c.x - anchor[0]), round(c.y - anchor[1])];
      if (!move.length && t0 > 0) { move.push({ time: 0, value: pos, ease: 'step' }); grow.push({ time: 0, value: [0.01, 0.01], ease: 'step' }); fade.push({ time: 0, value: 0, ease: 'step' }); }
      // a key's easing is how the value arrives at it: jump (step) to the start of each puff, then glide (smooth) to its end
      move.push({ time: t0, value: pos, ease: 'step' }, { time: t1, value: [pos[0], round(pos[1] - rise)] as Pt, ease: 'smooth' });
      grow.push({ time: t0, value: [0.4, 0.4], ease: 'step' }, { time: t1, value: [size, size], ease: 'smooth' });
      fade.push({ time: t0, value: opacity, ease: 'step' }, { time: t1, value: 0, ease: 'smooth' });
      end = t1;
    }
    const finish = (k: Key[]) => { if (k.at(-1)!.time < motion.duration) k.push({ time: motion.duration, value: k.at(-1)!.value }); return k; };
    tracks.push({ target, property: 'translate', keys: finish(move) }, { target, property: 'scale', pivot: anchor, keys: finish(grow) }, { target, property: 'opacity', keys: finish(fade) });
    items.push({ kind, target, events: contacts.length, tracks: 3 });
  }

  if (s.shadow !== undefined) {
    const sh = record(s.shadow, 'The shadow');
    const target = text(sh.target, 'The shadow group');
    const anchor = anchorOf(sh);
    const fall = num(sh.fall ?? 0.5, 0, 1, 'shadow falloff');
    const base = num(sh.opacity ?? 0.5, 0.05, 1, 'shadow opacity');
    claim(target, 'translate'); claim(target, 'scale'); claim(target, 'opacity');
    const maxH = Math.max(1, ...body.map((b) => b.height));
    const step = Math.max(1, Math.ceil(body.length / 70));
    const pick = body.filter((_, i) => i % step === 0 || i === body.length - 1);
    const groundY = groundLine; // the line the feet stand on
    tracks.push(
      { target, property: 'translate', keys: pick.map((b) => ({ time: b.t, value: [round(b.x - anchor[0]), round(groundY - anchor[1])] as Pt, ease: 'linear' })) },
      { target, property: 'scale', pivot: anchor, keys: pick.map((b) => ({ time: b.t, value: [round(1 - fall * 0.6 * (b.height / maxH)), round(1 - fall * 0.6 * (b.height / maxH))] as Pt, ease: 'linear' })) },
      { target, property: 'opacity', keys: pick.map((b) => ({ time: b.t, value: round(base * (1 - fall * (b.height / maxH))), ease: 'linear' })) },
    );
    items.push({ kind: 'shadow', target, tracks: 3 });
  }

  if (s.vegetation !== undefined) {
    if (!Array.isArray(s.vegetation) || s.vegetation.length < 1 || s.vegetation.length > 12) bad('Give 1–12 vegetation groups.');
    for (const raw of s.vegetation as unknown[]) {
      const v = record(raw, 'A vegetation group');
      const target = text(v.target, 'The vegetation group');
      const pivot = Array.isArray(v.pivot) && v.pivot.length === 2 ? ([num(v.pivot[0], -10000, 10000, 'pivot'), num(v.pivot[1], -10000, 10000, 'pivot')] as Pt) : bad('Vegetation needs a pivot at its base.');
      const x = num(v.x, -10000, 10000, 'vegetation x');
      const radius = num(v.radius ?? 60, 5, 1000, 'reach');
      const max = num(v.degrees ?? 14, 1, 45, 'bend');
      claim(target, 'rotate');
      const step = Math.max(1, Math.ceil(body.length / 70));
      const pick = body.filter((_, i) => i % step === 0 || i === body.length - 1);
      // bends away from the body while it is within reach, most when it is close, and springs back as it leaves
      const keys: Key[] = pick.map((b) => { const d = b.x - x; const w = Math.max(0, 1 - Math.abs(d) / radius); return { time: b.t, value: round(-Math.sign(d || 1) * max * w * w * (3 - 2 * w)), ease: 'linear' }; });
      tracks.push({ target, property: 'rotate', pivot, keys });
      items.push({ kind: 'vegetation', target, tracks: 1 });
    }
  }
  // reflections and cast shadows follow another part's own tracks, so they stay locked to it
  const driver = (source: string, property: 'translate' | 'rotate') => motion.tracks.find((t) => t.target === source && t.property === property);
  if (s.reflection !== undefined) {
    const r = record(s.reflection, 'The reflection');
    const target = text(r.target, 'The reflection group');
    const source = text(r.source, 'The reflected part');
    const water = num(r.waterline, -10000, 10000, 'waterline');
    const move = driver(source, 'translate'), turn = driver(source, 'rotate');
    if (!move && !turn) bad(`${source} has no moving or turning to reflect.`);
    let made = 0;
    // a mirror about a horizontal line: moving up moves the reflection down, and turning one way turns it the other
    if (move) { claim(target, 'translate'); tracks.push({ target, property: 'translate', keys: move.keys.map((k) => ({ ...k, value: Array.isArray(k.value) ? ([k.value[0], round(-k.value[1])] as Pt) : k.value })) }); made++; }
    if (turn) {
      claim(target, 'rotate');
      const pv = turn.pivot ?? [0, 0];
      tracks.push({ target, property: 'rotate', pivot: [pv[0], round(2 * water - pv[1])] as Pt, keys: turn.keys.map((k) => ({ ...k, value: typeof k.value === 'number' ? round(-k.value) : k.value })) });
      made++;
    }
    if (r.ripple !== undefined) {
      // a gentle wobble of the reflection's width about the waterline: the surface is not a perfect mirror. Loops cleanly.
      const w = record(r.ripple, 'The ripple');
      const amount = num(w.amount ?? 0.03, 0.002, 0.12, 'ripple amount'), cycles = Math.max(1, Math.round(motion.duration / num(w.period ?? 2.4, 0.5, 20, 'ripple period')));
      const centre = Array.isArray(w.pivot) && w.pivot.length === 2 ? [num(w.pivot[0], -10000, 10000, 'ripple pivot'), num(w.pivot[1], -10000, 10000, 'ripple pivot')] as Pt : (() => { const b = groupBounds(drawing, target); return b ? [round((b.x0 + b.x1) / 2), round(water)] as Pt : bad('Give the ripple a pivot [x,y]: the reflection\'s shapes cannot be measured.'); })();
      const n = Math.min(76, cycles * 8), phase = Math.floor(num(w.seed ?? 1, 0, 2 ** 31, 'ripple seed')) * 0.6180339887 % 1;
      claim(target, 'scale');
      tracks.push({ target, property: 'scale', pivot: centre, keys: Array.from({ length: n + 1 }, (_, k) => ({ time: round((k * motion.duration) / n), value: [round(1 + amount * Math.sin(2 * Math.PI * (k / n * cycles + phase))), 1] as Pt, ease: 'smooth' })) });
      made++;
    }
    items.push({ kind: 'reflection', target, tracks: made });
  }
  if (s.cast_shadow !== undefined) {
    const c = record(s.cast_shadow, 'The cast shadow');
    const target = text(c.target, 'The shadow group');
    const source = text(c.source, 'The casting part');
    const off = anchorOf({ anchor: c.offset });
    const move = driver(source, 'translate');
    if (!move) return bad(`${source} has no moving to cast a shadow of.`);
    claim(target, 'translate');
    // a light at an angle throws the shadow sideways by height × tan(angle) and stretches it by the same slant; none is the old fixed offset
    let thrown = 0, stretch = 1, pivot: Pt | undefined;
    if (c.light !== undefined) {
      const l = record(c.light, 'The light');
      const angle = num(l.angle, -80, 80, 'light angle'), height = num(l.height, 1, 2000, 'caster height');
      pivot = anchorOf({ anchor: l.pivot });
      thrown = Math.tan((angle * Math.PI) / 180) * height;
      stretch = 1 + Math.abs(Math.tan((angle * Math.PI) / 180)) * 0.6;
    }
    tracks.push({ target, property: 'translate', keys: move.keys.map((k) => ({ ...k, value: Array.isArray(k.value) ? ([round(k.value[0] + off[0] + thrown), round(k.value[1] + off[1])] as Pt) : k.value })) });
    if (pivot && stretch !== 1) { claim(target, 'scale'); tracks.push({ target, property: 'scale', pivot, keys: [{ time: 0, value: [round(stretch), 1] as Pt }, { time: motion.duration, value: [round(stretch), 1] as Pt }] }); }
    items.push({ kind: 'cast_shadow', target, tracks: pivot && stretch !== 1 ? 2 : 1 });
  }
  if (!items.length) bad('Choose footprints, dust, splash, shadow, vegetation, reflection or a cast shadow.');
  return { tracks, report: { contacts: contacts.length, items } };
}
