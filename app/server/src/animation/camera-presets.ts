// Depth-aware camera motion for layered artwork (V3-CAM-01): a camera move over separate depth layers. Distant layers shift
// little and near layers shift a lot, which is what makes a flat drawing read as deep. Named shots (establishing, push in,
// pull back, handheld) are just fixed settings of the same thing. Everything compiles to ordinary translate and scale
// tracks on top-level groups, is deterministic (handheld shake comes from a seeded generator), and starts and ends at rest
// where it should. Photographic stills use the render camera in `render/camera.ts`; this is for layered SVG scenes.
import { EngineError } from '../engine.ts';
import { easingProgress, normalizeEasing, type EasingWarning } from './easing.ts';
import { seeded } from './character-presets.ts';
import type { Drawing } from './model.ts';

const bad = (message: string): never => { throw new EngineError('VALIDATION', message); };
type Point = [number, number];
const record = (v: unknown, what: string): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : bad(`${what} must be an object.`));
const num = (v: unknown, lo: number, hi: number, what: string): number => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : bad(`Invalid ${what}: use a number from ${lo} to ${hi}.`));
const round = (x: number) => Number(x.toFixed(4));
type Track = { target: string; property: 'translate' | 'scale'; pivot?: Point; keys: { time: number; value: Point; ease?: string }[] };

export const DEPTHS = { background: 0.15, middle: 0.5, foreground: 1 } as const;
export const SHOTS = ['establishing', 'push_in', 'pull_back', 'handheld'] as const;
type Shot = (typeof SHOTS)[number];
/** What each named shot means: how far the near layers travel (share of the picture width), how much they grow, and the shake. */
export const SHOT_RULES: Record<Shot, { travel: number; zoom: number; shake: number; direction: string; label: string; summary: string }> = {
  establishing: { travel: 0.12, zoom: 0, shake: 0, direction: 'left_to_right', label: 'Establishing', summary: 'A slow, wide sideways drift that shows the depth of the place.' },
  push_in: { travel: 0, zoom: 0.18, shake: 0, direction: 'left_to_right', label: 'Push in', summary: 'The near layers grow towards the viewer while the far ones barely change.' },
  pull_back: { travel: 0, zoom: -0.12, shake: 0, direction: 'left_to_right', label: 'Pull back', summary: 'The near layers shrink away, widening the view.' },
  handheld: { travel: 0.02, zoom: 0, shake: 5, direction: 'left_to_right', label: 'Handheld', summary: 'A small repeatable shake, stronger on near layers, settling at the ends.' },
};
const DIRECTIONS = ['left_to_right', 'right_to_left', 'up', 'down'] as const;

/**
 * spec = { parallax: { shot?, layers: [{ target, depth }], travel?, zoom?, direction?, easing?, seed? } }
 *   depth: 'background' | 'middle' | 'foreground' or a number from 0 (far) to 1 (near)
 *   travel: share of the picture's width (or height for up/down) the nearest layer moves
 *   zoom:   how much the nearest layer grows (negative shrinks), about the centre of the picture
 *   path:   [{ time, x, y? }] a camera that follows a curve instead of a straight slide: where the camera is at each time,
 *           as a share of the picture (x to the right, y down) from where it starts; the nearest layer moves that far the other way
 */
