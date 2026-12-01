import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { applyMatrix, invertMatrix, sampleNumber } from '../../../../shared/src/motion-eval';
import { motionProtection, trackLock, valueAt } from '../../../../shared/src/motion-ops';
import type { EditorOp, OpMotion } from '../../../../shared/src/motion-ops';
import { createPoser } from './artwork';
import type { Artwork, Poser } from './artwork';
import { shotAt, shotBox } from '../../../../shared/src/motion-camera';
import type { Shot } from '../../../../shared/src/motion-camera';
import { frameOf, moveOps, pivotOf, repivot, rotateOps, scaleOps, toMatrix, translateSpace } from './gestures';
import type { Context, EditMode, Frame, Point } from './gestures';

export interface StageView { zoom: number; x: number; y: number }
export interface Guides { safe: boolean; align: boolean; grid: boolean; paths: boolean; snap: boolean; boxes: boolean; onion: boolean; ends: boolean; trail: boolean }
export const PRESET_DRAG = 'application/x-wander-motion-preset';

interface Outline { id: string; corners: Point[] }
interface Overlay {
  outlines: Outline[];
  frame: Point[];
  safe: Point[][];
  grid: [Point, Point][];
  handles?: { corners: Point[]; rotate: Point; top: Point; pivot: Point };
  path?: { points: string; keys: { time: number; at: Point; editable: boolean }[]; bends: { time: number; at: Point }[]; start: Point; end: Point };
  joints: { id: string; target: string; at: Point }[];
  bones: [Point, Point][];
  limit?: string;
  boxes: Point[][];
  shot?: { corners: Point[]; centre: Point; path: Point[] };
  trail?: string;
}
type Gesture =
  | { kind: 'move'; start: Point; frames: Frame[]; centre: Point; moved: boolean; pick: string | null; additive: boolean }
  | { kind: 'scale'; start: Point; frame: Frame; origin: Point }
  | { kind: 'rotate'; start: Point; frame: Frame; origin: Point; joint?: Point; last: number; total: number }
  | { kind: 'pivot'; frame: Frame }
  | { kind: 'path'; start: Point; frame: Frame; time: number; value: Point }
  | { kind: 'bend'; start: Point; frame: Frame; time: number; value: Point; middle: Point; ends: [Point, Point] }
  | { kind: 'camera'; start: Point; shot: Shot; centre: Point; zoom: boolean }
  | { kind: 'pinch-scale'; frame: Frame; distance: number }
  | { kind: 'pan'; start: Point; view: StageView; deselect: boolean };

const SNAP_PX = 7;
const polygon = (points: Point[]) => points.map((p) => p.join(',')).join(' ');

