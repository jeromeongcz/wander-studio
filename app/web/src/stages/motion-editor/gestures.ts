// Turning pointer movement on the preview into motion edits. All math goes through the browser's own screen matrices,
// so the viewBox, preview zoom, camera layers and every nested parent transform are accounted for.
import { IDENTITY, applyMatrix, invertMatrix, layerTransform, multiply, transformMatrix } from '../../../../shared/src/motion-eval';
import type { LayerEdit, Matrix } from '../../../../shared/src/motion-eval';
import { segmentState, segmentTurn } from '../../../../shared/src/motion-segments';
import { valueAt } from '../../../../shared/src/motion-ops';
import type { EditorOp, OpMotion } from '../../../../shared/src/motion-ops';
import type { Artwork, Poser } from './artwork';

export type Point = [number, number];
export type EditMode = 'base' | 'key';
export interface Context { motion: OpMotion; time: number; mode: EditMode; poser: Poser; artwork: Artwork }

export const toMatrix = (m: DOMMatrix | null | undefined): Matrix => (m ? [m.a, m.b, m.c, m.d, m.e, m.f] : IDENTITY);
const linear = (m: Matrix): Matrix => [m[0], m[1], m[2], m[3], 0, 0];
const sub = (a: Point, b: Point): Point => [a[0] - b[0], a[1] - b[1]];
const r2 = (x: number) => Math.round(x * 100) / 100;
const r4 = (x: number) => Math.round(x * 10000) / 10000;
const clamp = (x: number, min: number, max: number) => Math.min(max, Math.max(min, x));

export interface Frame {
  id: string;
  el: SVGGraphicsElement;
  /** Parent coordinates to screen. */
  parent: Matrix;
  /** The element's own coordinates to screen. */
  own: Matrix;
  /** Bounding box centre, in the element's own coordinates. */
  centre: Point;
  layer: LayerEdit;
  /** How far an Intro, Main Motion or Outro has moved the layer at this moment, in parent coordinates. */
  effect: Point;
}

function effectOffset(ctx: Context, id: string): Point {
  const state = segmentState(ctx.motion.segments?.[id], ctx.motion.duration, ctx.time, ctx.artwork.size);
  return state ? [state.x, state.y] : [0, 0];
}

export function frameOf(ctx: Context, id: string): Frame | null {
  const el = ctx.poser.elements.get(id);
  const parentEl = el?.parentNode as SVGGraphicsElement | null;
  if (!el || !parentEl?.getScreenCTM || !el.getScreenCTM()) return null;
  const box = el.getBBox();
  return { id, el, parent: toMatrix(parentEl.getScreenCTM()), own: toMatrix(el.getScreenCTM()), centre: [box.x + box.width / 2, box.y + box.height / 2], layer: ctx.motion.layers?.[id] ?? {}, effect: effectOffset(ctx, id) };
}

/** Screen matrix of the space a track's translate moves in: parent, base placement, then the drawn transform. */
function keySpace(ctx: Context, frame: Frame): Matrix {
  const drawn = transformMatrix(ctx.poser.drawn.get(frame.id)?.transform) ?? IDENTITY;
  const placed = multiply(multiply(frame.parent, [1, 0, 0, 1, frame.effect[0], frame.effect[1]]), transformMatrix(layerTransform(frame.layer)) ?? IDENTITY);
  return multiply(placed, drawn);
}

/** How one unit of keyframed translation moves on screen. */
export const translateSpace = (ctx: Context, frame: Frame): Matrix => linear(keySpace(ctx, frame));

export function moveOps(ctx: Context, frames: Frame[], screenDelta: Point): EditorOp[] {
  return frames.flatMap((f): EditorOp[] => {
    const space = ctx.mode === 'base' ? f.parent : keySpace(ctx, f);
    const inverse = invertMatrix(linear(space));
    if (!inverse) return [];
    const [dx, dy] = applyMatrix(inverse, screenDelta);
    if (ctx.mode === 'base') return [{ op: 'layer', target: f.id, set: { x: r2((f.layer.x ?? 0) + dx), y: r2((f.layer.y ?? 0) + dy) } }];
    const [x, y] = valueAt(ctx.motion, f.id, 'translate', ctx.time) as Point;
    return [{ op: 'key', target: f.id, property: 'translate', time: ctx.time, value: [r2(x + dx), r2(y + dy)] }];
  });
}

