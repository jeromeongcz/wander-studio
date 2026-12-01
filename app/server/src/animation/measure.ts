// Motion measured from the frames the renderer produces (ME-06). A subject is a layer with everything inside it; its box
// is the union of its shapes' real geometry carried through every transform of the sampled frame, so rig parts, segments,
// placements and the camera are all included. Rotated boxes are slightly generous. Text and <use> cannot be measured and
// are reported as such, never guessed. Deterministic, CPU only, no AI.
import { Resvg } from '@resvg/resvg-js';
import { applyMatrix } from '../../../shared/src/motion-eval.ts';
import { shotAt, shotBox, union } from '../../../shared/src/motion-camera.ts';
import type { Box } from '../../../shared/src/motion-camera.ts';
import { drawFrame, parseArtwork, viewBoxOf } from './model.ts';
import type { Drawing, DrawingElement, Motion } from './model.ts';
import { worldMatrix } from './pose.ts';

export const SAMPLE_FPS = 12;
export const MAX_SAMPLES = 121;
export const RATINGS = ['No visible motion', 'Subtle', 'Moderate', 'Strong', 'Excessive'] as const;
export type Rating = (typeof RATINGS)[number];
/** Where Subtle, Moderate and Strong begin for each measure, and the speeds above which motion is Excessive. */
export const THRESHOLDS = {
  travel_percent_of_picture: [0.15, 1.5, 6],
  travel_percent_of_own_size: [1, 8, 30],
  rotation_degrees: [0.5, 5, 20],
  size_change_percent: [0.5, 4, 15],
  opacity_change_percent: [2, 20, 60],
  excessive_travel_percent_per_second: 150,
  excessive_degrees_per_second: 720,
} as const;
/** A change between two samples smaller than this is counted as holding still. */
const STILL = { travel: 0.1, degrees: 0.5, size: 0.5, opacity: 2 };

export interface Sample { time: number; box: Box | null; /** Share of the box inside the camera's picture. */ onscreen: number; opacity: number; angles: number[] }
export interface SubjectSeries { target: string; samples: Sample[]; unmeasured: number }

const SKIP = new Set('defs symbol marker clipPath mask pattern filter linearGradient radialGradient title desc'.split(' '));
const GEOMETRY = ['d', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'width', 'height', 'cx', 'cy', 'r', 'rx', 'ry', 'points'];
const SHAPES = new Set('path rect circle ellipse line polyline polygon'.split(' '));
const escape = (v: string) => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const areaOf = (b: Box) => Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0);

function shapeBounds(el: DrawingElement, cache: Map<string, Box | null>): Box | null {
  const markup = `<${el.tag} ${GEOMETRY.filter((a) => el.attr[a] !== undefined).map((a) => `${a}="${escape(el.attr[a])}"`).join(' ')}/>`;
  let found = cache.get(markup);
  if (found === undefined) {
    const b = new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">${markup}</svg>`, { font: { loadSystemFonts: false } }).getBBox();
    found = b ? { x0: b.x, y0: b.y, x1: b.x + b.width, y1: b.y + b.height } : null;
    cache.set(markup, found);
  }
  return found;
}

export function sampleTimes(from: number, to: number): number[] {
  const count = Math.min(MAX_SAMPLES, Math.max(2, Math.ceil((to - from) * SAMPLE_FPS) + 1));
  return Array.from({ length: count }, (_, i) => Number((from + ((to - from) * i) / (count - 1)).toFixed(4)));
}

