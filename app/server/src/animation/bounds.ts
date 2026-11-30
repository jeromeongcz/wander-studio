// Bounds of a named SVG group, read from its shapes (V3-ENV-01 follow-up). Used to place pivots at the base of a tree or
// banner without asking the person to type coordinates. Deliberately simple and conservative: rect, circle, ellipse, line,
// polygon, polyline and path (control points count, so a curve's box may be slightly larger than the drawn curve). A shape
// with a transform that is not a plain translate makes the answer null rather than a wrong number.
import type { Drawing, DrawingElement } from './model.ts';

export interface Box { x0: number; y0: number; x1: number; y1: number }
const num = (v: string | undefined, d = 0) => { const n = Number.parseFloat(v ?? ''); return Number.isFinite(n) ? n : d; };

function pathPoints(d: string): [number, number][] | null {
  const tokens = d.match(/[a-zA-Z]|-?\d*\.?\d+(?:e[-+]?\d+)?/g);
  if (!tokens) return null;
  const pts: [number, number][] = [];
  let cx = 0, cy = 0, sx = 0, sy = 0, cmd = '', i = 0;
  const read = () => Number.parseFloat(tokens[i++]);
  const isNum = () => i < tokens.length && !/^[a-zA-Z]$/.test(tokens[i]);
  while (i < tokens.length) {
    if (/^[a-zA-Z]$/.test(tokens[i])) cmd = tokens[i++];
    else if (!cmd) return null;
    const rel = cmd === cmd.toLowerCase(), C = cmd.toUpperCase();
    const px = (x: number) => (rel ? cx + x : x), py = (y: number) => (rel ? cy + y : y);
    if (C === 'Z') { cx = sx; cy = sy; continue; }
    if (C === 'A') return null; // arcs: not approximated
    const counts: Record<string, number> = { M: 2, L: 2, T: 2, H: 1, V: 1, S: 4, Q: 4, C: 6 };
    const n = counts[C];
    if (!n) return null;
    if (!isNum()) return null;
    const v: number[] = [];
    for (let k = 0; k < n; k++) { if (!isNum()) return null; v.push(read()); }
    if (C === 'H') { cx = px(v[0]); pts.push([cx, cy]); }
    else if (C === 'V') { cy = py(v[0]); pts.push([cx, cy]); }
    else {
      for (let k = 0; k < n; k += 2) pts.push([px(v[k]), py(v[k + 1])]);
      cx = px(v[n - 2]); cy = py(v[n - 1]);
      if (C === 'M') { sx = cx; sy = cy; cmd = rel ? 'l' : 'L'; }
    }
  }
  return pts;
}

function shapeBox(el: DrawingElement): Box | null | undefined {
  const t = el.attr.transform;
  if (t && !/^\s*translate\(\s*-?[\d.]+(?:[ ,]+-?[\d.]+)?\s*\)\s*$/.test(t)) return null;
  const [dx, dy] = t ? (t.match(/-?\d*\.?\d+/g) ?? []).map(Number).concat([0, 0]) : [0, 0];
  const box = (x0: number, y0: number, x1: number, y1: number): Box => ({ x0: x0 + dx, y0: y0 + dy, x1: x1 + dx, y1: y1 + dy });
  const a = el.attr;
  switch (el.tag) {
    case 'rect': return box(num(a.x), num(a.y), num(a.x) + num(a.width), num(a.y) + num(a.height));
    case 'circle': return box(num(a.cx) - num(a.r), num(a.cy) - num(a.r), num(a.cx) + num(a.r), num(a.cy) + num(a.r));
    case 'ellipse': return box(num(a.cx) - num(a.rx), num(a.cy) - num(a.ry), num(a.cx) + num(a.rx), num(a.cy) + num(a.ry));
    case 'line': return box(Math.min(num(a.x1), num(a.x2)), Math.min(num(a.y1), num(a.y2)), Math.max(num(a.x1), num(a.x2)), Math.max(num(a.y1), num(a.y2)));
    case 'polygon': case 'polyline': case 'path': {
      const pts = el.tag === 'path' ? pathPoints(a.d ?? '') : (() => { const n = (a.points ?? '').match(/-?\d*\.?\d+/g)?.map(Number) ?? []; return n.length >= 2 ? Array.from({ length: Math.floor(n.length / 2) }, (_, i): [number, number] => [n[2 * i], n[2 * i + 1]]) : null; })();
      if (!pts || !pts.length) return null;
      return box(Math.min(...pts.map((p) => p[0])), Math.min(...pts.map((p) => p[1])), Math.max(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[1])));
    }
    default: return undefined; // not a shape (g, defs, text...): look inside or ignore
  }
}

/** The box around every shape inside the group, or null when any shape cannot be measured safely (rotations, arcs, text, nested transforms). */
export function groupBounds(drawing: Drawing, id: string): Box | null {
  const root = drawing.ids.get(id);
  if (!root || root.tag !== 'g') return null;
  let out: Box | null = null, failed = false;
  const walk = (el: DrawingElement, offset: [number, number]) => {
    for (const child of el.children) {
      if (typeof child === 'string') continue;
      if (child.tag === 'g' || child.tag === 'svg') {
        const t = child.attr.transform;
        if (t && !/^\s*translate\(\s*-?[\d.]+(?:[ ,]+-?[\d.]+)?\s*\)\s*$/.test(t)) { failed = true; continue; }
        const [tx, ty] = t ? (t.match(/-?\d*\.?\d+/g) ?? []).map(Number).concat([0, 0]) : [0, 0];
        walk(child, [offset[0] + tx, offset[1] + ty]);
        continue;
      }
      const b = shapeBox(child);
      if (b === null) { failed = true; continue; }
      if (b === undefined) { if (child.tag === 'text' || child.tag === 'image' || child.tag === 'use') failed = true; continue; }
      const m = { x0: b.x0 + offset[0], y0: b.y0 + offset[1], x1: b.x1 + offset[0], y1: b.y1 + offset[1] };
      out = out ? { x0: Math.min(out.x0, m.x0), y0: Math.min(out.y0, m.y0), x1: Math.max(out.x1, m.x1), y1: Math.max(out.y1, m.y1) } : m;
    }
  };
  const own = root.attr.transform;
  if (own && !/^\s*translate\(/.test(own)) return null;
  walk(root, own ? ((own.match(/-?\d*\.?\d+/g) ?? []).map(Number).concat([0, 0]).slice(0, 2) as [number, number]) : [0, 0]);
  return failed || !out ? null : out;
}
