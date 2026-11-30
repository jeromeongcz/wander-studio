// Project-wide visual style specification and locking (CON-02). One place describes the look of the whole video: art style,
// palette, shading, outlines, lighting, detail, perspective, depth, gradients, shadows and texture. It is added, in words, to every
// drawing request so scenes start from the same look; and the colours actually used in a scene's SVG can be compared with the palette
// before the person approves it. Fixed rules, no AI. A scene may still choose its own look explicitly; when the spec is locked that
// shows up as a warning, never a silent change. Changing the spec never touches existing or approved work.
import { EngineError } from './engine.ts';

export const STYLE_FIELDS = ['art_style', 'shading', 'outlines', 'lighting', 'detail', 'perspective', 'depth', 'gradients', 'shadows', 'texture'] as const;
export interface StyleSpec { art_style?: string; palette?: string[]; shading?: string; outlines?: string; lighting?: string; detail?: string; perspective?: string; depth?: string; gradients?: string; shadows?: string; texture?: string; locked?: boolean }

const bad = (m: string) => new EngineError('VALIDATION', m);
export function validateStyleSpec(v: unknown): StyleSpec {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw bad('The style specification must be an object.');
  const o = v as Record<string, unknown>;
  const allowed = new Set<string>([...STYLE_FIELDS, 'palette', 'locked']);
  for (const k of Object.keys(o)) if (!allowed.has(k)) throw bad(`Unknown style field "${k}".`);
  const out: StyleSpec = {};
  for (const f of STYLE_FIELDS) {
    if (o[f] === undefined || o[f] === '') continue;
    if (typeof o[f] !== 'string' || (o[f] as string).length > 160) throw bad(`${f.replace('_', ' ')} must be text of at most 160 characters.`);
    out[f] = (o[f] as string).replace(/\s+/g, ' ').trim();
  }
  if (o.palette !== undefined) {
    if (!Array.isArray(o.palette) || o.palette.length > 12 || o.palette.some((c) => typeof c !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(c))) throw bad('The palette is up to 12 colours written as #RRGGBB.');
    out.palette = [...new Set((o.palette as string[]).map((c) => c.toLowerCase()))];
  }
  if (o.locked !== undefined) { if (typeof o.locked !== 'boolean') throw bad('locked must be true or false.'); out.locked = o.locked; }
  return out;
}

/** The spec as plain words for a drawing request. Empty when nothing is set. */
export function specText(spec: StyleSpec | undefined): string {
  if (!spec) return '';
  const parts = STYLE_FIELDS.filter((f) => spec[f]).map((f) => `${f.replace('_', ' ')}: ${spec[f]}`);
  if (spec.palette?.length) parts.unshift(`palette: use mainly ${spec.palette.join(', ')}`);
  return parts.length ? `Project visual style${spec.locked ? ' (locked: keep every scene consistent with it)' : ''}: ${parts.join('; ')}.` : '';
}

const hex = (c: string): [number, number, number] | null => {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(c.trim());
  if (!m) return null;
  const h = m[1].length === 3 ? [...m[1]].map((x) => x + x).join('') : m[1];
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
};

/** Every solid colour an SVG paints with (fill, stroke, stop-color), most-used first. Gradients and references are read through their stops. */
export function svgColours(svg: string): { colour: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const m of svg.matchAll(/(?:fill|stroke|stop-color)\s*[=:]\s*["']?\s*(#[0-9a-fA-F]{3,6})\b/g)) {
    const rgb = hex(m[1]); if (!rgb) continue;
    const key = '#' + rgb.map((v) => v.toString(16).padStart(2, '0')).join('');
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()].map(([colour, count]) => ({ colour, count })).sort((a, b) => b.count - a.count);
}

export interface StyleCheck { checked: boolean; palette_match: number | null; off_palette: string[]; findings: { id: string; severity: 'warn' | 'info'; message: string }[] }
const TOLERANCE = 0.22; // RGB distance as a share of the largest possible one

/** Colours of a picture's pixels (a small decoded copy: 3 bytes per pixel), grouped so near-identical shades count together. */
export function pixelColours(rgb: Uint8Array): { colour: string; count: number }[] {
  const counts = new Map<string, number>();
  for (let i = 0; i + 2 < rgb.length; i += 3) { const q = [rgb[i], rgb[i + 1], rgb[i + 2]].map((v) => Math.min(255, Math.round(v / 16) * 16)); const k = '#' + q.map((v) => v.toString(16).padStart(2, '0')).join(''); counts.set(k, (counts.get(k) ?? 0) + 1); }
  return [...counts.entries()].map(([colour, count]) => ({ colour, count })).sort((a, b) => b.count - a.count);
}

/** How much of a scene's painted colour sits within reach of the project palette. Black, white and greys are always allowed (outlines, highlights). */
export function checkAgainstSpec(used: { colour: string; count: number }[], spec: StyleSpec | undefined, sceneLook?: string): StyleCheck {
  const out: StyleCheck = { checked: false, palette_match: null, off_palette: [], findings: [] };
  if (!spec) return out;
  if (spec.locked && sceneLook && spec.art_style && sceneLook.trim().toLowerCase() !== spec.art_style.toLowerCase()) out.findings.push({ id: 'style-override', severity: 'warn', message: `This scene asks for the look "${sceneLook}" but the locked project style is "${spec.art_style}".` });
  const palette = (spec.palette ?? []).map(hex).filter((c): c is [number, number, number] => !!c);
  if (!palette.length) return { ...out, checked: out.findings.length > 0 };
  const neutral = (c: [number, number, number]) => Math.max(...c) - Math.min(...c) < 24;
  const considered = used.filter((u) => !neutral(hex(u.colour)!));
  if (!considered.length) return { ...out, checked: true, palette_match: 1 };
  const dist = (a: [number, number, number], b: [number, number, number]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) / Math.sqrt(3 * 255 * 255);
  let within = 0, total = 0;
  for (const u of considered) {
    const near = Math.min(...palette.map((p) => dist(hex(u.colour)!, p)));
    total += u.count;
    if (near <= TOLERANCE) within += u.count; else out.off_palette.push(u.colour);
  }
  out.checked = true;
  out.palette_match = Number((within / total).toFixed(2));
  out.off_palette = out.off_palette.slice(0, 6);
  if (out.palette_match < 0.6) out.findings.push({ id: 'palette-drift', severity: 'warn', message: `Only ${Math.round(out.palette_match * 100)}% of this scene's colour is near the project palette. Colours furthest from it: ${out.off_palette.join(', ')}.` });
  else if (out.palette_match < 0.85) out.findings.push({ id: 'palette-loose', severity: 'info', message: `${Math.round(out.palette_match * 100)}% of this scene's colour is near the project palette; some colours stray from it (${out.off_palette.join(', ')}).` });
  return out;
}
