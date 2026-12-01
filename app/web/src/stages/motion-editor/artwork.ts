// What the editor knows about the saved artwork: its drawable layers as a readable tree, and how a motion looks on it.
import { formatNumber, keySpan, layerAttributes, sampleNumber, trackPart } from '../../../../shared/src/motion-eval';
import { segmentState } from '../../../../shared/src/motion-segments';
import { viewBoxAt } from '../../../../shared/src/motion-camera';
import type { OpMotion, OpTrack } from '../../../../shared/src/motion-ops';

export interface RigJoint { id: string; target: string; parent?: string; pivot: [number, number]; min?: number; max?: number }
export type LayerKind = 'character' | 'part' | 'background' | 'foreground' | 'environment' | 'layer' | 'shape';
export interface LayerNode { id: string; name: string; tag: string; kind: LayerKind; joint?: RigJoint; children: LayerNode[] }
export interface Artwork {
  root: SVGSVGElement;
  size: [number, number];
  /** The viewBox: left, top, width, height. */
  box: [number, number, number, number];
  tree: LayerNode[];
  nodes: Map<string, LayerNode>;
  parents: Map<string, string | undefined>;
  isWithin: (node: string, ancestor: string) => boolean;
}

const DRAWABLE = new Set('g path rect circle ellipse use polygon polyline line text'.split(' '));
const HIDDEN_CONTAINERS = new Set('defs symbol marker clipPath mask pattern filter linearGradient radialGradient'.split(' '));
const BACKGROUND = /(^|[-_.])(bg|back|background|backdrop|sky)([-_.]|$)|background|backdrop/i;
const FOREGROUND = /(^|[-_.])(fg|front|foreground)([-_.]|$)|foreground/i;
const ENVIRONMENT = /tree|grass|bush|leaf|leaves|cloud|water|wave|fog|rain|snow|smoke|fire|flame|wind|sun|moon|star|ground|river|mountain|hill|rock|environment/i;
const CHARACTER = /character|actor|person|hero|figure|creature|animal/i;

/** "left_upper-arm" → "Left upper arm". The id stays available next to the name. */
export function readableName(id: string): string {
  const words = id.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[-_.:\s]+/).filter(Boolean).join(' ').toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : id;
}

export function readArtwork(markup: string, joints: RigJoint[]): Artwork | null {
  const doc = new DOMParser().parseFromString(markup, 'image/svg+xml');
  const root = doc.documentElement as unknown as SVGSVGElement;
  if (root.tagName !== 'svg' || doc.getElementsByTagName('parsererror').length) return null;
  const box = (root.getAttribute('viewBox') ?? '').split(/[ ,]+/).map(Number);
  if (box.length !== 4 || box.some((v) => !Number.isFinite(v))) return null;
  const nodes = new Map<string, LayerNode>(), parents = new Map<string, string | undefined>();
  const walk = (element: Element, parent: string | undefined, inCharacter: boolean): LayerNode[] => [...element.children].flatMap((child) => {
    const tag = child.localName;
    if (HIDDEN_CONTAINERS.has(tag)) return [];
    const id = child.getAttribute('id');
    if (!id || !DRAWABLE.has(tag)) return walk(child, parent, inCharacter);
    const joint = joints.find((j) => j.target === id);
    const holdsJoints = joints.some((j) => j.target !== id && child.querySelector(`[id="${CSS.escape(j.target)}"]`));
    const kind: LayerKind = !inCharacter && (holdsJoints || CHARACTER.test(id)) ? 'character' : inCharacter && tag === 'g' ? 'part'
      : BACKGROUND.test(id) ? 'background' : FOREGROUND.test(id) ? 'foreground' : ENVIRONMENT.test(id) ? 'environment' : tag === 'g' ? 'layer' : 'shape';
    parents.set(id, parent);
    const node: LayerNode = { id, name: readableName(id), tag, kind, joint, children: [] };
    nodes.set(id, node);
    node.children = walk(child, id, inCharacter || kind === 'character');
    return [node];
  });
  const tree = walk(root, undefined, false);
  const isWithin = (node: string, ancestor: string) => {
    for (let at: string | undefined = node; at !== undefined; at = parents.get(at)) if (at === ancestor) return true;
    return false;
  };
  return { root, size: [box[2], box[3]], box: box as [number, number, number, number], tree, nodes, parents, isWithin };
}

