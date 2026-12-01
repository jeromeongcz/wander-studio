// The one evaluation of the saved motion model, shared by the server (preview, inspection, render) and the Motion Editor.
// Pure: no DOM, no Node, no dependencies. Paint and path interpolation differ per host and are passed in or kept there.

/**
 * A person's base placement of one artwork layer, applied outside the artwork's own transform and outside the layer's
 * keyframes. Coordinates are those of the layer's parent. Absent means untouched, so older motion renders unchanged.
 */
export interface LayerEdit {
  x?: number;
  y?: number;
  rotate?: number;
  scale?: [number, number];
  pivot?: [number, number];
  opacity?: number;
  hidden?: boolean;
}

export type Matrix = [number, number, number, number, number, number]; // SVG matrix(a b c d e f)
export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
export const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];
export const applyMatrix = (m: Matrix, p: [number, number]): [number, number] => [m[0] * p[0] + m[2] * p[1] + m[4], m[1] * p[0] + m[3] * p[1] + m[5]];
export function invertMatrix(m: Matrix): Matrix | null {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det, (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det];
}

/** An SVG transform list as a matrix (applied right to left, like the browser does). Null when it cannot be read. */
export function transformMatrix(text: string | undefined): Matrix | null {
  let m = IDENTITY;
  for (const [, fn, raw] of (text ?? '').matchAll(/(\w+)\(([^)]*)\)/g)) {
    const a = raw.trim().split(/[\s,]+/).filter(Boolean).map(Number);
    if (a.some((x) => !Number.isFinite(x))) return null;
    let n: Matrix;
    if (fn === 'translate') n = [1, 0, 0, 1, a[0] ?? 0, a[1] ?? 0];
    else if (fn === 'scale') n = [a[0] ?? 1, 0, 0, a[1] ?? a[0] ?? 1, 0, 0];
    else if (fn === 'rotate') {
      const r = ((a[0] ?? 0) * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r);
      n = [c, s, -s, c, 0, 0];
      if (a.length >= 3) n = multiply(multiply([1, 0, 0, 1, a[1], a[2]], n), [1, 0, 0, 1, -a[1], -a[2]]);
    } else if (fn === 'matrix' && a.length === 6) n = a as Matrix;
    else return null;
    m = multiply(m, n);
  }
  return m;
}

export function easeProgress(ease: string | undefined, t: number): number {
  if (ease === 'easeIn') return t * t;
  if (ease === 'easeOut') return 1 - (1 - t) * (1 - t);
  if (ease === 'smooth') return t * t * (3 - 2 * t);
  return t;
}

/** A custom timing curve: the two control points of a cubic Bézier from (0,0) to (1,1), as in CSS. */
export type Curve = [number, number, number, number];
export function curveProgress([x1, y1, x2, y2]: Curve, t: number): number {
  if (t <= 0 || t >= 1) return t <= 0 ? 0 : 1;
  const at = (a: number, b: number, u: number) => 3 * (1 - u) * (1 - u) * u * a + 3 * (1 - u) * u * u * b + u * u * u;
  let low = 0, high = 1;
  // x grows with u (both x control points are in 0..1), so halving finds the u whose x is t
  for (let i = 0; i < 32; i++) { const mid = (low + high) / 2; if (at(x1, x2, mid) < t) low = mid; else high = mid; }
  return at(y1, y2, (low + high) / 2);
}

/** `curve` shapes the timing into a key; `via` bends the path a position takes into it. Both are optional. */
export interface EvalKey { time: number; value: unknown; ease?: string; curve?: Curve; via?: [number, number] }

/** The two keys around a moment and the eased progress between them. `mix` null means: use `a` as it is. */
export function keySpan<K extends EvalKey>(keys: K[], sec: number): { a: K; b: K; mix: number | null } {
  const i = keys.findIndex((k) => k.time >= sec);
  if (i === 0) return { a: keys[0], b: keys[0], mix: null };
  if (i < 0) return { a: keys.at(-1)!, b: keys.at(-1)!, mix: null };
  const a = keys[i - 1], b = keys[i], f = (sec - a.time) / (b.time - a.time);
  if (b.ease === 'step') return f < 1 ? { a, b, mix: null } : { a: b, b, mix: null };
  return { a, b, mix: b.curve ? curveProgress(b.curve, f) : easeProgress(b.ease, f) };
}

export type NumericValue = number | [number, number];
export function sampleNumber(keys: EvalKey[], sec: number): NumericValue {
  const { a, b, mix } = keySpan(keys, sec);
  if (mix === null) return a.value as NumericValue;
  const lerp = (x: number, y: number) => x + (y - x) * mix;
  const from = a.value as NumericValue, to = b.value as NumericValue;
  if (b.via && Array.isArray(from) && Array.isArray(to)) {
    const bend = (x: number, c: number, y: number) => (1 - mix) * (1 - mix) * x + 2 * (1 - mix) * mix * c + mix * mix * y;
    return [bend(from[0], b.via[0], to[0]), bend(from[1], b.via[1], to[1])];
  }
  return Array.isArray(from) && Array.isArray(to) ? [lerp(from[0], to[0]), lerp(from[1], to[1])] : lerp(from as number, to as number);
}

