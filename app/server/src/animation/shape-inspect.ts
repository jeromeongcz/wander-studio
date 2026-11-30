// Shape-level inspection of a clip (ANI-01, ANI-02, ANI-04): where each moving part's real drawn shapes go, not just its joints.
// A part's box is taken from its own shapes (animation/bounds.ts) and carried through the composed transform the renderer
// produces at each sampled time, so rotation, scale and translation of the part and every ancestor are all included.
// Parts whose shapes cannot be measured safely (arcs, text, rotated shapes) are skipped, never guessed. Intentional entrances and
// exits (a part that starts or ends outside the picture) are not reported as clipping.
import { groupBounds } from './bounds.ts';
import { drawFrame, parseArtwork } from './model.ts';
import type { Drawing, DrawingElement, Motion } from './model.ts';
import { parseTransform, worldMatrix } from './pose.ts';
import type { Mat, MotionFinding } from './pose.ts';

interface Box { x0: number; y0: number; x1: number; y1: number }
const apply = (m: Mat, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const boxOf = (m: Mat, b: Box): Box => { const p = [apply(m, b.x0, b.y0), apply(m, b.x1, b.y0), apply(m, b.x0, b.y1), apply(m, b.x1, b.y1)]; return { x0: Math.min(...p.map((q) => q[0])), y0: Math.min(...p.map((q) => q[1])), x1: Math.max(...p.map((q) => q[0])), y1: Math.max(...p.map((q) => q[1])) }; };
const area = (b: Box) => Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0);
const inter = (a: Box, b: Box): Box => ({ x0: Math.max(a.x0, b.x0), y0: Math.max(a.y0, b.y0), x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1) });
const round = (x: number) => Number(x.toFixed(2));
const isAncestor = (a: DrawingElement, b: DrawingElement) => { for (let n: DrawingElement | undefined = b.parent; n; n = n.parent) if (n === a) return true; return false; };

