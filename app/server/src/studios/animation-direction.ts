// Animation Direction: the planning-only step between the storyboard and the artwork. This is the minimum plan the
// stepper needs for navigation and approval: a project-wide mode and, per scene, whether it is a still or animated
// scene. Artwork, rigging and motion are produced later, in Visuals & Animation. No AI is involved here.
import { EngineError } from '../engine.ts';

export const DIRECTION_SCHEMA = 1;
export type DirectionMode = 'static' | 'animated';
export interface SceneDirection { scene_id: string; mode: DirectionMode; notes?: string }
export interface AnimationDirectionContent { schema: 1; mode: DirectionMode; scenes: SceneDirection[] }

const MAX_NOTES = 2000;
const bad = (m: string, d?: unknown) => new EngineError('VALIDATION', m, d);
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

export function validateDirectionShape(x: unknown): AnimationDirectionContent {
  if (!isObj(x)) throw bad('Animation direction must be an object');
  if (x.schema !== DIRECTION_SCHEMA) throw bad(`Animation direction schema must be ${DIRECTION_SCHEMA}`);
  if (x.mode !== 'static' && x.mode !== 'animated') throw bad('Mode must be "static" or "animated"');
  if (!Array.isArray(x.scenes)) throw bad('Animation direction needs a scenes list');
  const seen = new Set<string>();
  const scenes = x.scenes.map((s, i): SceneDirection => {
    if (!isObj(s) || typeof s.scene_id !== 'string' || !s.scene_id) throw bad(`Scene ${i + 1} needs a scene_id`);
    if (s.mode !== 'static' && s.mode !== 'animated') throw bad(`Scene ${i + 1} mode must be "static" or "animated"`);
    if (s.notes !== undefined && (typeof s.notes !== 'string' || s.notes.length > MAX_NOTES)) throw bad(`Scene ${i + 1} notes must be text of at most ${MAX_NOTES} characters`);
    if (seen.has(s.scene_id)) throw bad(`Scene ${s.scene_id} appears twice`);
    seen.add(s.scene_id);
    return s.notes === undefined ? { scene_id: s.scene_id, mode: s.mode } : { scene_id: s.scene_id, mode: s.mode, notes: s.notes };
  });
  if (x.mode === 'static' && scenes.some((s) => s.mode === 'animated')) throw bad('A static direction cannot contain animated scenes');
  return { schema: DIRECTION_SCHEMA, mode: x.mode, scenes };
}

/** Review checks: an animated plan must say which scenes move, and scene ids must exist in the approved storyboard. */
export function directionReadiness(c: AnimationDirectionContent, storyboardSceneIds: string[]): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const known = new Set(storyboardSceneIds);
  for (const s of c.scenes) if (!known.has(s.scene_id)) errors.push(`Scene ${s.scene_id} is not in the storyboard`);
  if (c.mode === 'animated' && !c.scenes.some((s) => s.mode === 'animated')) errors.push('Mark at least one scene as animated, or choose static scenes');
  const planned = new Set(c.scenes.map((s) => s.scene_id));
  const missing = storyboardSceneIds.filter((id) => !planned.has(id));
  if (c.mode === 'animated' && missing.length) warnings.push(`${missing.length} scene(s) have no direction and will be treated as static`);
  return { errors, warnings };
}