export function Stage({ readOnly, bones, output, camera, onShot, centreRef, artwork, motion, time, selection, locked, isolated, advanced, mode, panning, view, guides, onView, onSelect, onLive, onCommit, onDropPreset, pivotRef }: {
  artwork: Artwork; motion: OpMotion; time: number; selection: string[]; locked: Set<string>; isolated: Set<string> | null; advanced: boolean;
  mode: EditMode; panning: boolean; view: StageView; guides: Guides;
  onView: (view: StageView) => void; onSelect: (ids: string[]) => void; onLive: (ops: EditorOp[] | null) => void; onCommit: (ops: EditorOp[]) => void;
  onDropPreset: (preset: string, target: string) => void;
  /** Filled by the stage: where a layer would turn from, which only the drawn preview can measure. */
  pivotRef: { current: ((id: string) => Point | null) | null };
  /** Filled by the stage: a layer's middle in its own coordinates (or its rig pivot), which effects turn about. */
  centreRef: { current: ((id: string) => Point | null) | null };
  /** Showing another revision: the picture can be moved around but nothing in it. */
  readOnly: boolean;
  /** Show the rig's bones and the selected joint's limits. */
  bones: boolean;
  /** Show what the camera renders instead of the whole artwork. */
  output: boolean;
  /** Show the camera frame as something to drag. */
  camera: boolean; onShot: (shot: Shot) => void;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const poser = useRef<Poser | null>(null);
  const ghostHosts = useRef<(HTMLDivElement | null)[]>([]);
  const ghosts = useRef(new Map<HTMLDivElement, { artwork: Artwork; svg: SVGSVGElement; poser: Poser }>());
  const probe = useRef<HTMLDivElement>(null);
  const shotLive = useRef<Shot | null>(null);
  const svg = useRef<SVGSVGElement | null>(null);
  const [mounted, setMounted] = useState(0);
  const [size, setSize] = useState<Point>([0, 0]);
  const [overlay, setOverlay] = useState<Overlay>();
  const [lines, setLines] = useState<[Point, Point][]>([]);
  const gesture = useRef<Gesture | null>(null);
  const pendingOps = useRef<EditorOp[]>([]);
  const frameRequest = useRef(0);
  const touches = useRef(new Map<number, Point>());
  const pinch = useRef<{ distance: number; middle: Point; view: StageView } | null>(null);
  /** A pinch that resized a layer has ended, but a finger is still down. */
  const spent = useRef(false);

  // The artwork is drawn inside a shadow root so its ids and styles cannot collide with the app's own.
  useLayoutEffect(() => {
    const root = host.current!.shadowRoot ?? host.current!.attachShadow({ mode: 'open' });
    const copy = document.importNode(artwork.root, true) as SVGSVGElement;
    copy.setAttribute('width', '100%');
    copy.setAttribute('height', '100%');
    copy.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    copy.style.display = 'block';
    copy.style.overflow = 'visible';
    root.replaceChildren(copy);
    svg.current = copy;
    poser.current = createPoser(copy, artwork.size);
    setMounted((n) => n + 1);
  }, [artwork]);

  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setSize([entry.contentRect.width, entry.contentRect.height]));
    observer.observe(viewport.current!);
    return () => observer.disconnect();
  }, []);

  /** A faded copy of the artwork showing only the selection at another moment. Editor-only; never saved or rendered. */
  const ghost = (host_: HTMLDivElement) => {
    let found = ghosts.current.get(host_);
    if (found?.artwork !== artwork) {
      const root = host_.shadowRoot ?? host_.attachShadow({ mode: 'open' });
      const copy = document.importNode(artwork.root, true) as SVGSVGElement;
      copy.setAttribute('width', '100%'); copy.setAttribute('height', '100%'); copy.setAttribute('preserveAspectRatio', 'xMidYMid meet');
      copy.style.display = 'block'; copy.style.overflow = output ? 'hidden' : 'visible';
      root.replaceChildren(copy);
      found = { artwork, svg: copy, poser: createPoser(copy, artwork.size) };
      ghosts.current.set(host_, found);
    }
    return found;
  };
  const ghostTimes = (): number[] => [
    ...(guides.onion ? [-0.4, -0.2, 0.2, 0.4].map((d) => time + d).filter((t) => t >= 0 && t <= motion.duration) : []),
    ...(guides.ends ? [0, motion.duration] : []),
  ];

  const [width, height] = artwork.size;
  const fit = Math.max(0.01, Math.min((size[0] - 32) / width, (size[1] - 32) / height));
  const canvas = { width: width * fit * view.zoom, height: height * fit * view.zoom };
  const origin = { left: (size[0] - canvas.width) / 2 + view.x, top: (size[1] - canvas.height) / 2 + view.y };
  const protection = useMemo(() => motionProtection(motion.tracks, artwork.isWithin), [motion.tracks, artwork]);
  const isLocked = useCallback((id: string) => [...locked].some((l) => artwork.isWithin(id, l)), [locked, artwork]);
  const context = (): Context => ({ motion, time, mode, poser: poser.current!, artwork });

  pivotRef.current = (id) => {
    const f = poser.current ? frameOf(context(), id) : null;
    return f ? pivotOf({ ...context(), mode: 'base' }, f, 'rotate', artwork.nodes.get(id)?.joint?.pivot).local : null;
  };

  centreRef.current = (id) => {
    const joint = artwork.nodes.get(id)?.joint;
    if (joint) return joint.pivot;
    const box = poser.current?.elements.get(id)?.getBBox();
    return box ? [Math.round((box.x + box.width / 2) * 100) / 100, Math.round((box.y + box.height / 2) * 100) / 100] : null;
  };

  /** Client coordinates to overlay coordinates. */
  const local = (p: Point): Point => { const r = viewport.current!.getBoundingClientRect(); return [p[0] - r.left, p[1] - r.top]; };
  const corners = (id: string): Point[] | null => {
    const el = poser.current?.elements.get(id);
    const m = el?.getScreenCTM();
    if (!el || !m || el.closest('[display="none"]')) return null;
    const b = el.getBBox();
    return ([[b.x, b.y], [b.x + b.width, b.y], [b.x + b.width, b.y + b.height], [b.x, b.y + b.height]] as Point[]).map((p) => local(applyMatrix(toMatrix(m), p)));
  };

  useLayoutEffect(() => {
    const p = poser.current, root = svg.current;
    if (!p || !root) return;
    const faded = (id: string) => !!isolated && ![...isolated].some((k) => artwork.isWithin(id, k) || artwork.isWithin(k, id));
    root.style.overflow = output ? 'hidden' : 'visible';
    // the trail follows the selection's centre through the clip, measured on a hidden copy of the real frames
    let trail: string | undefined;
    if (guides.trail && selection.length === 1 && probe.current) {
      const g = ghost(probe.current), points: Point[] = [];
      for (let i = 0; i <= 40; i++) {
        g.poser.apply(motion, (motion.duration * i) / 40, () => false, false);
        const el = g.poser.elements.get(selection[0]);
        // positions are taken in artwork coordinates and then shown through the main picture
        const own = el?.getScreenCTM(), base = g.svg.getScreenCTM();
        if (!el || !own || !base) continue;
        const b = el.getBBox(), m = base.inverse().multiply(own);
        points.push(applyMatrix(toMatrix(m), [b.x + b.width / 2, b.y + b.height / 2]));
      }
      p.apply(motion, time, faded, output);
      const to = toMatrix(root.getScreenCTM());
      trail = polygon(points.map((q) => local(applyMatrix(to, q))));
    }
    p.apply(motion, time, faded, output);
    const times = ghostTimes();
    ghostHosts.current.forEach((h, i) => {
      if (!h) return;
      const t = times[i];
      h.hidden = t === undefined || !selection.length;
      if (h.hidden) return;
      const g = ghost(h);
      g.poser.apply(motion, t, () => false, output);
      g.svg.style.overflow = output ? 'hidden' : 'visible';
      g.svg.style.visibility = 'hidden';
      for (const [id, el] of g.poser.elements) if (artwork.nodes.has(id)) el.style.visibility = selection.includes(id) ? 'visible' : '';
    });
    const screen = toMatrix(root.getScreenCTM());
    const box = root.viewBox.baseVal;
    const point = (x: number, y: number) => local(applyMatrix(screen, [box.x + x * box.width, box.y + y * box.height]));
    const rect = (inset: number) => [point(inset, inset), point(1 - inset, inset), point(1 - inset, 1 - inset), point(inset, 1 - inset)];
    const next: Overlay = {
      outlines: selection.flatMap((id) => { const c = corners(id); return c ? [{ id, corners: c }] : []; }),
      frame: rect(0), safe: guides.safe ? [rect(0.05), rect(0.1)] : [], grid: [], joints: [], bones: [], trail,
      boxes: guides.boxes ? artwork.tree.flatMap((n) => { const c = corners(n.id); return c ? [c] : []; }) : [],
    };
    if (!output && (camera || motion.view)) {
      // the camera's window on the whole artwork, and the route its centre takes
      const at = (x: number, y: number) => local(applyMatrix(screen, [x, y]));
      const w = shotBox(shotAt(motion.view, time, artwork.box), artwork.box);
      next.shot = { corners: [at(w.x0, w.y0), at(w.x1, w.y0), at(w.x1, w.y1), at(w.x0, w.y1)], centre: at((w.x0 + w.x1) / 2, (w.y0 + w.y1) / 2), path: (motion.view?.keys ?? []).map((k) => at(k.x, k.y)) };
    }
    if (guides.grid) for (let i = 1; i < 12; i++) next.grid.push([point(i / 12, 0), point(i / 12, 1)], [point(0, i / 12), point(1, i / 12)]);
    const single = !camera && !readOnly && selection.length === 1 && next.outlines.length === 1 && !isLocked(selection[0]) ? selection[0] : null;
    const f = single ? frameOf(context(), single) : null;
    if (f) {
      const c = next.outlines[0].corners;
      const top: Point = [(c[0][0] + c[1][0]) / 2, (c[0][1] + c[1][1]) / 2];
      const bottom: Point = [(c[2][0] + c[3][0]) / 2, (c[2][1] + c[3][1]) / 2];
      const length = Math.hypot(top[0] - bottom[0], top[1] - bottom[1]) || 1;
      const rotate: Point = [top[0] + ((top[0] - bottom[0]) / length) * 28, top[1] + ((top[1] - bottom[1]) / length) * 28];
      next.handles = { corners: c, rotate, top, pivot: local(pivotOf(context(), f, 'rotate').screen) };
      const track = motion.tracks.find((t) => t.target === single && t.property === 'translate');
      if (track && guides.paths) {
        // Where the layer's centre travels: every point uses the same parent, placement and drawn transform.
        const here = sampleNumber(track.keys, time) as Point;
        const now = applyMatrix(f.own, f.centre);
        const space = translateSpace(context(), f);
        const at = (t: number): Point => {
          const v = sampleNumber(track.keys, t) as Point;
          const d = applyMatrix(space, [v[0] - here[0], v[1] - here[1]]);
          return local([now[0] + d[0], now[1] + d[1]]);
        };
        const editable = mode === 'key' && !trackLock(track, protection);
        const samples = Array.from({ length: 61 }, (_, i) => at((motion.duration * i) / 60));
        // a handle on each stretch of the path bends it
        const bends = !editable ? [] : track.keys.slice(1).flatMap((k, i) => {
          const a = track.keys[i].value as Point, b = k.value as Point;
          if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 1 && !k.via) return [];
          const v = k.via ? [(a[0] + 2 * k.via[0] + b[0]) / 4, (a[1] + 2 * k.via[1] + b[1]) / 4] : [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
          const d = applyMatrix(space, [v[0] - here[0], v[1] - here[1]]);
          return [{ time: k.time, at: local([now[0] + d[0], now[1] + d[1]]) }];
        });
        next.path = { points: polygon(samples), keys: track.keys.map((k) => ({ time: k.time, at: at(k.time), editable })), bends, start: samples[0], end: samples[60] };
      }
    }
    if ((advanced || bones) && !readOnly) {
      for (const node of artwork.nodes.values()) {
        if (!node.joint || isLocked(node.id)) continue;
        const jf = frameOf(context(), node.id);
        if (!jf) continue;
        const at = local(pivotOf({ ...context(), mode: 'key' }, jf, 'rotate', node.joint.pivot).screen);
        next.joints.push({ id: node.joint.id, target: node.id, at });
        const joint = node.joint;
        if (bones && selection.length === 1 && selection[0] === node.id && (joint.min !== undefined || joint.max !== undefined)) {
          // the fan the limb may swing through, measured from where it points now
          const centre = local(applyMatrix(jf.own, jf.centre)), now = (valueAt(motion, node.id, 'rotate', time) as number) + (motion.layers?.[node.id]?.rotate ?? 0);
          const heading = Math.atan2(centre[1] - at[1], centre[0] - at[0]), from = joint.min ?? -180, to = Math.min(joint.max ?? 180, from + 359);
          const fan = Array.from({ length: 25 }, (_, i): Point => { const a = heading + ((from + ((to - from) * i) / 24 - now) * Math.PI) / 180; return [at[0] + Math.cos(a) * 46, at[1] + Math.sin(a) * 46]; });
          next.limit = polygon([at, ...fan]);
        }
      }
      if (bones) next.bones = next.joints.flatMap((j) => {
        const parent = artwork.nodes.get(j.target)!.joint!.parent, to = next.joints.find((x) => x.id === parent);
        return to ? [[to.at, j.at] as [Point, Point]] : [];
      });
    }
    setOverlay(next);
  }, [mounted, motion, time, selection, isolated, locked, advanced, mode, view, guides, size, output, camera, bones, readOnly]);

  useEffect(() => {
    const el = viewport.current!;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      if (!e.ctrlKey && !e.metaKey) { onView({ ...view, x: view.x - e.deltaX, y: view.y - e.deltaY }); return; }
      const zoom = Math.min(8, Math.max(0.25, view.zoom * Math.exp(-e.deltaY * 0.005)));
      const r = el.getBoundingClientRect(), cx = e.clientX - r.left - size[0] / 2, cy = e.clientY - r.top - size[1] / 2, k = zoom / view.zoom;
      onView({ zoom, x: cx - (cx - view.x) * k, y: cy - (cy - view.y) * k });
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, [view, size, onView]);

  /** The layers under a point, outermost first. */
  const chainAt = (e: { nativeEvent: Event }): string[] => {
    const chain: string[] = [];
    for (const node of e.nativeEvent.composedPath()) {
      if (node === svg.current) return chain;
      const id = (node as Element).id;
      if (id && artwork.nodes.has(id)) chain.unshift(id);
    }
    return [];
  };
  const choose = (chain: string[], deep: boolean): string | null => {
    const held = chain.find((id) => selection.includes(id));
    const id = deep || advanced ? chain.at(-1) : held ?? chain[0];
    return id && !isLocked(id) ? id : null;
  };

  const begin = (e: ReactPointerEvent) => {
    if (e.button > 1) return;
    viewport.current!.setPointerCapture(e.pointerId);
    viewport.current!.focus({ preventScroll: true });
    const at: Point = [e.clientX, e.clientY];
    touches.current.set(e.pointerId, at);
    if (touches.current.size === 2) { // two fingers: resize the selected layer when both are on it, else zoom and pan
      const [a, b] = [...touches.current.values()];
      const distance = Math.hypot(a[0] - b[0], a[1] - b[1]) || 1;
      gesture.current = null; pendingOps.current = []; onLive(null); setLines([]);
      const on = !camera && !readOnly && !panning && selection.length === 1 && !isLocked(selection[0]) ? corners(selection[0]) : null;
      const inside = (p: Point) => { const [x, y] = local(p); return !!on && x >= Math.min(...on.map((c) => c[0])) && x <= Math.max(...on.map((c) => c[0])) && y >= Math.min(...on.map((c) => c[1])) && y <= Math.max(...on.map((c) => c[1])); };
      const frame = inside(a) && inside(b) ? frameOf(context(), selection[0]) : null;
      if (frame) gesture.current = { kind: 'pinch-scale', frame, distance };
      else pinch.current = { distance, middle: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], view };
      return;
    }
    if (spent.current) return;
    const handle = readOnly ? null : (e.nativeEvent.target as Element).closest?.('[data-handle]') as SVGElement | null;
    const single = selection.length === 1 ? frameOf(context(), selection[0]) : null;
    if (handle && !panning) {
      const kind = handle.dataset.handle!;
      if (kind === 'camera-move' || kind === 'camera-zoom') {
        const shot = shotAt(motion.view, time, artwork.box);
        gesture.current = { kind: 'camera', start: at, shot, centre: overlay!.shot!.centre, zoom: kind === 'camera-zoom' };
        return;
      }
      if (kind === 'joint') {
        const target = handle.dataset.target!;
        const frame = frameOf(context(), target), joint = artwork.nodes.get(target)?.joint;
        if (!frame || !joint) return;
        onSelect([target]);
        const origin_ = pivotOf({ ...context(), mode: 'key' }, frame, 'rotate', joint.pivot).screen;
        // The handle sits on the pivot, so the limb is aimed: it swings from where it points now to where the pointer goes.
        const aim = applyMatrix(frame.own, frame.centre);
        gesture.current = { kind: 'rotate', start: at, frame, origin: origin_, joint: joint.pivot, last: Math.atan2(aim[1] - origin_[1], aim[0] - origin_[0]), total: 0 };
        return;
      }
      if (!single) return;
      if (kind === 'scale') gesture.current = { kind: 'scale', start: at, frame: single, origin: pivotOf(context(), single, 'scale').screen };
      else if (kind === 'rotate') {
        const origin_ = pivotOf(context(), single, 'rotate').screen;
        gesture.current = { kind: 'rotate', start: at, frame: single, origin: origin_, last: Math.atan2(at[1] - origin_[1], at[0] - origin_[0]), total: 0 };
      } else if (kind === 'pivot') gesture.current = { kind: 'pivot', frame: single };
      else if (kind === 'bend') {
        const t = Number(handle.dataset.time);
        const track = motion.tracks.find((x) => x.target === single.id && x.property === 'translate');
        const i = track?.keys.findIndex((k) => k.time === t) ?? -1;
        if (!track || i < 1) return;
        const a = track.keys[i - 1].value as Point, key = track.keys[i], b = key.value as Point;
        const middle: Point = key.via ? [(a[0] + 2 * key.via[0] + b[0]) / 4, (a[1] + 2 * key.via[1] + b[1]) / 4] : [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
        gesture.current = { kind: 'bend', start: at, frame: single, time: t, value: b, middle, ends: [a, b] };
      } else if (kind === 'path') {
        const t = Number(handle.dataset.time);
        const track = motion.tracks.find((x) => x.target === single.id && x.property === 'translate');
        if (track) gesture.current = { kind: 'path', start: at, frame: single, time: t, value: sampleNumber(track.keys, t) as Point };
      }
      return;
    }
    // while the camera is being edited the preview only pans, so a drag cannot move a subject by mistake
    const chain = panning || camera || readOnly || e.button === 1 ? [] : chainAt(e);
    const additive = e.shiftKey || e.metaKey || e.ctrlKey;
    const picked = chain.length ? choose(chain, e.altKey) : null;
    if (!picked) { gesture.current = { kind: 'pan', start: at, view, deselect: !panning && !camera && !readOnly && !chain.length }; return; }
    const held = selection.includes(picked);
    const ids = additive ? (held ? selection : [...selection, picked]) : held ? selection : [picked];
    if (ids !== selection) onSelect(ids);
    // A background is easy to catch by accident, so it must be selected before it can be dragged.
    // On touch, a finger often means to look around, so a layer must be selected before it can be dragged.
    const movable = held || (e.pointerType !== 'touch' && artwork.nodes.get(picked)?.kind !== 'background');
    // a layer inside another selected layer already moves with it
    const frames = !movable ? [] : ids.filter((id) => !isLocked(id) && !ids.some((o) => o !== id && artwork.isWithin(id, o))).flatMap((id) => frameOf(context(), id) ?? []);
    const c = frames.flatMap((f) => corners(f.id) ?? []);
    const centre: Point = c.length ? [(Math.min(...c.map((p) => p[0])) + Math.max(...c.map((p) => p[0]))) / 2, (Math.min(...c.map((p) => p[1])) + Math.max(...c.map((p) => p[1]))) / 2] : local(at);
    gesture.current = { kind: 'move', start: at, frames, centre, moved: false, pick: held ? picked : null, additive };
  };

  const live = (ops: EditorOp[]) => {
    pendingOps.current = ops;
    if (!frameRequest.current) frameRequest.current = requestAnimationFrame(() => { frameRequest.current = 0; if (gesture.current) onLive(pendingOps.current); });
  };

  const drag = (e: ReactPointerEvent) => {
    if (!touches.current.has(e.pointerId)) return;
    const at: Point = [e.clientX, e.clientY];
    touches.current.set(e.pointerId, at);
    if (pinch.current) {
      const [a, b] = [...touches.current.values()];
      if (b) {
        const from = pinch.current;
        onView({ zoom: Math.min(8, Math.max(0.25, from.view.zoom * (Math.hypot(a[0] - b[0], a[1] - b[1]) / from.distance))), x: from.view.x + (a[0] + b[0]) / 2 - from.middle[0], y: from.view.y + (a[1] + b[1]) / 2 - from.middle[1] });
      }
      return;
    }
    const g = gesture.current;
    if (!g) return;
    if (g.kind === 'pinch-scale') {
      const [a, b] = [...touches.current.values()];
      if (b) live(scaleOps(context(), g.frame, Math.hypot(a[0] - b[0], a[1] - b[1]) / g.distance));
    } else if (g.kind === 'camera') {
      const inverse = invertMatrix(toMatrix(svg.current!.getScreenCTM()));
      if (!inverse) return;
      let shot = g.shot;
      if (g.zoom) {
        const before = Math.hypot(local(g.start)[0] - g.centre[0], local(g.start)[1] - g.centre[1]), now = Math.hypot(local(at)[0] - g.centre[0], local(at)[1] - g.centre[1]);
        if (before > 2 && now > 2) shot = { ...shot, zoom: Math.min(8, Math.max(0.25, shot.zoom * (before / now))) };
      } else {
        const a = applyMatrix(inverse, g.start), b = applyMatrix(inverse, at);
        shot = { ...shot, x: shot.x + b[0] - a[0], y: shot.y + b[1] - a[1] };
      }
      shotLive.current = shot;
      live([{ op: 'view-key', time, x: shot.x, y: shot.y, zoom: shot.zoom, start: g.shot }]);
    } else if (g.kind === 'pan') {
      if (Math.hypot(at[0] - g.start[0], at[1] - g.start[1]) > 3) g.deselect = false;
      onView({ ...g.view, x: g.view.x + at[0] - g.start[0], y: g.view.y + at[1] - g.start[1] });
    } else if (g.kind === 'move') {
      let d: Point = [at[0] - g.start[0], at[1] - g.start[1]];
      if (!g.moved && Math.hypot(...d) < 4) return;
      g.moved = true;
      const drawn: [Point, Point][] = [];
      if (guides.snap && overlay && !e.altKey) {
        const [tl, , br] = overlay.frame;
        const next: Point = [g.centre[0] + d[0], g.centre[1] + d[1]];
        for (const axis of [0, 1] as const) {
          const span = br[axis] - tl[axis];
          const stops = guides.grid ? Array.from({ length: 13 }, (_, i) => i / 12) : [0, 0.5, 1, 1 / 3, 2 / 3];
          const near = stops.map((s) => tl[axis] + span * s).find((v) => Math.abs(v - next[axis]) < SNAP_PX);
          if (near === undefined) continue;
          d = [...d] as Point; d[axis] += near - next[axis];
          if (guides.align) drawn.push(axis === 0 ? [[near, tl[1]], [near, br[1]]] : [[tl[0], near], [br[0], near]]);
        }
      }
      setLines(drawn);
      live(moveOps(context(), g.frames, d));
    } else if (g.kind === 'scale') {
      const before = Math.hypot(g.start[0] - g.origin[0], g.start[1] - g.origin[1]);
      if (before > 2) live(scaleOps(context(), g.frame, Math.hypot(at[0] - g.origin[0], at[1] - g.origin[1]) / before));
    } else if (g.kind === 'rotate') {
      if (g.joint && Math.hypot(at[0] - g.origin[0], at[1] - g.origin[1]) < 14) return;
      const angle = Math.atan2(at[1] - g.origin[1], at[0] - g.origin[0]);
      let step = angle - g.last;
      step -= Math.round(step / (2 * Math.PI)) * 2 * Math.PI;
      g.last = angle; g.total += (step * 180) / Math.PI;
      if (Math.abs(g.total) > 0.3) live(rotateOps(context(), g.frame, g.total, g.joint, guides.snap && !e.altKey));
    } else if (g.kind === 'pivot') {
      const inverse = invertMatrix(g.frame.parent);
      if (!inverse) return;
      const p = applyMatrix(inverse, at);
      live([{ op: 'layer', target: g.frame.id, set: repivot(g.frame.layer, [p[0] - (g.frame.layer.x ?? 0), p[1] - (g.frame.layer.y ?? 0)]) }]);
    } else if (g.kind === 'bend') {
      const inverse = invertMatrix(translateSpace(context(), g.frame));
      if (!inverse) return;
      const d = applyMatrix(inverse, [at[0] - g.start[0], at[1] - g.start[1]]);
      const middle: Point = [g.middle[0] + d[0], g.middle[1] + d[1]];
      // the curve passes through the dragged middle: its control point is twice as far from the straight line
      const via: Point = [Math.round((2 * middle[0] - (g.ends[0][0] + g.ends[1][0]) / 2) * 100) / 100, Math.round((2 * middle[1] - (g.ends[0][1] + g.ends[1][1]) / 2) * 100) / 100];
      live([{ op: 'key', target: g.frame.id, property: 'translate', time: g.time, value: g.value, via }]);
    } else if (g.kind === 'path') {
      const inverse = invertMatrix(translateSpace(context(), g.frame));
      if (!inverse) return;
      const d = applyMatrix(inverse, [at[0] - g.start[0], at[1] - g.start[1]]);
      live([{ op: 'key', target: g.frame.id, property: 'translate', time: g.time, value: [Math.round((g.value[0] + d[0]) * 100) / 100, Math.round((g.value[1] + d[1]) * 100) / 100] }]);
    }
  };

  const end = (e: ReactPointerEvent, cancelled = false) => {
    if (!touches.current.delete(e.pointerId)) return;
    if (spent.current) { if (!touches.current.size) spent.current = false; return; }
    if (pinch.current) { if (!touches.current.size) pinch.current = null; else spent.current = true; if (spent.current) pinch.current = null; return; }
    if (gesture.current?.kind === 'pinch-scale' && touches.current.size) spent.current = true;
    const g = gesture.current, ops = pendingOps.current;
    gesture.current = null; pendingOps.current = [];
    cancelAnimationFrame(frameRequest.current); frameRequest.current = 0;
    setLines([]);
    onLive(null);
    if (!g || cancelled) return;
    if (g.kind === 'camera') { const shot = shotLive.current; shotLive.current = null; if (shot) onShot(shot); return; }
    if (g.kind === 'pan') { if (g.deselect) onSelect([]); return; }
    if (g.kind === 'move' && !g.moved) { if (g.pick && g.additive) onSelect(selection.filter((id) => id !== g.pick)); return; }
    if (ops.length) onCommit(ops);
  };

  const handles = overlay?.handles;
  const canPivot = mode === 'base';
  return (
    <div ref={viewport} className={`me-stage${panning ? ' me-panning' : ''}`} tabIndex={0} aria-label="Motion preview. Select a layer to move, resize or turn it. Arrow keys move the selection."
      onPointerDown={begin} onPointerMove={drag} onPointerUp={(e) => end(e)} onPointerCancel={(e) => end(e, true)} onLostPointerCapture={(e) => end(e, true)}
      onDoubleClick={(e) => {
        const chain = chainAt(e), held = chain.findIndex((id) => selection.includes(id));
        const next = chain[Math.min(chain.length - 1, held + 1)];
        if (next && !isLocked(next)) onSelect([next]);
      }}
      onDragOver={(e) => { if (e.dataTransfer.types.includes(PRESET_DRAG)) e.preventDefault(); }}
      onDrop={(e) => {
        const preset = e.dataTransfer.getData(PRESET_DRAG);
        const target = preset ? choose(chainAt(e), false) : null;
        if (preset && target) { e.preventDefault(); onDropPreset(preset, target); }
      }}>
      {[0, 1, 2, 3, 4, 5].map((i) => <div key={i} ref={(el) => { ghostHosts.current[i] = el; }} className="me-ghost" hidden style={{ ...canvas, ...origin }} />)}
      <div ref={probe} className="me-probe" style={{ ...canvas, ...origin }} />
      <div ref={host} className="me-canvas" style={{ ...canvas, ...origin }} />
      {overlay && <svg className="me-overlay" aria-hidden="true">
        {overlay.grid.map(([a, b], i) => <line key={i} className="me-grid" x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} />)}
        <polygon className="me-camera" points={polygon(overlay.frame)} />
        {overlay.safe.map((s, i) => <polygon key={i} className="me-safe" points={polygon(s)} />)}
        {lines.map(([a, b], i) => <line key={i} className="me-guide" x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} />)}
        {overlay.limit && <polygon className="me-limit" points={overlay.limit} />}
        {overlay.bones.map(([a, b], i) => <line key={`bone${i}`} className="me-bone" x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} />)}
        {overlay.boxes.map((b, i) => <polygon key={`b${i}`} className="me-box" points={polygon(b)} />)}
        {overlay.trail && <polyline className="me-trail" points={overlay.trail} />}
        {overlay.shot && <g>
          {overlay.shot.path.length > 1 && <polyline className="me-camera-path" points={polygon(overlay.shot.path)} />}
          {overlay.shot.path.map((c, i) => <circle key={i} className="me-camera-key" cx={c[0]} cy={c[1]} r={3} />)}
          <polygon className="me-shot" points={polygon(overlay.shot.corners)} />
          {camera && <>
            <circle className="me-handle me-shot-move" data-handle="camera-move" cx={overlay.shot.centre[0]} cy={overlay.shot.centre[1]} r={10}><title>Drag to pan the camera</title></circle>
            {overlay.shot.corners.map((c, i) => <rect key={i} className="me-handle me-shot-corner" data-handle="camera-zoom" x={c[0] - 6} y={c[1] - 6} width={12} height={12}><title>Drag to zoom the camera</title></rect>)}
          </>}
        </g>}
        {overlay.path && <g>
          <polyline className="me-path" points={overlay.path.points} />
          <circle className="me-path-start" cx={overlay.path.start[0]} cy={overlay.path.start[1]} r={5} />
          <rect className="me-path-end" x={overlay.path.end[0] - 5} y={overlay.path.end[1] - 5} width={10} height={10} />
          {overlay.path.bends.map((b) => <rect key={`bend${b.time}`} className="me-path-bend me-handle" data-handle="bend" data-time={b.time} x={b.at[0] - 4} y={b.at[1] - 4} width={8} height={8} transform={`rotate(45 ${b.at[0]} ${b.at[1]})`}><title>Drag to bend this stretch of the path</title></rect>)}
          {overlay.path.keys.map((k) => <circle key={k.time} className={`me-path-key${k.editable ? ' me-handle' : ''}`} data-handle={k.editable ? 'path' : undefined} data-time={k.time} cx={k.at[0]} cy={k.at[1]} r={k.editable ? 6 : 3} />)}
        </g>}
        {overlay.outlines.map((o) => <polygon key={o.id} className={`me-outline${isLocked(o.id) ? ' me-locked' : ''}`} points={polygon(o.corners)} />)}
        {overlay.joints.map((j) => <circle key={j.id} className="me-joint me-handle" data-handle="joint" data-target={j.target} cx={j.at[0]} cy={j.at[1]} r={6}><title>{j.id}</title></circle>)}
        {handles && <g>
          <line className="me-stem" x1={handles.top[0]} y1={handles.top[1]} x2={handles.rotate[0]} y2={handles.rotate[1]} />
          <circle className="me-handle me-rotate" data-handle="rotate" cx={handles.rotate[0]} cy={handles.rotate[1]} r={7} />
          {handles.corners.map((c, i) => <rect key={i} className="me-handle me-corner" data-handle="scale" x={c[0] - 6} y={c[1] - 6} width={12} height={12} />)}
          <g className={canPivot ? 'me-handle me-pivot' : 'me-pivot'} data-handle={canPivot ? 'pivot' : undefined} transform={`translate(${handles.pivot[0]} ${handles.pivot[1]})`}>
            <circle r={6} /><path d="M-10 0H10M0-10V10" />
          </g>
        </g>}
      </svg>}
    </div>
  );
}

