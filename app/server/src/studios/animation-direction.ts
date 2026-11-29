// Animation Direction: the planning-only step between the storyboard and the artwork. The person plans, per scene,
// who is in it, where, with what, how they interact, how the camera moves and what happens when (choreography), and
// which assets Visuals & Animation must produce. Artwork, rigging and motion are made later; no AI is involved here.
// Schema 1 (a mode and still/animated per scene) stays valid; schema 2 adds the structured per-scene plan and a profile.
import { createHash } from 'node:crypto';
import { EngineError, canonical } from '../engine.ts';
import { MOVEMENTS } from '../render/camera.ts';

export type DirectionMode = 'static' | 'animated';
export const INTENSITIES = ['subtle', 'medium', 'strong'] as const;
export type Intensity = (typeof INTENSITIES)[number];
export const REQUIREMENT_TYPES = ['artwork', 'rig', 'motion'] as const;
export type RequirementType = (typeof REQUIREMENT_TYPES)[number];

export interface Interaction { actor: string; action: string; target?: string }
export interface DirectionBeat { start: number; end: number; actor: string; action: string }
export interface AssetRequirement { type: RequirementType; name: string; note?: string }
export interface SceneDirection {
  scene_id: string;
  mode: DirectionMode;
  notes?: string;
  characters?: string[];
  environment?: string;
  objects?: string[];
  interactions?: Interaction[];
  camera?: { movement: string; intensity?: Intensity };
  beats?: DirectionBeat[];
  asset_requirements?: AssetRequirement[];
}
export interface AnimationDirectionContent { schema: 1 | 2; mode: DirectionMode; profile?: { intensity: Intensity }; scenes: SceneDirection[] }

const MAX_NOTES = 2000;
const MAX_TEXT = 240;
const bad = (m: string, d?: unknown) => new EngineError('VALIDATION', m, d);
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

const text = (v: unknown, at: string, max = MAX_TEXT): string => {
  if (typeof v !== 'string' || v.length > max) throw bad(`${at} must be text of at most ${max} characters`);
  return v;
};
const list = (v: unknown, at: string, max: number): unknown[] => {
  if (!Array.isArray(v) || v.length > max) throw bad(`${at} must be a list of at most ${max} items`);
  return v;
};
const strings = (v: unknown, at: string, max: number) => list(v, at, max).map((s, i) => text(s, `${at} ${i + 1}`));
const oneOf = <T extends string>(v: unknown, set: readonly T[], at: string): T => {
  if (!set.includes(v as T)) throw bad(`${at} must be one of: ${set.join(', ')}`);
  return v as T;
};