/** Where a layer turns and resizes from. An existing base pivot or track pivot is kept so nothing jumps. */
export function pivotOf(ctx: Context, f: Frame, property: 'rotate' | 'scale', jointPivot?: Point): { screen: Point; local: Point } {
  if (ctx.mode === 'base') {
    const turned = f.layer.rotate !== undefined || f.layer.scale !== undefined;
    const t: Point = [(f.layer.x ?? 0) + f.effect[0], (f.layer.y ?? 0) + f.effect[1]];
    let local = f.layer.pivot;
    if (!local || (!turned && jointPivot)) {
      const toParent = multiply(invertMatrix(f.parent) ?? IDENTITY, f.own);
      const anchor = jointPivot ? applyMatrix(toParent, jointPivot) : applyMatrix(toParent, f.centre);
      local = turned && f.layer.pivot ? f.layer.pivot : [r2(anchor[0] - t[0]), r2(anchor[1] - t[1])];
    }
    return { local, screen: applyMatrix(f.parent, [local[0] + t[0], local[1] + t[1]]) };
  }
  const track = ctx.motion.tracks.find((x) => x.target === f.id && x.property === property);
  const joint = ctx.artwork.nodes.get(f.id)?.joint?.pivot;
  const local: Point = track ? track.pivot ?? [0, 0] : jointPivot ?? joint ?? [r2(f.centre[0]), r2(f.centre[1])];
  // keyframed turns and resizes happen after the drawn transform and the translation, around this point
  const space = keySpace(ctx, f);
  const [x, y] = valueAt(ctx.motion, f.id, 'translate', ctx.time) as Point;
  return { local, screen: applyMatrix(space, [local[0] + x, local[1] + y]) };
}

/** Moving a base pivot must not move the picture: the offset absorbs the difference. */
export function repivot(layer: LayerEdit, pivot: Point): { x: number; y: number; pivot: Point } {
  const old = layer.pivot ?? pivot;
  const turn = linear(transformMatrix(layerTransform({ rotate: layer.rotate, scale: layer.scale })) ?? IDENTITY);
  const d = sub(old, pivot), turned = applyMatrix(turn, d);
  return { x: r2((layer.x ?? 0) + d[0] - turned[0]), y: r2((layer.y ?? 0) + d[1] - turned[1]), pivot: [r2(pivot[0]), r2(pivot[1])] };
}

/**
 * How far the base placement of a rig joint may turn, given its keys (`base`), or its keys may go, given its placement
 * (`key`). The server enforces the same rule: placement plus every key stays within the joint's limits.
 */
export function rotationRange(motion: OpMotion, artwork: Artwork, id: string, mode: EditMode): [number, number] {
  const joint = artwork.nodes.get(id)?.joint;
  if (!joint) return [-720, 720];
  const min = joint.min ?? -720, max = joint.max ?? 720;
  if (mode === 'key') { const placed = motion.layers?.[id]?.rotate ?? 0, [low, high] = segmentTurn(motion.segments?.[id]); return [min - placed - low, max - placed - high]; }
  const keys = motion.tracks.find((t) => t.target === id && t.property === 'rotate')?.keys.map((k) => k.value as number) ?? [0];
  const [less, more] = segmentTurn(motion.segments?.[id]);
  return [Math.max(-720, min - less - Math.min(...keys)), Math.min(720, max - more - Math.max(...keys))];
}

export function rotateOps(ctx: Context, f: Frame, degrees: number, jointPivot?: Point, snap = false): EditorOp[] {
  const mirrored = f.parent[0] * f.parent[3] - f.parent[1] * f.parent[2] < 0;
  const delta = mirrored ? -degrees : degrees;
  const [low, high] = rotationRange(ctx.motion, ctx.artwork, f.id, ctx.mode);
  const settle = (v: number) => { const near = Math.round(v / 15) * 15; return clamp(snap && Math.abs(v - near) < 3 ? near : r2(v), low, high); };
  if (ctx.mode === 'base') {
    let layer = f.layer;
    const { local } = pivotOf(ctx, f, 'rotate', jointPivot);
    // a joint turns about its rig pivot even when the layer was turned about another point before
    if (jointPivot && layer.pivot && (layer.rotate !== undefined || layer.scale !== undefined)) {
      const toParent = multiply(invertMatrix(f.parent) ?? IDENTITY, f.own);
      const at = applyMatrix(toParent, jointPivot);
      const moved = repivot(layer, [at[0] - (layer.x ?? 0) - f.effect[0], at[1] - (layer.y ?? 0) - f.effect[1]]);
      layer = { ...layer, ...moved };
      return [{ op: 'layer', target: f.id, set: { ...moved, rotate: settle((layer.rotate ?? 0) + delta) } }];
    }
    return [{ op: 'layer', target: f.id, set: { pivot: local, rotate: settle((layer.rotate ?? 0) + delta) } }];
  }
  const now = valueAt(ctx.motion, f.id, 'rotate', ctx.time) as number;
  const value = settle(now + delta);
  return [{ op: 'key', target: f.id, property: 'rotate', time: ctx.time, value, pivot: pivotOf(ctx, f, 'rotate', jointPivot).local }];
}

export function scaleOps(ctx: Context, f: Frame, factor: number): EditorOp[] {
  const sized = ([x, y]: Point): Point => [r4(clamp(x * factor, 0.001, 5)), r4(clamp(y * factor, 0.001, 5))];
  const { local } = pivotOf(ctx, f, 'scale');
  if (ctx.mode === 'base') return [{ op: 'layer', target: f.id, set: { pivot: local, scale: sized(f.layer.scale ?? [1, 1]) } }];
  return [{ op: 'key', target: f.id, property: 'scale', time: ctx.time, value: sized(valueAt(ctx.motion, f.id, 'scale', ctx.time) as Point), pivot: local }];
}