export function sampleSubjects(drawing: Drawing, motion: Motion, targets: string[], times: number[], signal?: AbortSignal): SubjectSeries[] {
  const cache = new Map<string, Box | null>();
  const out: SubjectSeries[] = targets.map((target) => ({ target, samples: [], unmeasured: 0 }));
  const canvas = viewBoxOf(drawing);
  for (const time of times) {
    signal?.throwIfAborted();
    const frame = parseArtwork(drawFrame(drawing, motion, time, drawing.size[0], drawing.size[1]));
    const window = shotBox(shotAt(motion.view, time, canvas), canvas);
    for (const series of out) {
      const root = frame.ids.get(series.target);
      const boxes: Box[] = [], angles: number[] = [];
      let weight = 0, weighted = 0, unmeasured = 0;
      const walk = (el: DrawingElement, opacity: number, hidden: boolean) => {
        if (SKIP.has(el.tag)) return;
        const faded = opacity * Number(el.attr.opacity ?? 1);
        const off = hidden || el.attr.display === 'none' || el.attr.visibility === 'hidden';
        const m = worldMatrix(el);
        angles.push((Math.atan2(m[1], m[0]) * 180) / Math.PI);
        if (el.tag === 'text' || el.tag === 'use') { unmeasured++; return; }
        if (SHAPES.has(el.tag)) {
          const b = shapeBounds(el, cache);
          if (!b) return;
          const corners = [[b.x0, b.y0], [b.x1, b.y0], [b.x0, b.y1], [b.x1, b.y1]].map((p) => applyMatrix(m, p as [number, number]));
          const box = { x0: Math.min(...corners.map((p) => p[0])), y0: Math.min(...corners.map((p) => p[1])), x1: Math.max(...corners.map((p) => p[0])), y1: Math.max(...corners.map((p) => p[1])) };
          const size = Math.max(1, areaOf(box));
          weight += size;
          if (!off) { weighted += size * faded; if (faded > 0.02) boxes.push(box); }
          return;
        }
        for (const child of el.children) if (typeof child !== 'string') walk(child, faded, off);
      };
      if (root) {
        let above = 1, hidden = false;
        for (let p = root.parent; p; p = p.parent) { above *= Number(p.attr.opacity ?? 1); hidden ||= p.attr.display === 'none' || p.attr.visibility === 'hidden'; }
        walk(root, above, hidden);
      }
      const box = union(boxes);
      let onscreen = 0;
      if (box) {
        const inside = areaOf({ x0: Math.max(box.x0, window.x0), y0: Math.max(box.y0, window.y0), x1: Math.min(box.x1, window.x1), y1: Math.min(box.y1, window.y1) });
        // a flat shape has no area; it counts as shown when its centre is in the picture
        const cx = (box.x0 + box.x1) / 2, cy = (box.y0 + box.y1) / 2;
        onscreen = areaOf(box) > 0 ? inside / areaOf(box) : cx >= window.x0 && cx <= window.x1 && cy >= window.y0 && cy <= window.y1 ? 1 : 0;
      }
      series.unmeasured = Math.max(series.unmeasured, unmeasured);
      series.samples.push({ time, box, onscreen, opacity: weight ? weighted / weight : 0, angles });
    }
  }
  return out;
}

export interface Visibility {
  target: string; rating: Rating;
  /** All measured on screen, camera included. */
  travel_percent: number; travel_own_percent: number; own_travel_percent: number; rotation_degrees: number; size_change_percent: number; opacity_change_percent: number;
  peak_travel_percent_per_second: number; peak_degrees_per_second: number;
  on_screen_percent: number; moving_percent: number; samples: number; unmeasured: number; note?: string;
}

const r1 = (x: number) => Math.round(x * 100) / 100;
const level = (value: number, steps: readonly number[]) => steps.filter((s) => value >= s).length;
const turn = (a: number, b: number) => { const d = ((b - a + 540) % 360) - 180; return Number.isFinite(d) ? d : 0; };
const spread = (points: [number, number][]) => (points.length ? Math.hypot(Math.max(...points.map((p) => p[0])) - Math.min(...points.map((p) => p[0])), Math.max(...points.map((p) => p[1])) - Math.min(...points.map((p) => p[1]))) : 0);