export function compileCamera(value: unknown, duration: number, drawing: Drawing, warn?: EasingWarning): Track[] {
  if (value === undefined) return [];
  const root = record(value, 'The camera motion');
  const p = record(root.parallax, 'The depth parallax');
  const shot = p.shot === undefined ? undefined : (SHOTS as readonly string[]).includes(p.shot as string) ? (p.shot as Shot) : bad(`A shot is one of: ${SHOTS.join(', ')}.`);
  const rules = shot ? SHOT_RULES[shot] : undefined;
  if (!Array.isArray(p.layers) || p.layers.length < 1 || p.layers.length > 12) bad('Give 1–12 depth layers.');
  const [w, h] = drawing.size;
  const direction = p.direction === undefined ? rules?.direction ?? 'left_to_right' : (DIRECTIONS as readonly string[]).includes(p.direction as string) ? (p.direction as string) : bad(`A direction is one of: ${DIRECTIONS.join(', ')}.`);
  const travel = num(p.travel ?? rules?.travel ?? 0.1, 0, 0.5, 'parallax travel');
  const zoom = num(p.zoom ?? rules?.zoom ?? 0, -0.5, 0.5, 'parallax zoom');
  const normalized = normalizeEasing(p.easing, 'camera parallax', warn, 'smooth');
  if (normalized && normalized !== 'smooth' && normalized !== 'linear') warn?.('Camera parallax supports only smooth or linear easing; using smooth.');
  const easing = normalized === 'linear' ? 'linear' : 'smooth';
  const shake = num(p.shake ?? rules?.shake ?? 0, 0, 20, 'shake');
  const seed = Math.floor(num(p.seed ?? 1, 0, 2 ** 31, 'shake seed'));
  let path: { time: number; x: number; y: number }[] | undefined;
  if (p.path !== undefined) {
    if (!Array.isArray(p.path) || p.path.length < 2 || p.path.length > 12) bad('A camera path has 2–12 points.');
    let last = -1;
    path = (p.path as unknown[]).map((raw) => {
      const q = record(raw, 'A camera path point');
      const time = num(q.time, 0, duration, 'path time');
      if (time <= last) bad('Camera path times must increase.');
      last = time;
      return { time: round(time), x: num(q.x ?? 0, -1, 1, 'path x'), y: num(q.y ?? 0, -1, 1, 'path y') };
    });
    if (path[0].time > 0) path.unshift({ time: 0, x: path[0].x, y: path[0].y });
    if (path.at(-1)!.time < duration) path.push({ time: duration, x: path.at(-1)!.x, y: path.at(-1)!.y });
    if (path.every((q) => q.x === path![0].x && q.y === path![0].y)) bad('A camera path must move somewhere.');
  }
  if (path && shake > 0) bad('A camera path cannot also shake; use a shot with shake or a path.');
  if (travel === 0 && zoom === 0 && shake === 0 && !path) bad('Choose some travel, zoom, shake or a path.');
  const axisX = direction === 'left_to_right' || direction === 'right_to_left';
  const sign = direction === 'left_to_right' || direction === 'up' ? -1 : 1; // the world slides against the camera
  const seen = new Set<string>();
  const out: Track[] = [];
  for (const raw of p.layers as unknown[]) {
    const l = record(raw, 'A depth layer');
    const target = typeof l.target === 'string' && l.target ? l.target : bad('A depth layer must name an SVG group.');
    const el = drawing.ids.get(target);
    if (!el || el.tag !== 'g') return bad(`${target} is not a named SVG group.`);
    if (el.parent !== drawing.root) return bad(`${target} must be a top-level group so its depth reads against the picture.`);
    if (seen.has(target)) bad(`${target} is listed twice.`);
    seen.add(target);
    const depth = typeof l.depth === 'number' ? num(l.depth, 0, 1, 'layer depth') : typeof l.depth === 'string' && l.depth in DEPTHS ? DEPTHS[l.depth as keyof typeof DEPTHS] : bad('A layer depth is background, middle, foreground or a number from 0 to 1.');
    const dist = travel * (axisX ? w : h) * depth * sign;
    const move = (f: number): Point => (axisX ? [round(dist * f), 0] : [0, round(dist * f)]);
    if (path) {
      // the camera moves along the path, the world the other way, more for near layers
      const x0 = path[0].x, y0 = path[0].y;
      out.push({ target, property: 'translate', keys: path.map((q, i) => ({ time: q.time, value: [round(-(q.x - x0) * w * depth), round(-(q.y - y0) * h * depth)] as Point, ...(i ? { ease: easing } : {}) })) });
    } else if (travel > 0) out.push({ target, property: 'translate', keys: [{ time: 0, value: [0, 0] }, { time: duration, value: move(1), ease: easing }] });
    if (zoom !== 0) {
      const z = 1 + zoom * depth;
      out.push({ target, property: 'scale', pivot: [round(w / 2), round(h / 2)], keys: [{ time: 0, value: [1, 1] }, { time: duration, value: [round(z), round(z)], ease: easing }] });
    }
    if (shake > 0) {
      // a repeatable shake that grows with depth and fades to nothing at both ends, so the shot starts and ends steady
      const rand = seeded(seed * 31 + Math.round(depth * 1000));
      const n = Math.max(4, Math.min(76, Math.round(duration * 12)));
      const keys: Track['keys'] = [{ time: 0, value: [0, 0] }];
      for (let i = 1; i < n; i++) {
        const fade = Math.sin((Math.PI * i) / n);
        keys.push({ time: round((i * duration) / n), value: [round((rand() * 2 - 1) * shake * depth * fade), round((rand() * 2 - 1) * shake * depth * fade)], ease: 'smooth' });
      }
      keys.push({ time: duration, value: [0, 0], ease: 'smooth' });
      const prior = out.findIndex((t) => t.target === target && t.property === 'translate');
      if (prior >= 0) {
        // fold the shake into the travel on the same track (a part can have only one translate track)
        const base = out[prior].keys;
        const at = (t: number): Point => { const a = base[0].value, b = base[1].value; const f = easingProgress(easing, t / duration); return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]; };
        out[prior] = { target, property: 'translate', keys: keys.map((k) => ({ time: k.time, value: [round(at(k.time)[0] + k.value[0]), round(at(k.time)[1] + k.value[1])] as Point, ease: 'smooth' })) };
      } else out.push({ target, property: 'translate', keys });
    }
  }
  return out;
}