function validateScene(s: unknown, i: number): SceneDirection {
  const at = `Scene ${i + 1}`;
  if (!isObj(s) || typeof s.scene_id !== 'string' || !s.scene_id) throw bad(`${at} needs a scene_id`);
  const out: SceneDirection = { scene_id: s.scene_id, mode: oneOf(s.mode, ['static', 'animated'] as const, `${at} mode`) };
  if (s.notes !== undefined) out.notes = text(s.notes, `${at} notes`, MAX_NOTES);
  if (s.characters !== undefined) out.characters = strings(s.characters, `${at} characters`, 12);
  if (s.environment !== undefined) out.environment = text(s.environment, `${at} environment`);
  if (s.objects !== undefined) out.objects = strings(s.objects, `${at} objects`, 24);
  if (s.interactions !== undefined) {
    out.interactions = list(s.interactions, `${at} interactions`, 24).map((x, k) => {
      if (!isObj(x)) throw bad(`${at} interaction ${k + 1} must be an object`);
      const r: Interaction = { actor: text(x.actor, `${at} interaction ${k + 1} actor`), action: text(x.action, `${at} interaction ${k + 1} action`) };
      if (x.target !== undefined) r.target = text(x.target, `${at} interaction ${k + 1} target`);
      return r;
    });
  }
  if (s.camera !== undefined) {
    if (!isObj(s.camera)) throw bad(`${at} camera must be an object`);
    const movement = oneOf(s.camera.movement, MOVEMENTS as readonly string[], `${at} camera movement`);
    out.camera = s.camera.intensity === undefined ? { movement } : { movement, intensity: oneOf(s.camera.intensity, INTENSITIES, `${at} camera intensity`) };
  }
  if (s.beats !== undefined) {
    out.beats = list(s.beats, `${at} beats`, 30).map((x, k) => {
      if (!isObj(x) || typeof x.start !== 'number' || typeof x.end !== 'number' || !Number.isFinite(x.start) || !Number.isFinite(x.end)) throw bad(`${at} beat ${k + 1} needs numeric start and end`);
      if (x.start < 0 || x.end <= x.start || x.end > 600) throw bad(`${at} beat ${k + 1} must start at 0 or later and end after it starts`);
      return { start: x.start, end: x.end, actor: text(x.actor, `${at} beat ${k + 1} actor`), action: text(x.action, `${at} beat ${k + 1} action`) };
    });
  }
  if (s.asset_requirements !== undefined) {
    out.asset_requirements = list(s.asset_requirements, `${at} asset requirements`, 30).map((x, k) => {
      if (!isObj(x)) throw bad(`${at} asset requirement ${k + 1} must be an object`);
      const r: AssetRequirement = { type: oneOf(x.type, REQUIREMENT_TYPES, `${at} asset requirement ${k + 1} type`), name: text(x.name, `${at} asset requirement ${k + 1} name`) };
      if (!r.name.trim()) throw bad(`${at} asset requirement ${k + 1} needs a name`);
      if (x.note !== undefined) r.note = text(x.note, `${at} asset requirement ${k + 1} note`);
      return r;
    });
  }
  return out;
}

export function validateDirectionShape(x: unknown): AnimationDirectionContent {
  if (!isObj(x)) throw bad('Animation direction must be an object');
  if (x.schema !== 1 && x.schema !== 2) throw bad('Animation direction schema must be 1 or 2');
  if (x.mode !== 'static' && x.mode !== 'animated') throw bad('Mode must be "static" or "animated"');
  if (!Array.isArray(x.scenes)) throw bad('Animation direction needs a scenes list');
  const seen = new Set<string>();
  const scenes = x.scenes.map((s, i) => {
    const v = validateScene(s, i);
    if (seen.has(v.scene_id)) throw bad(`Scene ${v.scene_id} appears twice`);
    seen.add(v.scene_id);
    return v;
  });
  if (x.mode === 'static' && scenes.some((s) => s.mode === 'animated')) throw bad('A static direction cannot contain animated scenes');
  const out: AnimationDirectionContent = { schema: x.schema, mode: x.mode, scenes };
  if (x.profile !== undefined) {
    if (!isObj(x.profile)) throw bad('Profile must be an object');
    out.profile = { intensity: oneOf(x.profile.intensity, INTENSITIES, 'Profile intensity') };
  }
  return out;
}

/** Review checks: ids exist in the storyboard, an animated plan moves something, beats and interactions make sense. */
export function directionReadiness(c: AnimationDirectionContent, storyboardSceneIds: string[]): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const known = new Set(storyboardSceneIds);
  for (const s of c.scenes) if (!known.has(s.scene_id)) errors.push(`Scene ${s.scene_id} is not in the storyboard`);
  if (c.mode === 'animated' && !c.scenes.some((s) => s.mode === 'animated')) errors.push('Mark at least one scene as animated, or choose static scenes');
  const planned = new Set(c.scenes.map((s) => s.scene_id));
  const missing = storyboardSceneIds.filter((id) => !planned.has(id));
  if (c.mode === 'animated' && missing.length) warnings.push(`${missing.length} scene(s) have no direction and will be treated as static`);
  c.scenes.forEach((s, i) => {
    const at = `Scene ${i + 1}`;
    if (s.mode === 'static') {
      if (s.beats?.length) warnings.push(`${at} is still but has choreography; it will be ignored`);
      return;
    }
    if (!s.beats?.length) warnings.push(`${at} is animated but has no choreography beats`);
    const who = new Set((s.characters ?? []).map((n) => n.trim().toLowerCase()));
    for (const a of [...(s.interactions ?? []).map((x) => x.actor), ...(s.beats ?? []).map((b) => b.actor)]) {
      if (a.trim() && who.size && !who.has(a.trim().toLowerCase())) warnings.push(`${at}: "${a}" acts but is not listed under characters`);
    }
    const names = (s.asset_requirements ?? []).map((r) => `${r.type}:${r.name.trim().toLowerCase()}`);
    if (new Set(names).size !== names.length) warnings.push(`${at} lists the same asset requirement twice`);
  });
  return { errors, warnings: [...new Set(warnings)] };
}

