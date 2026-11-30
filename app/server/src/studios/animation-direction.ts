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
export const PROFILES = ['static', 'subtle', 'natural', 'cinematic', 'full', 'custom'] as const;
export type Profile = (typeof PROFILES)[number];
/** What each motion profile means. Fixed rules (no AI, independent of provider settings); "custom" leaves everything to the plan. */
export const PROFILE_RULES: Record<Profile, { label: string; animated: boolean; intensity: Intensity; camera: 'none' | 'subtle' | 'normal' | 'cinematic'; secondary: boolean; physics: boolean; environment: boolean; summary: string }> = {
  static: { label: 'Static', animated: false, intensity: 'subtle', camera: 'none', secondary: false, physics: false, environment: false, summary: 'Still pictures only; no character or environment motion.' },
  subtle: { label: 'Subtle', animated: true, intensity: 'subtle', camera: 'subtle', secondary: false, physics: false, environment: true, summary: 'Gentle ambient motion and slow camera drifts.' },
  natural: { label: 'Natural', animated: true, intensity: 'medium', camera: 'normal', secondary: true, physics: false, environment: true, summary: 'Everyday character motion, breathing and blinking, light environment motion.' },
  cinematic: { label: 'Cinematic', animated: true, intensity: 'medium', camera: 'cinematic', secondary: true, physics: false, environment: true, summary: 'Directed camera moves with expressive character motion.' },
  full: { label: 'Full animation', animated: true, intensity: 'strong', camera: 'cinematic', secondary: true, physics: true, environment: true, summary: 'Full character, environment and physics motion.' },
  custom: { label: 'Custom', animated: true, intensity: 'medium', camera: 'normal', secondary: true, physics: true, environment: true, summary: 'Exactly what the plan below says.' },
};
export interface TimedExpression { at: number; actor: string; expression: string }
export interface Gesture { start: number; end: number; actor: string; gesture: string }
export interface ElementMotion { element: string; motion: string }
export interface PropMotion { prop: string; motion: string }
export interface DepthLayer { name: string; depth: 'background' | 'middle' | 'foreground'; role?: string }
export interface Joint { name: string; parent?: string; pivot_x: number; pivot_y: number; min_deg?: number; max_deg?: number }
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
  // schema 3: the full motion plan (plans only; nothing is drawn or animated in this step)
  profile?: Profile; // per-scene override of the project profile
  expressions?: TimedExpression[];
  gestures?: Gesture[];
  body_language?: string;
  environment_motion?: ElementMotion[];
  prop_motion?: PropMotion[];
  physics?: { gravity?: boolean; wind?: number; ground_contact?: boolean };
  timing?: { easing?: string };
  continuity?: string;
  layers?: DepthLayer[];
  joints?: Joint[];
  masks?: string[];
  constraints?: string[];
  /** the person's review of this scene's plan; counts only while the plan still hashes to `fp` (see planReviewed) */
  plan_review?: { fp: string; at: string };
}
export interface AnimationDirectionContent { schema: 1 | 2 | 3; mode: DirectionMode; profile?: { intensity: Intensity; preset?: Profile }; scenes: SceneDirection[] }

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
  if (s.plan_review !== undefined) {
    if (!isObj(s.plan_review) || typeof s.plan_review.fp !== 'string' || !/^[0-9a-f]{64}$/.test(s.plan_review.fp) || typeof s.plan_review.at !== 'string' || s.plan_review.at.length > 40) throw bad(`${at} has an invalid plan review`);
    out.plan_review = { fp: s.plan_review.fp, at: s.plan_review.at };
  }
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
  if (s.profile !== undefined) {
    out.profile = oneOf(s.profile, PROFILES, `${at} profile`);
    if (out.profile === 'static' && out.mode === 'animated') throw bad(`${at} has the Static profile, so it cannot be animated`);
  }
  if (s.expressions !== undefined) out.expressions = list(s.expressions, `${at} expressions`, 40).map((x, k) => {
    if (!isObj(x) || typeof x.at !== 'number' || !(x.at >= 0 && x.at <= 600)) throw bad(`${at} expression ${k + 1} needs a time in seconds`);
    return { at: x.at, actor: text(x.actor, `${at} expression ${k + 1} actor`), expression: text(x.expression, `${at} expression ${k + 1} expression`) };
  });
  if (s.gestures !== undefined) out.gestures = list(s.gestures, `${at} gestures`, 40).map((x, k) => {
    if (!isObj(x) || typeof x.start !== 'number' || typeof x.end !== 'number' || x.start < 0 || x.end <= x.start || x.end > 600) throw bad(`${at} gesture ${k + 1} must start at 0 or later and end after it starts`);
    return { start: x.start, end: x.end, actor: text(x.actor, `${at} gesture ${k + 1} actor`), gesture: text(x.gesture, `${at} gesture ${k + 1} gesture`) };
  });
  if (s.body_language !== undefined) out.body_language = text(s.body_language, `${at} body language`);
  if (s.environment_motion !== undefined) out.environment_motion = list(s.environment_motion, `${at} environment motion`, 30).map((x, k) => {
    if (!isObj(x)) throw bad(`${at} environment motion ${k + 1} must be an object`);
    return { element: text(x.element, `${at} environment motion ${k + 1} element`), motion: text(x.motion, `${at} environment motion ${k + 1} motion`) };
  });
  if (s.prop_motion !== undefined) out.prop_motion = list(s.prop_motion, `${at} prop motion`, 30).map((x, k) => {
    if (!isObj(x)) throw bad(`${at} prop motion ${k + 1} must be an object`);
    return { prop: text(x.prop, `${at} prop motion ${k + 1} prop`), motion: text(x.motion, `${at} prop motion ${k + 1} motion`) };
  });
  if (s.physics !== undefined) {
    if (!isObj(s.physics)) throw bad(`${at} physics must be an object`);
    const ph: NonNullable<SceneDirection['physics']> = {};
    if (s.physics.gravity !== undefined) { if (typeof s.physics.gravity !== 'boolean') throw bad(`${at} physics gravity must be true or false`); ph.gravity = s.physics.gravity; }
    if (s.physics.ground_contact !== undefined) { if (typeof s.physics.ground_contact !== 'boolean') throw bad(`${at} physics ground contact must be true or false`); ph.ground_contact = s.physics.ground_contact; }
    if (s.physics.wind !== undefined) { if (typeof s.physics.wind !== 'number' || !(s.physics.wind >= 0 && s.physics.wind <= 1)) throw bad(`${at} physics wind must be between 0 and 1`); ph.wind = s.physics.wind; }
    out.physics = ph;
  }
  if (s.timing !== undefined) {
    if (!isObj(s.timing)) throw bad(`${at} timing must be an object`);
    out.timing = s.timing.easing === undefined ? {} : { easing: text(s.timing.easing, `${at} easing`, 60) };
  }
  if (s.continuity !== undefined) out.continuity = text(s.continuity, `${at} continuity`, MAX_NOTES);
  if (s.layers !== undefined) out.layers = list(s.layers, `${at} layers`, 40).map((x, k) => {
    if (!isObj(x)) throw bad(`${at} layer ${k + 1} must be an object`);
    const l: DepthLayer = { name: text(x.name, `${at} layer ${k + 1} name`), depth: oneOf(x.depth, ['background', 'middle', 'foreground'] as const, `${at} layer ${k + 1} depth`) };
    if (!l.name.trim()) throw bad(`${at} layer ${k + 1} needs a name`);
    if (x.role !== undefined) l.role = text(x.role, `${at} layer ${k + 1} role`);
    return l;
  });
  if (s.joints !== undefined) out.joints = list(s.joints, `${at} joints`, 60).map((x, k) => {
    if (!isObj(x) || typeof x.pivot_x !== 'number' || typeof x.pivot_y !== 'number' || !(x.pivot_x >= 0 && x.pivot_x <= 1 && x.pivot_y >= 0 && x.pivot_y <= 1)) throw bad(`${at} joint ${k + 1} needs a pivot between 0 and 1`);
    const j: Joint = { name: text(x.name, `${at} joint ${k + 1} name`), pivot_x: x.pivot_x, pivot_y: x.pivot_y };
    if (!j.name.trim()) throw bad(`${at} joint ${k + 1} needs a name`);
    if (x.parent !== undefined && x.parent !== '') j.parent = text(x.parent, `${at} joint ${k + 1} parent`);
    for (const key of ['min_deg', 'max_deg'] as const) if (x[key] !== undefined && x[key] !== null && x[key] !== '') {
      if (typeof x[key] !== 'number' || !(x[key] as number >= -360 && x[key] as number <= 360)) throw bad(`${at} joint ${k + 1} ${key} must be between -360 and 360`);
      j[key] = x[key] as number;
    }
    if (j.min_deg !== undefined && j.max_deg !== undefined && j.min_deg > j.max_deg) throw bad(`${at} joint ${k + 1} minimum angle is above its maximum`);
    return j;
  });
  if (s.masks !== undefined) out.masks = strings(s.masks, `${at} masks`, 30);
  if (s.constraints !== undefined) out.constraints = strings(s.constraints, `${at} constraints`, 30);
  return out;
}