export function inspectShapes(drawing: Drawing, motion: Motion, opts: { fps?: number; safe?: number } = {}): MotionFinding[] {
  const fps = opts.fps ?? 8, safe = opts.safe ?? 0.05;
  const [W, H] = drawing.size;
  const picture: Box = { x0: 0, y0: 0, x1: W, y1: H };
  const findings: MotionFinding[] = [];
  const ids = [...new Set(motion.tracks.map((t) => t.target))].filter((id) => drawing.ids.get(id)?.tag === 'g');
  // each moving part's box in its own coordinate space (its own transform removed), when it can be measured
  const parts = ids.flatMap((id) => {
    const el = drawing.ids.get(id)!;
    const b = groupBounds(drawing, id);
    if (!b) return [];
    const own = parseTransform(el.attr.transform);
    const inner: Box = { x0: b.x0 - own[4], y0: b.y0 - own[5], x1: b.x1 - own[4], y1: b.y1 - own[5] };
    if (area(inner) <= 0) return [];
    return [{ id, el, inner, rest: boxOf(worldMatrix(el), inner) }];
  });
  if (!parts.length) return findings;
  const count = Math.max(2, Math.ceil(motion.duration * fps) + 1);
  const series: { t: number; boxes: Map<string, Box> }[] = [];
  for (let i = 0; i < count; i++) {
    const t = Math.min(motion.duration, (i * motion.duration) / (count - 1));
    const frame = parseArtwork(drawFrame(drawing, motion, t, W, H));
    series.push({ t, boxes: new Map(parts.map((p) => [p.id, boxOf(worldMatrix(frame.ids.get(p.id) ?? p.el), p.inner)])) });
  }
  const big = (b: Box) => area(b) > 0.6 * area(picture);
  const shownFraction = (b: Box) => area(inter(b, picture)) / Math.max(1e-9, area(b));
  const inset: Box = { x0: W * safe, y0: H * safe, x1: W * (1 - safe), y1: H * (1 - safe) };
  for (const p of parts) {
    const boxes = series.map((q) => q.boxes.get(p.id)!);
    if (big(boxes[0])) continue; // a backdrop: it is meant to fill and overrun the picture
    const startsInside = shownFraction(boxes[0]) > 0.98, endsOutside = shownFraction(boxes.at(-1)!) < 0.02;
    if (startsInside && !endsOutside) {
      const k = boxes.findIndex((b) => shownFraction(b) < 0.7 && shownFraction(b) > 0.02);
      if (k >= 0) findings.push({ id: `clipped:${p.id}`, severity: 'warn', at: round(series[k].t), message: `${p.id} is cut off by the edge of the picture at ${series[k].t.toFixed(1)}s (only ${(shownFraction(boxes[k]) * 100).toFixed(0)}% of it shows). If it is not meant to leave, shorten its movement.` });
      else {
        const j = boxes.findIndex((b) => area(inter(b, inset)) / area(b) < 0.9 && shownFraction(b) >= 0.7);
        if (j >= 0 && area(inter(boxes[0], inset)) / area(boxes[0]) > 0.98) findings.push({ id: `safe-area:${p.id}`, severity: 'info', at: round(series[j].t), message: `${p.id} moves into the outer ${(safe * 100).toFixed(0)}% margin at ${series[j].t.toFixed(1)}s, where some screens and platform interfaces cover the picture.` });
      }
    }
  }
  // unintended overlap: two moving parts that are apart at rest but cover each other during the clip
  for (let a = 0; a < parts.length; a++) for (let b = a + 1; b < parts.length; b++) {
    const A = parts[a], B = parts[b];
    if (isAncestor(A.el, B.el) || isAncestor(B.el, A.el) || big(A.rest) || big(B.rest)) continue;
    const small = Math.min(area(A.rest), area(B.rest));
    if (area(inter(A.rest, B.rest)) / small > 0.05) continue; // already touching at rest: the artwork is built that way
    const k = series.findIndex((q) => area(inter(q.boxes.get(A.id)!, q.boxes.get(B.id)!)) / Math.min(area(q.boxes.get(A.id)!), area(q.boxes.get(B.id)!)) > 0.25);
    if (k >= 0) findings.push({ id: `overlap:${A.id}:${B.id}`, severity: 'warn', at: round(series[k].t), message: `${A.id} and ${B.id} cover each other at ${series[k].t.toFixed(1)}s (their shapes overlap), though they are apart at rest. If that is not intended, change one path.` });
  }
  // layer order: a part that travels further reads as nearer, so it should be drawn above the parts that travel less
  const top = [...drawing.root.children].filter((c): c is DrawingElement => typeof c !== 'string');
  const travel = new Map<string, number>();
  for (const t of motion.tracks) {
    if (t.property !== 'translate') continue;
    const vs = t.keys.map((k) => (Array.isArray(k.value) ? k.value : [0, 0]) as [number, number]);
    const reach = Math.max(...vs.map((v) => Math.hypot(v[0] - vs[0][0], v[1] - vs[0][1])));
    const index = top.findIndex((c) => drawing.ids.get(t.target) === c);
    if (index >= 0 && reach > 1) travel.set(t.target, reach);
  }
  const ordered = [...travel.entries()].map(([id, reach]) => ({ id, reach, index: top.findIndex((c) => drawing.ids.get(id) === c) })).sort((x, y) => x.index - y.index);
  for (let i = 0; i < ordered.length; i++) for (let j = i + 1; j < ordered.length; j++) {
    if (ordered[i].reach > ordered[j].reach * 1.5) { findings.push({ id: `layer-order:${ordered[i].id}:${ordered[j].id}`, severity: 'warn', message: `${ordered[i].id} travels further than ${ordered[j].id}, so it reads as nearer, but it is drawn behind it. Move it later in the artwork (above) or give it less travel.` }); break; }
  }
  return findings;
}

/** Where the named parts' shapes are (an axis-aligned box in picture coordinates) at each of the given times. A part that cannot be measured is left out. */
export function boxSeries(drawing: Drawing, motion: Motion, ids: string[], times: number[]): Map<string, Box[]> {
  const [W, H] = drawing.size;
  const out = new Map<string, Box[]>();
  const parts = ids.flatMap((id) => {
    const el = drawing.ids.get(id);
    const b = el?.tag === 'g' ? groupBounds(drawing, id) : null;
    if (!el || !b) return [];
    const own = parseTransform(el.attr.transform);
    return [{ id, el, inner: { x0: b.x0 - own[4], y0: b.y0 - own[5], x1: b.x1 - own[4], y1: b.y1 - own[5] } }];
  });
  for (const p of parts) out.set(p.id, []);
  for (const t of times) {
    const frame = parseArtwork(drawFrame(drawing, motion, t, W, H));
    for (const p of parts) out.get(p.id)!.push(boxOf(worldMatrix(frame.ids.get(p.id) ?? p.el), p.inner));
  }
  return out;
}
export type { Box };