const NUMBERS = /[+-]?(?:\d+(?:\.\d*)?|\.\d+)/g;
/** Preview interpolation of the two non-numeric kinds. The server renders these with its own, equally linear, mix. */
function textValue(track: OpTrack, time: number): string {
  const { a, b, mix } = keySpan(track.keys, time);
  const from = String(a.value), to = String(b.value);
  if (mix === null) return from;
  if (track.property === 'fill' || track.property === 'stroke') {
    const channel = (hex: string, i: number) => Number.parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16);
    return `rgb(${[0, 1, 2].map((i) => Math.round(channel(from, i) + (channel(to, i) - channel(from, i)) * mix)).join(',')})`;
  }
  if (track.property !== 'path') return from;
  const targets = to.match(NUMBERS)?.map(Number) ?? [];
  let i = 0;
  return from.replace(NUMBERS, (n) => { const end = targets[i++] ?? Number(n); return String(formatNumber(Number(n) + (end - Number(n)) * mix)); });
}

const MANAGED = ['transform', 'opacity', 'd', 'fill', 'stroke', 'display', 'visibility'] as const;

/** Poses a copy of the artwork. Only layers that move or were adjusted are touched, so playback stays cheap. */
export function createPoser(svg: SVGSVGElement, size: [number, number]) {
  const elements = new Map<string, SVGGraphicsElement>();
  const drawn = new Map<string, Record<string, string | undefined>>();
  for (const el of svg.querySelectorAll<SVGGraphicsElement>('[id]')) {
    elements.set(el.id, el);
    drawn.set(el.id, Object.fromEntries(MANAGED.map((a) => [a, el.getAttribute(a) ?? undefined])));
  }
  let posed = new Set<string>();
  const canvas = (svg.getAttribute('viewBox') ?? '').split(/[ ,]+/).map(Number) as [number, number, number, number];
  const write = (el: Element, name: string, value: string | undefined) => {
    if (value === undefined) { if (el.hasAttribute(name)) el.removeAttribute(name); }
    else if (el.getAttribute(name) !== value) el.setAttribute(name, value);
  };
  return {
    elements,
    drawn,
    /** With `output` the picture is what the camera shows; otherwise the whole artwork. */
    apply(motion: OpMotion, time: number, dimmed: (id: string) => boolean, output = false) {
      write(svg, 'viewBox', output && motion.view ? viewBoxAt(motion.view, time, canvas) : canvas.join(' '));
      const parts = new Map<string, Record<string, string>>();
      for (const track of motion.tracks) {
        const own = parts.get(track.target) ?? {};
        const numeric = ['translate', 'rotate', 'scale', 'opacity'].includes(track.property);
        own[track.property] = trackPart(track.property, numeric ? sampleNumber(track.keys, time) : textValue(track, time), track.pivot);
        parts.set(track.target, own);
      }
      for (const id of [...Object.keys(motion.layers ?? {}), ...Object.keys(motion.segments ?? {})]) if (!parts.has(id)) parts.set(id, {});
      for (const id of new Set([...posed, ...parts.keys()])) {
        const el = elements.get(id), base = drawn.get(id);
        if (!el || !base) continue;
        const subject = motion.segments?.[id], effect = segmentState(subject, motion.duration, time, size);
        const changes = layerAttributes(base, parts.get(id) ?? {}, motion.layers?.[id], effect && { ...effect, pivot: subject!.pivot });
        for (const name of MANAGED) write(el, name, changes[name] ?? base[name]);
      }
      posed = new Set(parts.keys());
      // Isolating is a view setting of this editor: it fades other layers here and is never saved or rendered.
      for (const [id, el] of elements) el.style.opacity = dimmed(id) ? '0.12' : '';
    },
  };
}
export type Poser = ReturnType<typeof createPoser>;