/** Fingerprints of the parts of one scene's direction that change its artwork and its motion (same split as the diff). */
export function sceneFingerprints(dir: AnimationDirectionContent | null, sceneId: string): { artwork: string; motion: string } {
  const s = dir?.scenes.find((x) => x.scene_id === sceneId);
  const hash = (v: unknown) => createHash('sha256').update(canonical(v)).digest('hex');
  if (!dir || !s) return { artwork: hash(null), motion: hash(null) };
  return {
    artwork: hash({ characters: s.characters ?? null, environment: s.environment ?? null, objects: s.objects ?? null, requirements: reqs(s, ['artwork', 'rig']) }),
    motion: hash({ mode: s.mode, interactions: s.interactions ?? null, camera: s.camera ?? null, beats: s.beats ?? null, requirements: reqs(s, ['motion']), profile: s.mode === 'animated' ? dir.profile ?? null : null }),
  };
}

export interface SceneImpact { scene_id: string; changes: string[]; artwork: boolean; motion: boolean }

const same = (a: unknown, b: unknown) => canonical(a ?? null) === canonical(b ?? null);
const ARTWORK_FIELDS = ['characters', 'environment', 'objects'] as const;
const MOTION_FIELDS = ['mode', 'interactions', 'camera', 'beats'] as const;
const reqs = (s: SceneDirection | undefined, types: readonly RequirementType[]) => (s?.asset_requirements ?? []).filter((r) => types.includes(r.type));

/**
 * What a change to the direction really affects, per scene. Artwork is affected only when who/where/what or the
 * artwork and rig requirements change; motion edits (interactions, camera, choreography, mode, profile, motion
 * requirements) leave the artwork alone. Notes change nothing downstream. A first version has no impact.
 */
export function diffDirection(prev: AnimationDirectionContent | null, next: AnimationDirectionContent): SceneImpact[] {
  if (!prev) return [];
  const out: SceneImpact[] = [];
  const profileChanged = !same(prev.profile, next.profile);
  const ids = new Set([...prev.scenes.map((s) => s.scene_id), ...next.scenes.map((s) => s.scene_id)]);
  for (const id of ids) {
    const a = prev.scenes.find((s) => s.scene_id === id);
    const b = next.scenes.find((s) => s.scene_id === id);
    const changes: string[] = [];
    let artwork = false;
    let motion = false;
    for (const f of ARTWORK_FIELDS) if (!same(a?.[f], b?.[f])) { changes.push(f); artwork = true; }
    if (!same(reqs(a, ['artwork', 'rig']), reqs(b, ['artwork', 'rig']))) { changes.push('artwork requirements'); artwork = true; }
    for (const f of MOTION_FIELDS) if (!same(a?.[f], b?.[f])) { changes.push(f); motion = true; }
    if (!same(reqs(a, ['motion']), reqs(b, ['motion']))) { changes.push('motion requirements'); motion = true; }
    if (profileChanged && b?.mode === 'animated') { changes.push('profile'); motion = true; }
    if (!same(a?.notes, b?.notes)) changes.push('notes');
    if (changes.length) out.push({ scene_id: id, changes, artwork, motion });
  }
  return out;
}