export function validateDirectionShape(x: unknown): AnimationDirectionContent {
  if (!isObj(x)) throw bad('Animation direction must be an object');
  if (x.schema !== 1 && x.schema !== 2 && x.schema !== 3) throw bad('Animation direction schema must be 1, 2 or 3');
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
    if (x.profile.preset !== undefined) out.profile.preset = oneOf(x.profile.preset, PROFILES, 'Profile preset');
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
  c.scenes.forEach((s, i) => {
    const at = `Scene ${i + 1}`;
    const profile = effectiveProfile(s, c);
    const rules = PROFILE_RULES[profile];
    if (s.mode === 'animated' && !rules.animated) errors.push(`${at} is animated but its profile is ${rules.label}; choose a motion profile for this scene.`);
    if (s.physics && Object.keys(s.physics).length && !rules.physics && profile !== 'static') warnings.push(`${at}: physics is planned but the ${rules.label} profile does not use it.`);
    const names = new Set((s.joints ?? []).map((j) => j.name.trim().toLowerCase()));
    for (const j of s.joints ?? []) if (j.parent && !names.has(j.parent.trim().toLowerCase())) errors.push(`${at}: joint "${j.name}" has an unknown parent "${j.parent}".`);
    const layerNames = (s.layers ?? []).map((l) => l.name.trim().toLowerCase());
    if (new Set(layerNames).size !== layerNames.length) warnings.push(`${at} lists a depth layer twice.`);
    for (const a of [...(s.gestures ?? []).map((g) => g.actor), ...(s.expressions ?? []).map((e) => e.actor)]) {
      const who = new Set((s.characters ?? []).map((n) => n.trim().toLowerCase()));
      if (s.mode === 'animated' && who.size && a.trim() && !who.has(a.trim().toLowerCase())) warnings.push(`${at}: "${a}" acts but is not listed under characters`);
    }
    const listed = new Set((s.asset_requirements ?? []).map((r) => `${r.type}:${r.name.trim().toLowerCase()}`));
    const missing = deriveRequirements(s, profile).filter((r) => !listed.has(`${r.type}:${r.name.toLowerCase()}`));
    if (missing.length) warnings.push(`${at}: ${missing.length} asset${missing.length === 1 ? '' : 's'} the plan needs ${missing.length === 1 ? 'is' : 'are'} not in the asset requirements yet. Use "Derive requirements".`);
  });
  return { errors, warnings: [...new Set(warnings)] };
}

