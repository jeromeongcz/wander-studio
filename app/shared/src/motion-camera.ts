// The scene camera of one clip (ME-08): where it looks and how far it is zoomed, keyed on the clip's clock. It only
// changes the picture's viewBox, so subjects and their motion are never touched, and preview and render agree.
// Absent means the whole artwork canvas. Fixes here are deterministic arithmetic on measured subject boxes.
import { curveProgress, easeProgress } from './motion-eval.ts';
import type { Curve } from './motion-eval.ts';

export interface CameraKey { time: number; /** Centre of the picture, in artwork coordinates. */ x: number; y: number; zoom: number; ease?: string; curve?: Curve }
export interface CameraView { keys: CameraKey[] }
export interface Shot { x: number; y: number; zoom: number }
export interface Box { x0: number; y0: number; x1: number; y1: number }
/** The artwork's viewBox: left, top, width, height. */
export type ViewBox = [number, number, number, number];

export const ZOOM_LIMITS: [number, number] = [0.25, 8];
export const MAX_CAMERA_KEYS = 40;
const round = (x: number) => Math.round(x * 1000) / 1000;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export const fullShot = (box: ViewBox): Shot => ({ x: box[0] + box[2] / 2, y: box[1] + box[3] / 2, zoom: 1 });

export function shotAt(view: CameraView | undefined, time: number, box: ViewBox): Shot {
  const keys = view?.keys;
  if (!keys?.length) return fullShot(box);
  const i = keys.findIndex((k) => k.time >= time);
  if (i === 0) return keys[0];
  if (i < 0) return keys.at(-1)!;
  const a = keys[i - 1], b = keys[i], f = (time - a.time) / (b.time - a.time);
  const p = b.curve ? curveProgress(b.curve, f) : b.ease === 'step' ? (f < 1 ? 0 : 1) : easeProgress(b.ease, f);
  const mix = (m: number, n: number) => m + (n - m) * p;
  return { x: mix(a.x, b.x), y: mix(a.y, b.y), zoom: clamp(mix(a.zoom, b.zoom), ...ZOOM_LIMITS) };
}

export function shotBox(shot: Shot, box: ViewBox): Box {
  const w = box[2] / shot.zoom, h = box[3] / shot.zoom;
  return { x0: shot.x - w / 2, y0: shot.y - h / 2, x1: shot.x + w / 2, y1: shot.y + h / 2 };
}

/** The viewBox attribute of the frame at a moment. */
export function viewBoxAt(view: CameraView, time: number, box: ViewBox): string {
  const b = shotBox(shotAt(view, time, box), box);
  return [b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0].map(round).join(' ');
}

/** The checked form of a camera, or why it is refused. */
export function checkView(value: unknown, duration: number): CameraView | string {
  const keys = (value as { keys?: unknown })?.keys;
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > MAX_CAMERA_KEYS) return `A camera needs 1 to ${MAX_CAMERA_KEYS} keys.`;
  const out: CameraKey[] = [];
  let previous = -1;
  for (const raw of keys) {
    const { time, x, y, zoom, ease, curve } = (raw ?? {}) as Record<string, unknown>;
    const number = (v: unknown, lo: number, hi: number) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
    if (!number(time, 0, duration + 1e-3) || (time as number) <= previous) return 'Camera keys must be in increasing time order within the clip.';
    if (!number(x, -20000, 20000) || !number(y, -20000, 20000)) return 'A camera position is out of range.';
    if (!number(zoom, ...ZOOM_LIMITS)) return `Camera zoom must be between ${ZOOM_LIMITS[0]} and ${ZOOM_LIMITS[1]}.`;
    previous = time as number;
    out.push({ time: Math.min(duration, time as number), x: x as number, y: y as number, zoom: zoom as number, ...(typeof ease === 'string' ? { ease } : {}), ...(Array.isArray(curve) && curve.length === 4 ? { curve: curve as Curve } : {}) });
  }
  return { keys: out };
}

/** Keep the camera window inside the canvas whenever it is no bigger than the canvas. */
export function insideCanvas(shot: Shot, box: ViewBox): Shot {
  const w = box[2] / shot.zoom, h = box[3] / shot.zoom;
  const hold = (c: number, from: number, size: number, window: number) => (window >= size ? from + size / 2 : clamp(c, from + window / 2, from + size - window / 2));
  return { zoom: shot.zoom, x: round(hold(shot.x, box[0], box[2], w)), y: round(hold(shot.y, box[1], box[3], h)) };
}

export const union = (boxes: Box[]): Box | null => (boxes.length ? boxes.reduce((a, b) => ({ x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) })) : null);
const centreOf = (b: Box) => ({ x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2 });
/** The zoom at which a box fits with a margin on every side. */
const fitZoom = (b: Box, box: ViewBox, margin: number) => Math.min(box[2] / Math.max(1, (b.x1 - b.x0) / (1 - 2 * margin)), box[3] / Math.max(1, (b.y1 - b.y0) / (1 - 2 * margin)));

export interface SubjectSample { time: number; box: Box }
const still = (shot: Shot): CameraView => ({ keys: [{ time: 0, x: round(shot.x), y: round(shot.y), zoom: round(shot.zoom) }] });

