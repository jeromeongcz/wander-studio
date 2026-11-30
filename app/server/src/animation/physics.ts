// Lightweight physics (V3-PHY-01): follow-through springs, gravity with ground contact and bounce, and rigid attachments,
// worked out ahead of time with a fixed-step simulation and stored as ordinary motion tracks. Bounded (at most 12 items,
// fixed 1/240 s steps, at most 78 keys per track) and deterministic (no clock, no random: the same clip and spec always
// give the same tracks). Drivers are read from the clip's own saved tracks exactly as the renderer plays them.
import { EngineError } from '../engine.ts';
import { sampleTrack } from './model.ts';
import { groupBounds } from './bounds.ts';
import type { Drawing, Motion, MotionTrack } from './model.ts';

const bad = (message: string): never => { throw new EngineError('VALIDATION', message); };
const record = (v: unknown, what: string): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : bad(`${what} must be an object.`));
const num = (v: unknown, lo: number, hi: number, what: string): number => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : bad(`Invalid ${what}: use a number from ${lo} to ${hi}.`));
const text = (v: unknown, what: string): string => (typeof v === 'string' && v.length > 0 && v.length <= 80 ? v : bad(`${what} must name an SVG group.`));
const round = (x: number) => Number(x.toFixed(4));

const DT = 1 / 240;
const MAX_ITEMS = 12;
const MAX_KEYS = 78;

export interface PhysicsReport {
  items: { target: string; kind: 'spring' | 'drop' | 'attach'; impacts?: { time: number; speed: number }[]; rest_time?: number | null; max_displacement?: number; copied_tracks?: number }[];
}

/** A damped spring chasing `driver(t)`. Returns the spring position at each simulation step. */
function simulateSpring(driver: (t: number) => number, duration: number, omega: number, zeta: number): number[] {
  const steps = Math.ceil(duration / DT);
  const out = new Array<number>(steps + 1);
  let x = driver(0), v = 0;
  out[0] = x;
  for (let i = 1; i <= steps; i++) {
    const d = driver(i * DT);
    v += (omega * omega * (d - x) - 2 * zeta * omega * v) * DT; // semi-implicit Euler: stable for omega*DT well below 1
    x += v * DT;
    out[i] = x;
  }
  return out;
}

function sampleKeys(duration: number, extra: number[] = []): number[] {
  const step = Math.max(1 / 24, duration / (MAX_KEYS - 2 - extra.length));
  const t = new Set<number>([0, round(duration)]);
  for (let s = step; s < duration; s += step) t.add(round(s));
  for (const e of extra) if (e >= 0 && e <= duration) t.add(round(e));
  return [...t].sort((a, b) => a - b);
}

/**
 * spec = [
 *   { kind: 'spring', target, property?: 'rotate'|'translate', follow: { target, property? }, pivot?, stiffness?, damping?, gain?, limit?, wind?: { strength?, period?, reach?, direction?, seed? } }
 *       // follow-through: the part lags its driver, overshoots and settles (hair, a cape, an antenna, a hanging lantern)
 *   { kind: 'drop', target, from, start?, gravity?, restitution?, ground? }
 *       // falls from `from` px above where it rests, lands on the ground at 0, bounces with `restitution`, comes to rest
 *   { kind: 'throw', target, start?, vx, vy?, gravity?, restitution?, onTop?, floor? }
 *       // a projectile (a thrown ball, a kicked stone): leaves its drawn place at (vx, vy) px/s, falls under gravity, and lands on the top of the
 *       // group `onTop` when its shape meets it, else on the picture's floor (or `floor`, px down from its start); bounces and rolls to rest
 *   { kind: 'attach', target, to, orbit? }
 *       // rigid attachment: the target repeats the driver's turning and moving exactly (a held prop)
 * ]
 */