/** Fingerprints of the parts of one scene's direction that change its artwork and its motion (same split as the diff). */
export function sceneFingerprints(dir: AnimationDirectionContent | null, sceneId: string): { artwork: string; motion: string } {
  const s = dir?.scenes?.find((x) => x.scene_id === sceneId);
  const hash = (v: unknown) => createHash('sha256').update(canonical(v)).digest('hex');
  if (!dir || !s) return { artwork: hash(null), motion: hash(null) };
  // new (schema 3) fields are added only when present, so fingerprints recorded before they existed stay valid
  const extra = (fields: readonly (keyof SceneDirection)[]) => Object.fromEntries(fields.filter((f) => s[f] !== undefined).map((f) => [f, s[f]]));
  return {
    artwork: hash({ characters: s.characters ?? null, environment: s.environment ?? null, objects: s.objects ?? null, requirements: reqs(s, ['artwork', 'rig']), ...extra(ARTWORK_EXTRA) }),
    motion: hash({ mode: s.mode, interactions: s.interactions ?? null, camera: s.camera ?? null, beats: s.beats ?? null, requirements: reqs(s, ['motion']), profile: s.mode === 'animated' ? dir.profile ?? null : null, ...extra(MOTION_EXTRA) }),
  };
}

/** The profile that governs a scene: its own override, else the project's preset, else a default from the project mode. */
export function effectiveProfile(scene: SceneDirection, dir: AnimationDirectionContent): Profile {
  return scene.profile ?? dir.profile?.preset ?? (dir.mode === 'static' ? 'static' : 'natural');
}

