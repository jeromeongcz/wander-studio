// Deterministic artwork edits (DET-02): replace a colour, optimize the markup, move or scale a layer. Plain text transformations of
// the stored SVG: no AI, no provider, repeatable. Each returns the new SVG and what it changed; the caller saves it as a new draft
// revision (the artwork must be approved again) and validates it with the normal artwork checks, which also refuse anything unsafe.
import { EngineError } from '../engine.ts';
import { drawingTarget } from './model.ts';
import type { Drawing, DrawingElement } from './model.ts';

const bad: (m: string) => never = (m) => { throw new EngineError('VALIDATION', m); };
const HEX = /^#[0-9a-fA-F]{6}$/;
const rgb = (c: string): [number, number, number] => [0, 2, 4].map((i) => parseInt(c.slice(1 + i, 3 + i), 16)) as [number, number, number];

/** Replace every fill, stroke and stop colour that matches `from` (exactly, or within `tolerance` 0..0.3 of the full colour range) with `to`. */
export function replaceColour(svg: string, from: unknown, to: unknown, tolerance: unknown = 0): { svg: string; replaced: number } {
  if (typeof from !== 'string' || !HEX.test(from) || typeof to !== 'string' || !HEX.test(to)) bad('Colours are written as #RRGGBB.');
  const tol = typeof tolerance === 'number' && tolerance >= 0 && tolerance <= 0.3 ? tolerance : bad('Tolerance is from 0 to 0.3.');
  const f = rgb(from);
  let replaced = 0;
  const out = svg.replace(/((?:fill|stroke|stop-color)\s*[=:]\s*["']?\s*)(#[0-9a-fA-F]{6})\b/g, (m, lead: string, colour: string) => {
    const c = rgb(colour);
    if (Math.hypot(c[0] - f[0], c[1] - f[1], c[2] - f[2]) / Math.sqrt(3 * 255 * 255) > tol + 1e-9) return m;
    replaced++;
    return lead + to.toLowerCase();
  });
  if (!replaced) bad(`${from} is not used in this artwork${tol ? ' (or anything near it)' : ''}.`);
  return { svg: out, replaced };
}

/** Smaller markup with the same picture: comments, metadata and titles dropped, whitespace between tags collapsed, long decimals rounded to 2 places. Ids and structure are untouched. */
export function optimizeSvg(svg: string): { svg: string; bytes_before: number; bytes_after: number; changes: string[] } {
  const changes: string[] = [];
  let s = svg;
  const step = (label: string, next: string) => { if (next !== s) { changes.push(label); s = next; } };
  step('Removed comments.', s.replace(/<!--[\s\S]*?-->/g, ''));
  step('Removed metadata, titles and descriptions.', s.replace(/<(metadata|title|desc)\b[\s\S]*?<\/\1>/g, ''));
  step('Rounded long decimals to 2 places.', s.replace(/\b(d|points|transform|x|y|width|height|cx|cy|r|rx|ry|x1|y1|x2|y2)\s*=\s*("[^"]*"|'[^']*')/g, (_m, name: string, val: string) => `${name}=${val.replace(/-?\d+\.\d{3,}/g, (n) => String(Number(Number(n).toFixed(2))))}`));
  step('Collapsed whitespace between tags.', s.replace(/>\s+</g, '><').replace(/\s{2,}/g, ' ').trim());
  return { svg: s, bytes_before: Buffer.byteLength(svg), bytes_after: Buffer.byteLength(s), changes };
}

const openTag = (svg: string, id: string) => {
  const re = new RegExp(`<g\\b[^>]*\\bid=["']${id.replace(/[^\w-]/g, '')}["'][^>]*>`);
  const m = re.exec(svg);
  if (!m) bad(`There is no group called "${id}" in this artwork.`);
  return { tag: m[0], index: m.index };
};

/** Add a transform to a layer's own group, in front of any it already has. A layer the motion moves cannot be edited this way. */
export function transformLayer(svg: string, target: unknown, op: { dx?: unknown; dy?: unknown; scale?: unknown; about?: unknown }, motionTargets: string[]): { svg: string; applied: string } {
  if (typeof target !== 'string' || !/^[A-Za-z][\w-]{0,79}$/.test(target)) bad('Name the group to edit.');
  if (motionTargets.includes(target)) bad(`${target} is moved by the animation, so its position and size belong to the motion. Edit the motion instead, or choose a layer that has none.`);
  const num = (v: unknown, lo: number, hi: number, what: string) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : bad(`${what} must be a number from ${lo} to ${hi}.`));
  const parts: string[] = [];
  let applied = '';
  if (op.dx !== undefined || op.dy !== undefined) { const dx = num(op.dx ?? 0, -5000, 5000, 'Horizontal move'), dy = num(op.dy ?? 0, -5000, 5000, 'Vertical move'); parts.push(`translate(${dx} ${dy})`); applied = `moved ${dx}, ${dy}`; }
  if (op.scale !== undefined) {
    const k = num(op.scale, 0.1, 10, 'Scale');
    const a = Array.isArray(op.about) && op.about.length === 2 ? [num(op.about[0], -5000, 5000, 'Scale centre'), num(op.about[1], -5000, 5000, 'Scale centre')] : [0, 0];
    parts.push(a[0] || a[1] ? `translate(${a[0]} ${a[1]}) scale(${k}) translate(${-a[0]} ${-a[1]})` : `scale(${k})`);
    applied += `${applied ? ' and ' : ''}scaled ${k}x`;
  }
  if (!parts.length) bad('Choose a move or a scale.');
  const { tag, index } = openTag(svg, target);
  const existing = /\btransform\s*=\s*(["'])([^"']*)\1/.exec(tag);
  const joined = parts.join(' ');
  const next = existing ? tag.replace(existing[0], `transform=${existing[1]}${joined} ${existing[2]}${existing[1]}`) : tag.replace(/<g\b/, `<g transform="${joined}"`);
  return { svg: svg.slice(0, index) + next + svg.slice(index + tag.length), applied };
}

// Structure edits for the layers panel (ME-11). They work on the parsed drawing, so ids and nesting are exact. Anything
// that would change the picture unintentionally, or leave motion or the rig pointing at nothing, is refused.
const PAINTED = new Set('g path rect circle ellipse use polygon polyline line text'.split(' '));
const painted = (node: DrawingElement | string): node is DrawingElement => typeof node !== 'string' && PAINTED.has(node.tag);
const layer = (drawing: Drawing, id: unknown): DrawingElement => (typeof id === 'string' && drawingTarget(drawing, id)) || bad('Choose a drawing layer.');

/** Paint a layer one step, or all the way, forward or backward among its siblings. */
export function reorderLayer(drawing: Drawing, target: unknown, to: unknown): { summary: string } {
  const node = layer(drawing, target), parent = node.parent ?? bad('Choose a drawing layer.');
  const siblings = parent.children.filter(painted);
  const from = siblings.indexOf(node);
  const next = to === 'forward' ? from + 1 : to === 'backward' ? from - 1 : to === 'front' ? siblings.length - 1 : to === 'back' ? 0 : bad('Move a layer forward, backward, to the front or to the back.');
  if (next === from || next < 0 || next >= siblings.length) bad('The layer is already at that end of its group.');
  const anchor = siblings[next];
  parent.children.splice(parent.children.indexOf(node), 1);
  parent.children.splice(parent.children.indexOf(anchor) + (next > from ? 1 : 0), 0, node);
  return { summary: `Moved ${String(target)} ${String(to)}.` };
}

/** Wrap neighbouring layers in a new group. Only neighbours can be grouped, so nothing changes what covers what. */
export function groupLayers(drawing: Drawing, targets: unknown, name: unknown): { summary: string } {
  if (!Array.isArray(targets) || !targets.length || targets.length > 24 || new Set(targets).size !== targets.length) return bad('Choose 1 to 24 layers to group.');
  if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(name) || drawing.ids.has(name)) return bad('Give the group a new name of letters, numbers, - or _, not used elsewhere in the artwork.');
  const nodes = targets.map((t) => layer(drawing, t));
  const parent = nodes[0].parent!;
  if (nodes.some((n) => n.parent !== parent)) return bad('Only layers in the same group can be grouped together.');
  const siblings = parent.children.filter(painted);
  const places = nodes.map((n) => siblings.indexOf(n)).sort((a, b) => a - b);
  if (places.some((p, i) => i && p !== places[i - 1] + 1)) return bad('Grouping layers that are not next to each other would change what covers what. Reorder them first.');
  const ordered = places.map((p) => siblings[p]);
  const group: DrawingElement = { tag: 'g', attr: { id: name }, children: ordered, parent };
  parent.children.splice(parent.children.indexOf(ordered[0]), 0, group);
  for (const n of ordered) { parent.children.splice(parent.children.indexOf(n), 1); n.parent = group; }
  drawing.ids.set(name, group);
  return { summary: `Grouped ${ordered.length} layer${ordered.length === 1 ? '' : 's'} as ${name}.` };
}

/** Remove a plain group, keeping its layers in place. `used` names every id the motion or rig relies on. */
export function ungroupLayer(drawing: Drawing, target: unknown, used: Set<string>): { summary: string } {
  const node = layer(drawing, target), parent = node.parent!;
  const id = target as string;
  if (node.tag !== 'g') return bad('Choose a group to ungroup.');
  if (used.has(id)) return bad(`${id} carries motion, an adjustment or a rig joint. Remove those first, so nothing is left without its layer.`);
  if (Object.keys(node.attr).some((a) => a !== 'id')) return bad(`${id} changes how its layers look (for example a transform or opacity), so removing it would change the picture.`);
  const refers = (el: DrawingElement): boolean => Object.entries(el.attr).some(([k, v]) => (k === 'href' && v === `#${id}`) || v === `url(#${id})`) || el.children.some((c) => typeof c !== 'string' && refers(c));
  if (refers(drawing.root)) return bad(`${id} is referenced elsewhere in the artwork.`);
  const children = node.children.filter((c): c is DrawingElement => typeof c !== 'string');
  if (!children.length) return bad('The group is empty.');
  parent.children.splice(parent.children.indexOf(node), 1, ...children);
  for (const c of children) c.parent = parent;
  drawing.ids.delete(id);
  return { summary: `Ungrouped ${id}.` };
}