/** One steady shot that shows the subject's whole movement. It never zooms in closer than `most`. */
export function fitSubject(samples: SubjectSample[], box: ViewBox, margin = 0.08, most = 3): CameraView | null {
  const all = union(samples.map((s) => s.box));
  if (!all) return null;
  const zoom = clamp(fitZoom(all, box, margin), ZOOM_LIMITS[0], most);
  return still(insideCanvas({ ...centreOf(all), zoom }, box));
}

/** Keep each key's zoom and centre it on the subject's whole movement. */
export function centreSubject(view: CameraView | undefined, samples: SubjectSample[], box: ViewBox): CameraView | null {
  const all = union(samples.map((s) => s.box));
  if (!all) return null;
  const keys = view?.keys.length ? view.keys : [{ time: 0, ...fullShot(box), zoom: 1.2 }];
  return { keys: keys.map((k) => ({ ...k, ...insideCanvas({ ...centreOf(all), zoom: k.zoom }, box) })) };
}

/** Pick at most `count` evenly spread samples, keeping both ends. */
function thin(samples: SubjectSample[], count: number): SubjectSample[] {
  if (samples.length <= count) return samples;
  return Array.from({ length: count }, (_, i) => samples[Math.round((i * (samples.length - 1)) / (count - 1))]);
}

/** A camera that follows the subject at a steady zoom, smoothed over its neighbours so it does not jitter. */
export function followSubject(samples: SubjectSample[], box: ViewBox, zoom = 1.35): CameraView | null {
  if (!samples.length) return null;
  const z = clamp(zoom, 1, ZOOM_LIMITS[1]);
  const largest = union(samples.map((s) => ({ x0: 0, y0: 0, x1: s.box.x1 - s.box.x0, y1: s.box.y1 - s.box.y0 })))!;
  const usable = clamp(Math.min(z, fitZoom(largest, box, 0.05)), 1, ZOOM_LIMITS[1]);
  const points = thin(samples, 16).map((s) => ({ time: s.time, ...centreOf(s.box) }));
  return { keys: points.map((p, i) => {
    const near = points.slice(Math.max(0, i - 1), i + 2);
    const edge = i === 0 || i === points.length - 1;
    const x = edge ? p.x : near.reduce((n, q) => n + q.x, 0) / near.length, y = edge ? p.y : near.reduce((n, q) => n + q.y, 0) / near.length;
    return { time: round(p.time), ...insideCanvas({ x, y, zoom: round(usable) }, box) };
  }) };
}

/** Nudge (and only if needed widen) the present camera so the subject stays inside it, sampling along the clip. */
export function keepInFrame(view: CameraView | undefined, samples: SubjectSample[], box: ViewBox, margin = 0.04): CameraView | null {
  if (!samples.length) return null;
  const keys = thin(samples, 24).map((s) => {
    const shot = shotAt(view, s.time, box);
    const zoom = clamp(Math.min(shot.zoom, fitZoom(s.box, box, margin)), ZOOM_LIMITS[0], ZOOM_LIMITS[1]);
    const w = box[2] / zoom, h = box[3] / zoom;
    const hold = (c: number, lo: number, hi: number, size: number) => {
      const room = size * (0.5 - margin), least = hi - room, most = lo + room;
      return least > most ? (lo + hi) / 2 : clamp(c, least, most);
    };
    const moved = { zoom: round(zoom), x: hold(shot.x, s.box.x0, s.box.x1, w), y: hold(shot.y, s.box.y0, s.box.y1, h) };
    return { time: round(s.time), x: round(moved.x), y: round(moved.y), zoom: moved.zoom };
  });
  return { keys };
}

export function reduceZoom(view: CameraView, box: ViewBox, factor = 0.8): CameraView {
  return { keys: view.keys.map((k) => { const zoom = round(Math.max(1, k.zoom * factor)); return { ...k, ...insideCanvas({ x: k.x, y: k.y, zoom }, box) }; }) };
}

export const CAMERA_PRESETS = { 'push-in': 'Push in', 'pull-out': 'Pull out', 'pan-left': 'Pan left', 'pan-right': 'Pan right', 'pan-up': 'Pan up', 'pan-down': 'Pan down' } as const;
export type CameraPreset = keyof typeof CAMERA_PRESETS;

export function cameraPreset(preset: CameraPreset, duration: number, box: ViewBox): CameraView {
  const full = fullShot(box);
  const at = (time: number, zoom: number, dx = 0, dy = 0): CameraKey => ({ time, ...insideCanvas({ x: full.x + dx * box[2], y: full.y + dy * box[3], zoom }, box), ...(time ? { ease: 'smooth' } : {}) });
  if (preset === 'push-in') return { keys: [at(0, 1), at(duration, 1.3)] };
  if (preset === 'pull-out') return { keys: [at(0, 1.3), at(duration, 1)] };
  const [dx, dy] = preset === 'pan-left' ? [1, 0] : preset === 'pan-right' ? [-1, 0] : preset === 'pan-up' ? [0, 1] : [0, -1];
  return { keys: [at(0, 1.25, dx * 0.1, dy * 0.1), at(duration, 1.25, -dx * 0.1, -dy * 0.1)] };
}