/**
 * The assets Visuals & Animation must produce for a scene, worked out from the plan with fixed rules (no AI).
 * Every scene needs its artwork (environment, characters, props, depth layers); animated scenes also need a rig for
 * each character and a motion track for each actor, environment element and moving prop. Names are what the plan says.
 */
export function deriveRequirements(scene: SceneDirection, profile: Profile): AssetRequirement[] {
  const out: AssetRequirement[] = [];
  const add = (type: RequirementType, name: string, note?: string) => {
    const n = name.trim().slice(0, MAX_TEXT);
    if (n && !out.some((r) => r.type === type && r.name.toLowerCase() === n.toLowerCase())) out.push(note ? { type, name: n, note } : { type, name: n });
  };
  if (scene.environment) add('artwork', scene.environment, 'environment');
  for (const c of scene.characters ?? []) add('artwork', c, 'character');
  for (const o of scene.objects ?? []) add('artwork', o, 'prop');
  for (const l of scene.layers ?? []) add('artwork', l.name, `${l.depth} layer`);
  const animated = scene.mode === 'animated' && PROFILE_RULES[profile].animated;
  if (!animated) return out;
  const named = (x: string) => x.trim().length > 0;
  for (const c of (scene.characters ?? []).filter(named)) add('rig', `${c} rig`, scene.joints?.length ? `${scene.joints.length} joints planned` : undefined);
  const actors = [...(scene.beats ?? []).map((b) => b.actor), ...(scene.gestures ?? []).map((g) => g.actor), ...(scene.expressions ?? []).map((e) => e.actor), ...(scene.interactions ?? []).map((i) => i.actor)];
  for (const a of actors.filter(named)) add('motion', `${a} motion`);
  if (PROFILE_RULES[profile].environment) for (const e of (scene.environment_motion ?? []).filter((x) => named(x.element))) add('motion', `${e.element} motion`, e.motion);
  for (const p of (scene.prop_motion ?? []).filter((x) => named(x.prop))) add('motion', `${p.prop} motion`, p.motion);
  return out;
}

/** A fingerprint of everything that makes up a scene's plan (not your notes and not the review mark itself). */
export function planFingerprint(scene: SceneDirection): string {
  const { plan_review: _r, notes: _n, ...plan } = scene;
  return createHash('sha256').update(canonical(plan)).digest('hex');
}

/** True while the person's review still matches the plan. Any change to the plan makes it false again without anyone clearing it. */
export function planReviewed(scene: SceneDirection): boolean {
  return !!scene.plan_review && scene.plan_review.fp === planFingerprint(scene);
}

/** One readable line for a scene, so a plan can be reviewed at a glance. */
export function sceneSummary(scene: SceneDirection, dir: AnimationDirectionContent): string {
  const profile = effectiveProfile(scene, dir);
  const parts = [`${PROFILE_RULES[profile].label} · ${scene.mode === 'animated' && PROFILE_RULES[profile].animated ? 'animated' : 'still'}`];
  if (scene.characters?.length) parts.push(`${scene.characters.length} character${scene.characters.length === 1 ? '' : 's'}`);
  if (scene.environment) parts.push(scene.environment);
  const moves = (scene.beats?.length ?? 0) + (scene.gestures?.length ?? 0) + (scene.expressions?.length ?? 0);
  if (moves) parts.push(`${moves} timed action${moves === 1 ? '' : 's'}`);
  if (scene.camera) parts.push(`camera ${scene.camera.movement}`);
  const planned = deriveRequirements(scene, profile).length;
  if (planned) parts.push(`${planned} asset${planned === 1 ? '' : 's'} to make`);
  return parts.join(' · ');
}

export interface SceneImpact { scene_id: string; changes: string[]; artwork: boolean; motion: boolean }

const same = (a: unknown, b: unknown) => canonical(a ?? null) === canonical(b ?? null);
// who/where/what and what rigging needs (layers, masks, joints, constraints) change the artwork; the rest is motion
const ARTWORK_FIELDS = ['characters', 'environment', 'objects', 'layers', 'masks', 'joints', 'constraints'] as const;
const MOTION_FIELDS = ['mode', 'interactions', 'camera', 'beats', 'profile', 'expressions', 'gestures', 'body_language', 'environment_motion', 'prop_motion', 'physics', 'timing', 'continuity'] as const;
const ARTWORK_EXTRA = ['layers', 'masks', 'joints', 'constraints'] as const;
const MOTION_EXTRA = ['profile', 'expressions', 'gestures', 'body_language', 'environment_motion', 'prop_motion', 'physics', 'timing', 'continuity'] as const;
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