export function simulatePhysics(drawing: Drawing, motion: Motion, spec: unknown): { tracks: MotionTrack[]; report: PhysicsReport } {
  if (!Array.isArray(spec) || spec.length < 1 || spec.length > MAX_ITEMS) bad(`Give 1–${MAX_ITEMS} physics items.`);
  const { duration } = motion;
  const tracks: MotionTrack[] = [];
  const report: PhysicsReport = { items: [] };
  const taken = new Set(motion.tracks.map((t) => `${t.target}|${t.property}`));
  const claim = (target: string, property: string) => {
    if (!drawing.ids.has(target) || drawing.ids.get(target)!.tag !== 'g') bad(`${target} is not a named SVG group.`);
    if (taken.has(`${target}|${property}`)) bad(`${target} already has a ${property} track. Choose a part that is not already moving this way.`);
    taken.add(`${target}|${property}`);
  };
  const driverFor = (target: string, property: 'rotate' | 'translate', axis = 0) => {
    const own = motion.tracks.filter((t) => t.target === target && t.property === property);
    if (!own.length) bad(`${target} has no ${property} motion to follow.`);
    return { track: own[0], at: (t: number) => { const v = sampleTrack(own[0], t); return typeof v === 'number' ? v : Array.isArray(v) ? v[axis] : 0; } };
  };

  for (const raw of spec as unknown[]) {
    const e = record(raw, 'A physics item');
    const target = text(e.target, 'The physics target');
    if (e.kind === 'spring') {
      const property = e.property === 'translate' ? 'translate' : e.property === undefined || e.property === 'rotate' ? 'rotate' : bad('A spring turns (rotate) or moves (translate) a part.');
      const follow = record(e.follow, 'The spring driver');
      const driver = driverFor(text(follow.target, 'The driver'), follow.property === 'translate' ? 'translate' : 'rotate', 0);
      const omega = num(e.stiffness ?? 14, 2, 40, 'spring stiffness');
      const zeta = num(e.damping ?? 0.35, 0.05, 1.5, 'spring damping');
      const gain = num(e.gain ?? 1, 0, 3, 'spring gain');
      const limit = num(e.limit ?? (property === 'rotate' ? 45 : 60), 0.1, 360, 'spring limit');
      claim(target, property);
      // optional wind: a steady push with gusts (two incommensurate sines, a seeded phase) that the spring answers, so a cape or
      // hair moves in the breeze even when its driver is still. Deterministic; `strength` 0..1 scales `reach` degrees (or pixels)
      let gust: (t: number) => number = () => 0;
      if (e.wind !== undefined) {
        const w = record(e.wind, 'The spring wind');
        const strength = num(w.strength ?? 0.5, 0, 1, 'wind strength');
        const period = num(w.period ?? 3, 0.5, 20, 'gust period');
        const reach = num(w.reach ?? (property === 'rotate' ? 10 : 14), 0.1, 90, 'wind reach');
        const dir = w.direction === -1 ? -1 : 1;
        const phase = 2 * Math.PI * ((Math.floor(num(w.seed ?? 1, 0, 2 ** 31, 'wind seed')) * 2654435761 % 4294967296) / 4294967296);
        gust = (t) => dir * strength * reach * (0.55 + 0.3 * Math.sin((2 * Math.PI * t) / period + phase) + 0.15 * Math.sin((2 * Math.PI * t) / (period * 0.37) + 2 * phase));
      }
      const sim = simulateSpring((t) => driver.at(t) + gust(t), duration, omega, zeta);
      // the part trails its driver: the difference between where the spring is and where the driver is
      const lag = (t: number) => Math.max(-limit, Math.min(limit, gain * (sim[Math.min(sim.length - 1, Math.round(t / DT))] - driver.at(t))));
      const times = sampleKeys(duration);
      const keys = times.map((t) => ({ time: t, value: property === 'rotate' ? round(lag(t)) : ([round(lag(t)), 0] as [number, number]), ease: 'linear' }));
      const pivot = property === 'rotate' ? (Array.isArray(e.pivot) && e.pivot.length === 2 ? [num(e.pivot[0], -10000, 10000, 'spring pivot'), num(e.pivot[1], -10000, 10000, 'spring pivot')] as [number, number] : driver.track.pivot ?? bad('A turning spring needs a pivot.')) : undefined;
      tracks.push({ target, property, ...(pivot ? { pivot } : {}), keys });
      report.items.push({ target, kind: 'spring', max_displacement: round(Math.max(...keys.map((k) => Math.abs(typeof k.value === 'number' ? k.value : (k.value as number[])[0])))) });
    } else if (e.kind === 'drop') {
      const from = num(e.from, 1, 4000, 'drop height');
      const start = num(e.start ?? 0, 0, duration, 'drop start');
      const g = num(e.gravity ?? 980, 50, 5000, 'gravity');
      const bounce = num(e.restitution ?? 0.45, 0, 0.9, 'bounce');
      claim(target, 'translate');
      // y is the height above the resting place (positive up) while simulating; the track stores it as an SVG offset (negative = up)
      let y = from, v = 0, t = start;
      const impacts: { time: number; speed: number }[] = [];
      const samples: { t: number; y: number }[] = [{ t: 0, y: from }, { t: start, y: from }];
      let rest: number | null = null;
      const total = Math.ceil((duration - start) / DT);
      for (let i = 0; i < total; i++) {
        v -= g * DT; y += v * DT; t = start + (i + 1) * DT;
        if (y <= 0) { // ground contact: never sink below the ground, lose energy, and stop when the bounce is too small to see
          const speed = Math.abs(v);
          y = 0;
          impacts.push({ time: round(t), speed: round(speed) });
          v = speed * bounce;
          if (v < 6) { v = 0; rest = round(t); samples.push({ t, y: 0 }); break; }
          samples.push({ t, y: 0 });
        } else if (i % 12 === 0) samples.push({ t, y }); // every 1/20 s while in the air
      }
      // every ground contact is kept exactly; in-air samples are thinned evenly if the clip would otherwise need too many keys
      const grounded = samples.filter((q) => q.y === 0 || q.t === 0 || q.t === start);
      const air = samples.filter((q) => !grounded.includes(q));
      if (grounded.length > MAX_KEYS - 6) bad('That drop bounces too many times for one track. Use less bounce or a shorter clip.');
      const room = MAX_KEYS - grounded.length;
      const kept = air.length <= room ? air : Array.from({ length: room }, (_, i) => air[Math.floor((i * air.length) / room)]);
      const byTime = new Map<number, number>();
      for (const q of [...grounded, ...kept]) byTime.set(round(Math.min(duration, q.t)), q.y);
      byTime.set(round(duration), rest === null ? Math.max(0, y) : 0); // still in flight when the clip ends: stop where it is, never snap to the ground
      const keys = [...byTime.entries()].sort((a, b) => a[0] - b[0]).map(([time, h]) => ({ time, value: [0, round(-h)] as [number, number], ease: 'linear' }));
      tracks.push({ target, property: 'translate', keys });
      report.items.push({ target, kind: 'drop', impacts, rest_time: rest });
    } else if (e.kind === 'throw') {
      const start = num(e.start ?? 0, 0, duration, 'throw start');
      const vx = num(e.vx, -3000, 3000, 'throw speed across'), vy = num(e.vy ?? 0, -3000, 3000, 'throw speed up');
      const g = num(e.gravity ?? 980, 50, 5000, 'gravity');
      const bounce = num(e.restitution ?? 0.45, 0, 0.9, 'bounce');
      claim(target, 'translate');
      const me = groupBounds(drawing, target) ?? bad(`The shapes in ${target} cannot be measured, so it cannot be thrown against anything.`);
      const [W, H] = drawing.size;
      const platform = e.onTop === undefined ? null : (() => { const id = text(e.onTop, 'The surface'); return { id, box: groupBounds(drawing, id) ?? bad(`The shapes in ${id} cannot be measured, so nothing can land on it.`) }; })();
      const floorDrop = e.floor === undefined ? H - me.y1 : num(e.floor, 1, 10000, 'floor');
      if (floorDrop <= 0) bad(`${target} is already at the bottom of the picture; give a floor.`);
      let x = 0, y = 0, vX = vx, vY = vy, t = start, rest: number | null = null;
      const impacts: { time: number; speed: number; on: string }[] = [];
      const samples: { t: number; x: number; y: number; hit: boolean }[] = [{ t: 0, x: 0, y: 0, hit: false }, { t: start, x: 0, y: 0, hit: false }];
      const total = Math.ceil((duration - start) / DT);
      const surfaceDrop = (px: number) => { // how far down the shape can fall at sideways offset px before it meets something
        if (platform && me.x1 + px > platform.box.x0 && me.x0 + px < platform.box.x1 && platform.box.y0 >= me.y1 - 1) return { drop: platform.box.y0 - me.y1, on: platform.id };
        return { drop: floorDrop, on: 'the floor' };
      };
      for (let i = 0; i < total; i++) {
        vY -= g * DT; y += vY * DT; x += vX * DT; t = start + (i + 1) * DT;
        const s0 = surfaceDrop(x);
        if (y <= -s0.drop && vY < 0) {
          const speed = Math.abs(vY);
          y = -s0.drop; impacts.push({ time: round(t), speed: round(speed), on: s0.on });
          vY = speed * bounce; vX *= 0.75; // each bounce also loses some of the sideways speed
          if (vY < 8) { vY = 0; while (Math.abs(vX) > 1 && i < total - 1) { vX *= Math.pow(0.5, DT / 0.25); x += vX * DT; t += DT; i++; if (i % 12 === 0) samples.push({ t, x, y, hit: false }); } rest = round(t); samples.push({ t, x, y, hit: true }); break; }
          samples.push({ t, x, y, hit: true });
        } else if (i % 12 === 0) samples.push({ t, x, y, hit: false });
        if (x < -W * 2 || x > W * 3) { samples.push({ t, x, y, hit: false }); break; } // out of the picture: stop simulating
      }
      const hits = samples.filter((q) => q.hit || q.t === 0 || q.t === start);
      const air = samples.filter((q) => !hits.includes(q));
      if (hits.length > MAX_KEYS - 6) bad('That throw bounces too many times for one track. Use less bounce or a shorter clip.');
      const room = MAX_KEYS - hits.length;
      const kept = air.length <= room ? air : Array.from({ length: room }, (_, i) => air[Math.floor((i * air.length) / room)]);
      const byTime = new Map<number, [number, number]>();
      for (const q of [...hits, ...kept]) byTime.set(round(Math.min(duration, q.t)), [round(q.x), round(-q.y)]);
      const lastKey = [...byTime.entries()].sort((a, b) => a[0] - b[0]).at(-1)!;
      if (lastKey[0] < round(duration)) byTime.set(round(duration), lastKey[1]);
      const keys = [...byTime.entries()].sort((a, b) => a[0] - b[0]).map(([time, v]) => ({ time, value: v, ease: 'linear' }));
      tracks.push({ target, property: 'translate', keys });
      report.items.push({ target, kind: 'throw', impacts: impacts.map(({ time, speed }) => ({ time, speed })), rest_time: rest, ...(impacts[0] ? { copied_tracks: undefined } : {}) } as never);
    } else if (e.kind === 'attach') {
      const to = text(e.to, 'The attachment driver');
      const driven = motion.tracks.filter((t) => t.target === to && (t.property === 'rotate' || t.property === 'translate'));
      if (!driven.length) bad(`${to} has no turning or moving motion to attach to.`);
      if (e.orbit === true) {
        // a held prop that is NOT inside its driver: when the driver turns about its pivot the prop swings round that pivot (not about its own
        // centre), moves with the driver's own travel, and turns with it, so it stays in the hand however the arm moves
        const spin = driven.find((t) => t.property === 'rotate');
        if (!spin?.pivot) bad(`${to} needs a turning track with a pivot for ${target} to swing round it.`);
        const mine = groupBounds(drawing, target) ?? bad(`The shapes in ${target} cannot be measured, so it cannot be held where it is drawn.`);
        const Q: [number, number] = [(mine.x0 + mine.x1) / 2, (mine.y0 + mine.y1) / 2];
        const P = spin!.pivot as [number, number];
        const move = driven.find((t) => t.property === 'translate');
        claim(target, 'translate'); claim(target, 'rotate');
        const times = [...new Set([...sampleKeys(duration), ...driven.flatMap((t) => t.keys.map((k) => round(k.time)))])].sort((a, b) => a - b);
        const picked = times.length <= MAX_KEYS ? times : Array.from({ length: MAX_KEYS }, (_, i) => times[Math.floor((i * times.length) / MAX_KEYS)]);
        const move2: [number, number][] = [], turn: number[] = [];
        for (const t of picked) {
          const th = sampleTrack(spin!, t) as number, D = move ? (sampleTrack(move, t) as [number, number]) : [0, 0];
          const c = Math.cos((th * Math.PI) / 180), sn = Math.sin((th * Math.PI) / 180), dx = Q[0] - P[0], dy = Q[1] - P[1];
          move2.push([round(D[0] + P[0] + c * dx - sn * dy - Q[0]), round(D[1] + P[1] + sn * dx + c * dy - Q[1])]); turn.push(round(th));
        }
        tracks.push({ target, property: 'translate', keys: picked.map((time, i) => ({ time, value: move2[i], ease: 'linear' })) });
        tracks.push({ target, property: 'rotate', pivot: [round(Q[0]), round(Q[1])], keys: picked.map((time, i) => ({ time, value: turn[i], ease: 'linear' })) });
        report.items.push({ target, kind: 'attach', copied_tracks: 2 });
        continue;
      }
      for (const d of driven) claim(target, d.property);
      for (const d of driven) tracks.push({ target, property: d.property, ...(d.pivot ? { pivot: d.pivot } : {}), keys: d.keys.map((k) => ({ ...k })) });
      report.items.push({ target, kind: 'attach', copied_tracks: driven.length });
    } else bad('A physics item is a spring, a drop, a throw or an attach.');
  }
  return { tracks, report };
}