export const formatNumber = (x: number) => Number(x.toFixed(4));

const NUMBERS = /[+-]?(?:\d+(?:\.\d*)?|\.\d+)/g;
/**
 * The browser preview's mix of the non-numeric kinds (paint, path shape, switches). The renderer uses its animation
 * library for paint and its path reader for shapes; both are linear in the same eased progress, which tests compare.
 */
export function sampleText(property: string, keys: EvalKey[], sec: number): string {
  const { a, b, mix } = keySpan(keys, sec);
  const from = String(a.value), to = String(b.value);
  if (mix === null) return from;
  if (property === 'fill' || property === 'stroke') {
    const channel = (hex: string, i: number) => Number.parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16);
    return `rgb(${[0, 1, 2].map((i) => Math.round(channel(from, i) + (channel(to, i) - channel(from, i)) * mix)).join(',')})`;
  }
  if (property !== 'path') return from;
  const targets = to.match(NUMBERS)?.map(Number) ?? [];
  let i = 0;
  return from.replace(NUMBERS, (n) => { const end = targets[i++] ?? Number(n); return String(formatNumber(Number(n) + (end - Number(n)) * mix)); });
}

/** The attribute text one track contributes at a sampled value. */
export function trackPart(property: string, value: number | [number, number] | string, pivot?: [number, number]): string {
  if (typeof value === 'string') return value;
  if (property === 'opacity') return String(formatNumber(value as number));
  if (typeof value === 'number') return `rotate(${formatNumber(value)} ${(pivot ?? [0, 0]).join(' ')})`;
  if (property === 'translate') return `translate(${value.map(formatNumber).join(' ')})`;
  const p = pivot ?? [0, 0];
  return `translate(${p.join(' ')}) scale(${value.map(formatNumber).join(' ')}) translate(${-p[0]} ${-p[1]})`;
}

export function layerTransform(layer: LayerEdit | undefined): string {
  if (!layer) return '';
  const parts: string[] = [];
  if (layer.x || layer.y) parts.push(`translate(${formatNumber(layer.x ?? 0)} ${formatNumber(layer.y ?? 0)})`);
  const rotate = layer.rotate ?? 0, scale = layer.scale ?? [1, 1];
  if (rotate || scale[0] !== 1 || scale[1] !== 1) {
    const [px, py] = (layer.pivot ?? [0, 0]).map(formatNumber);
    parts.push(`translate(${px} ${py})`);
    if (rotate) parts.push(`rotate(${formatNumber(rotate)})`);
    if (scale[0] !== 1 || scale[1] !== 1) parts.push(`scale(${scale.map(formatNumber).join(' ')})`);
    parts.push(`translate(${-px || 0} ${-py || 0})`);
  }
  return parts.join(' ');
}

/** What Intro, Main Motion and Outro add at one moment. Movement is outermost; turning and resizing happen about the pivot. */
export interface Overlay { x: number; y: number; rotate: number; scale: [number, number]; opacity: number; pivot?: [number, number] }

/** The attributes a layer gets at one moment: its keyframed parts over the drawn attributes, the base placement, then effects. */
export function layerAttributes(drawn: Record<string, string | undefined>, parts: Record<string, string | undefined>, layer?: LayerEdit, effect?: Overlay | null): Record<string, string> {
  const moved = effect && (effect.x || effect.y) ? `translate(${formatNumber(effect.x)} ${formatNumber(effect.y)})` : '';
  const turned = effect ? layerTransform({ rotate: formatNumber(effect.rotate), scale: effect.scale, pivot: effect.pivot }) : '';
  const transform = [moved, layerTransform(layer), drawn.transform, parts.translate, parts.rotate, parts.scale, turned].filter(Boolean).join(' ');
  const fade = (layer?.opacity ?? 1) * (effect?.opacity ?? 1);
  const opacity = layer?.opacity === undefined && (effect?.opacity ?? 1) === 1 ? parts.opacity
    : String(formatNumber(Number(parts.opacity ?? drawn.opacity ?? 1) * fade));
  const out: Record<string, string> = {};
  if (transform) out.transform = transform;
  if (opacity !== undefined) out.opacity = opacity;
  if (parts.path !== undefined) out.d = parts.path;
  if (parts.fill !== undefined) out.fill = parts.fill;
  if (parts.stroke !== undefined) out.stroke = parts.stroke;
  if (parts.visibility !== undefined) { out.display = parts.visibility === 'hidden' ? 'none' : 'inline'; out.visibility = parts.visibility; }
  if (layer?.hidden) { out.display = 'none'; out.visibility = 'hidden'; }
  return out;
}