export function rateSubject(drawing: Drawing, motion: Motion, series: SubjectSeries): Visibility {
  const canvas = viewBoxOf(drawing), diagonal = Math.hypot(canvas[2], canvas[3]);
  const seen = series.samples.map((s) => {
    if (!s.box || s.opacity <= 0.02 || s.onscreen <= 0.02) return null;
    const shot = shotAt(motion.view, s.time, canvas), view = shotBox(shot, canvas);
    const centre: [number, number] = [(s.box.x0 + s.box.x1) / 2, (s.box.y0 + s.box.y1) / 2];
    return { s, centre, screen: [(centre[0] - view.x0) * shot.zoom, (centre[1] - view.y0) * shot.zoom] as [number, number], size: Math.hypot(s.box.x1 - s.box.x0, s.box.y1 - s.box.y0) * shot.zoom };
  });
  const shown = seen.filter((x) => x !== null);
  const travel = (spread(shown.map((x) => x.screen)) / diagonal) * 100;
  const size = Math.max(0, ...shown.map((x) => x.size));
  const smallest = shown.length ? Math.min(...shown.map((x) => x.size)) : 0;
  const sizeChange = size ? ((size - smallest) / size) * 100 : 0;
  const opacities = series.samples.map((s) => (s.onscreen > 0.02 || !s.box ? s.opacity : 0));
  const opacityChange = (Math.max(...opacities) - Math.min(...opacities)) * 100;
  // each part's turning, followed sample by sample so that a full turn is not mistaken for none
  let rotation = 0;
  const parts = Math.max(0, ...series.samples.map((s) => s.angles.length));
  for (let p = 0; p < parts; p++) {
    let at = 0, low = 0, high = 0;
    for (let i = 1; i < series.samples.length; i++) {
      if (!seen[i] || !seen[i - 1]) continue;
      at += turn(series.samples[i - 1].angles[p], series.samples[i].angles[p]);
      low = Math.min(low, at); high = Math.max(high, at);
    }
    rotation = Math.max(rotation, high - low);
  }
  let speed = 0, spin = 0, moving = 0, pairs = 0;
  for (let i = 1; i < seen.length; i++) {
    const a = seen[i - 1], b = seen[i], dt = series.samples[i].time - series.samples[i - 1].time;
    pairs++;
    if (!a || !b) { if (!!a !== !!b) moving++; continue; }
    const step = (Math.hypot(b.screen[0] - a.screen[0], b.screen[1] - a.screen[1]) / diagonal) * 100;
    const degrees = Math.max(0, ...b.s.angles.map((v, p) => Math.abs(turn(a.s.angles[p], v))));
    speed = Math.max(speed, step / dt); spin = Math.max(spin, degrees / dt);
    if (step > STILL.travel || degrees > STILL.degrees || (Math.abs(b.size - a.size) / Math.max(1e-6, a.size)) * 100 > STILL.size || Math.abs(b.s.opacity - a.s.opacity) * 100 > STILL.opacity) moving++;
  }
  const own = size ? (spread(shown.map((x) => x.screen)) / size) * 100 : 0;
  const far = level(travel, THRESHOLDS.travel_percent_of_picture), forSize = level(own, THRESHOLDS.travel_percent_of_own_size);
  let rank = shown.length ? Math.max(Math.max(far, Math.min(forSize, far + 1)), level(rotation, THRESHOLDS.rotation_degrees), level(sizeChange, THRESHOLDS.size_change_percent), level(opacityChange, THRESHOLDS.opacity_change_percent)) : 0;
  if (speed > THRESHOLDS.excessive_travel_percent_per_second || spin > THRESHOLDS.excessive_degrees_per_second) rank = 4;
  const onScreen = (series.samples.filter((s, i) => seen[i]).length / Math.max(1, series.samples.length)) * 100;
  return {
    target: series.target, rating: RATINGS[rank], travel_percent: r1(travel), travel_own_percent: r1(own),
    own_travel_percent: r1((spread(shown.map((x) => x.centre)) / diagonal) * 100), rotation_degrees: r1(rotation), size_change_percent: r1(sizeChange), opacity_change_percent: r1(opacityChange),
    peak_travel_percent_per_second: r1(speed), peak_degrees_per_second: r1(spin), on_screen_percent: r1(onScreen), moving_percent: r1((moving / Math.max(1, pairs)) * 100), samples: series.samples.length, unmeasured: series.unmeasured,
    ...(!shown.length ? { note: 'Never visible in the picture during this time.' } : {}),
  };
}

/** The layers that have any motion of their own, outermost kept when one contains another's motion too. */
export function movingTargets(drawing: Drawing, motion: Motion): string[] {
  const moving = [...new Set([...motion.tracks.map((t) => t.target), ...Object.keys(motion.segments ?? {})])].filter((id) => drawing.ids.has(id));
  // a camera move changes the picture of every top-level layer
  if (motion.view) for (const child of drawing.root.children) if (typeof child !== 'string' && child.attr.id && !SKIP.has(child.tag) && !moving.includes(child.attr.id)) moving.push(child.attr.id);
  return moving.slice(0, 24);
}
