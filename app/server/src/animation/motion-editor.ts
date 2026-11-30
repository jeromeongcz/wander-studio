import { createHash } from 'node:crypto';
import { compileCharacters } from './multi-character.ts';
import type { CharacterReport } from './multi-character.ts';
import { compileCharacter } from './character-presets.ts';
import { simulatePhysics } from './physics.ts';
import { compileInteractions } from './interactions.ts';
import type { InteractionReport } from './interactions.ts';
import type { PhysicsReport } from './physics.ts';
import { bad, drawingTarget, readMotion, readRig } from './model.ts';
import type { Drawing, DrawingElement, Motion, MotionTrack, Rig } from './model.ts';

export const MOTION_STRENGTHS = [1.5, 2, 4, 5, 6] as const;
const transforms = new Set(['translate', 'rotate', 'scale']);
const numeric = new Set([...transforms, 'opacity']);
type Bounds = [number, number];

function within(node: DrawingElement, ancestor: DrawingElement): boolean {
  for (let current: DrawingElement | undefined = node; current; current = current.parent) {
    if (current === ancestor) return true;
  }
  return false;
}

/** Baked contact motion must be adjusted in its original solver. Older IK packages
 * lack a marker, so protect nested pivoted rotations with matching key times too. */
export function protectedMotionTargets(drawing: Drawing, motion: Motion): Set<string> {
  const baked = new Set(motion.tracks.filter(t => t.id?.startsWith('walk-v1-') || t.id?.startsWith('ik-v1-')).map(t => t.target));
  const rotations = motion.tracks.filter(t => t.property === 'rotate' && t.pivot);
  for (const child of rotations) {
    for (const parent of rotations) {
      if (parent === child || parent.keys.length !== child.keys.length) continue;
      if (within(drawing.ids.get(child.target)!, drawing.ids.get(parent.target)!) &&
          parent.keys.every((key, i) => key.time === child.keys[i].time)) {
        baked.add(child.target);
        baked.add(parent.target);
      }
    }
  }
  const protectedTargets = new Set(baked);
  for (const id of baked) {
    for (let el = drawing.ids.get(id)?.parent; el; el = el.parent) {
      if (el.attr.id) protectedTargets.add(el.attr.id);
    }
  }
  return protectedTargets;
}

function targetIds(drawing: Drawing, value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 6 || new Set(value).size !== value.length ||
      value.some(id => typeof id !== 'string' || !drawingTarget(drawing, id))) {
    return bad('Choose one to six distinct drawable layers.');
  }
  return value;
}

function bounds(track: MotionTrack, rig?: Rig): Bounds {
  if (track.property === 'rotate') {
    const joints = rig?.joints.filter(j => j.target === track.target) ?? [];
    return [Math.max(-720, ...joints.map(j => j.min ?? -720)), Math.min(720, ...joints.map(j => j.max ?? 720))];
  }
  if (track.property === 'scale') return [0.001, 5];
  if (track.property === 'opacity') return [0, 1];
  return [-10000, 10000];
}

function axes(value: MotionTrack['keys'][number]['value']): number[] {
  return Array.isArray(value) ? value : [Number(value)];
}

function checked(drawing: Drawing, motion: Motion, rig: unknown): Motion {
  const result = readMotion(motion, drawing);
  readRig(rig, drawing, result);
  return result;
}

export function amplifyMotion(drawing: Drawing, input: Motion, rig: Rig | undefined, targets: unknown, multiplier: unknown) {
  if (typeof multiplier !== 'number' || !(MOTION_STRENGTHS as readonly number[]).includes(multiplier)) return bad('Choose a supported motion strength.');
  const selected = new Set(targetIds(drawing, targets));
  const protectedTargets = protectedMotionTargets(drawing, input);
  const changed: {target: string; property: string; factor: number; originalExcursion: number; newExcursion: number}[] = [];
  const skipped: {target: string; property: string; reason: string}[] = [];
  const tracks = input.tracks.map(track => {
    if (!selected.has(track.target)) return track;
    const skip = (reason: string) => { skipped.push({ target: track.target, property: track.property, reason }); return track; };
    if (!numeric.has(track.property)) return skip('This track is not a numeric transform or fade.');
    if (transforms.has(track.property) && protectedTargets.has(track.target)) return skip('Preserved solved walk or joint motion.');
    const rest = axes(track.keys[0].value);
    const deltas = track.keys.map(key => axes(key.value).map((value,i) => value - rest[i]));
    const excursion = Math.max(...deltas.map(delta => Math.hypot(...delta)));
    if (excursion < 1e-6) return skip('This track has no movement to amplify.');
    const [min, max] = bounds(track, rig);
    let factor = multiplier;
    const originalByAxis = rest.map((_, axis) => Math.max(...deltas.map(delta => Math.abs(delta[axis]))));
    // One factor for every key and axis preserves direction and the motion curve.
    for (const delta of deltas) delta.forEach((value, axis) => {
      if (!value) return;
      const range = value > 0 ? max - rest[axis] : rest[axis] - min;
      factor = Math.min(factor, range / Math.abs(value));
      if (track.property === 'translate') {
        factor = Math.min(factor, Math.max(originalByAxis[axis], drawing.size[axis] * 0.25) / Math.abs(value));
      }
    });
    if (factor <= 1 + 1e-6) return skip('This track already reaches its motion limit.');
    const keys = track.keys.map((key, k) => {
      const values = deltas[k].map((delta, axis) => Math.max(min, Math.min(max, rest[axis] + delta * factor)));
      const value = Array.isArray(key.value) ? [values[0], values[1]] as [number,number] : values[0];
      return { ...key, value };
    });
    changed.push({ target: track.target, property: track.property, factor, originalExcursion: excursion, newExcursion: excursion * factor });
    return { ...track, keys };
  });
  for (const target of selected) {
    if (!input.tracks.some(track => track.target === target)) skipped.push({target, property:'', reason:'This layer has no motion track.'});
  }
  if (!changed.length) return bad('No selected track can be made stronger. Choose a moving layer that is free of contact constraints.');
  return { animation: checked(drawing, { ...input, tracks }, rig), report: { changed, skipped } };
}

export function editMotionKey(drawing: Drawing, input: Motion, rig: Rig | undefined, patch: Record<string, unknown>): Motion {
  const track = input.tracks.find(track => track.id === patch.trackId);
  const index = patch.keyIndex;
  if (!track || typeof index !== 'number' || !Number.isInteger(index) || !track.keys[index]) return bad('Choose an existing keyframe.');
  if (!numeric.has(track.property) || (transforms.has(track.property) && protectedMotionTargets(drawing,input).has(track.target))) {
    return bad('This keyframe is protected. Edit its original motion definition.');
  }
  const previous = track.keys[index];
  const key = {
    time: patch.time ?? previous.time,
    value: patch.value ?? previous.value,
    ease: patch.ease === null ? undefined : patch.ease ?? previous.ease,
  };
  const replacement = { ...track, keys: track.keys.map((item, i) => i === index ? key : item) };
  const animation = readMotion({ ...input, tracks: input.tracks.map(item => item === track ? replacement : item) }, drawing);
  readRig(rig, drawing, animation);
  return animation;
}

export function addMotionPreset(drawing: Drawing, input: Motion | undefined, rig: Rig | undefined, duration: number, preset: unknown, selection: unknown): Motion {
  if (preset !== 'float' && preset !== 'sway' && preset !== 'parallax' && preset !== 'breathing' && preset !== 'blink') return bad('Choose a local motion preset.');
  const character = preset === 'breathing' || preset === 'blink';
  const base = input ?? { duration, tracks: [] };
  const protectedTargets = protectedMotionTargets(drawing, base);
  const targets = targetIds(drawing, selection);
  const property = preset === 'sway' ? 'rotate' : character ? 'scale' : 'translate';
  if (preset === 'parallax' && targets.length < 2) return bad('Select at least two layers in order from back to front.');
  if (preset === 'parallax' && targets.some(id => drawing.ids.get(id)?.parent !== drawing.root || drawing.ids.get(id)?.tag !== 'g')) {
    return bad('Parallax layers must be top-level SVG groups.');
  }
  const tracks = targets.map((target, i): MotionTrack => {
    if (protectedTargets.has(target) || base.tracks.some(t => t.target === target && t.property === property)) {
      return bad(`${target} already has a ${property} track or solved rig motion. Pick a separate secondary layer.`);
    }
    if (character) {
      // deterministic character motion (V3-CHAR-02): the rig joint supplies where the part turns; blink timing is seeded by the target
      const joint = rig?.joints.find(j => j.target === target);
      if (!joint) return bad(`${preset === 'blink' ? 'Blinking' : 'Breathing'} needs a rig joint on ${target} to supply its pivot.`);
      const seed = parseInt(createHash('sha256').update(target).digest('hex').slice(0, 6), 16);
      const spec = preset === 'breathing'
        ? { breathing: { target, pivot: joint.pivot, period: Math.min(3.6, base.duration) } }
        : { blink: { target, pivot: joint.pivot, interval: Math.min(3.5, Math.max(1, base.duration / 2)), seed } };
      return compileCharacter(spec, base.duration)[0] as MotionTrack;
    }
    if (preset === 'sway' && !rig?.joints.some(j => j.target === target)) return bad('Sway needs a rig joint to supply its pivot.');
    const value = preset === 'float' ? [0, -drawing.size[1] * 0.018] as [number,number]
      : preset === 'parallax' ? [drawing.size[0] * 0.045 * (i + 1) / targets.length, 0] as [number,number] : 6;
    const rest = preset === 'sway' ? 0 : [0, 0] as [number,number];
    const keys = preset === 'parallax'
      ? [{time:0,value:rest}, {time:base.duration,value,ease:'smooth'}]
      : [{time:0,value:rest}, {time:base.duration/2,value,ease:'smooth'}, {time:base.duration,value:rest,ease:'smooth'}];
    return { target, property, keys };
  });
  return checked(drawing, { ...base, tracks: [...base.tracks, ...tracks] }, rig);
}

/**
 * Stretch or shrink a clip to a new length (for example when real narration turns out longer than the estimate). Every
 * key keeps its value and easing; only its time moves, in proportion. The artwork and rig are untouched, so nothing has
 * to be drawn again. Large changes are refused because they change the performance rather than its timing.
 */
export function retimeMotion(drawing: Drawing, input: Motion, rig: Rig | undefined, duration: unknown): Motion {
  if (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0.1 || duration > 60) return bad('Choose a length between 0.1 and 60 seconds.');
  const factor = duration / input.duration;
  if (Math.abs(factor - 1) < 1e-6) return bad('The motion already has this length.');
  if (factor < 0.25 || factor > 4) return bad('Retiming more than four times faster or slower changes the performance. Regenerate the motion for that length instead.');
  const r = (x: number) => Number(x.toFixed(6));
  const tracks = input.tracks.map(t => ({ ...t, keys: t.keys.map(k => ({ ...k, time: Math.min(duration, r(k.time * factor)) })) }));
  const animation = readMotion({ duration, tracks }, drawing);
  readRig(rig, drawing, animation);
  return animation;
}

/** Add simulated physics (springs, drops, attachments) to a saved clip. The clip's own tracks are kept as they are; the result is validated like any motion. */
export function addPhysics(drawing: Drawing, input: Motion | undefined, rig: Rig | undefined, spec: unknown): { animation: Motion; report: PhysicsReport } {
  if (!input) return bad('Save an animation before adding physics to it.');
  const { tracks, report } = simulatePhysics(drawing, input, spec);
  const animation = readMotion({ duration: input.duration, tracks: [...input.tracks, ...tracks] }, drawing);
  readRig(rig, drawing, animation);
  return { animation, report };
}

/**
 * Add procedural character and environment motion (breathing, blinking, sway, water, clouds, fog, fire, falling patterns...)
 * to a saved clip. The specs compile to ordinary tracks next to the clip's own; the whole is validated like any motion.
 */
export function addProcedural(drawing: Drawing, input: Motion | undefined, rig: Rig | undefined, duration: number, specs: { character?: unknown; environment?: unknown; camera?: unknown }): Motion {
  if (specs.character === undefined && specs.environment === undefined && specs.camera === undefined) return bad('Choose what to add.');
  const base = input ?? { duration, tracks: [] };
  const animation = readMotion({ duration: base.duration, tracks: base.tracks, ...(specs.character !== undefined ? { character: specs.character } : {}), ...(specs.environment !== undefined ? { environment: specs.environment } : {}), ...(specs.camera !== undefined ? { camera: specs.camera } : {}) }, drawing);
  if (animation.tracks.length === base.tracks.length) return bad('That added no motion.');
  readRig(rig, drawing, animation);
  return animation;
}

/** Add contact effects (footprints, dust, splash, shadow, vegetation response) worked out from the clip's own pose. The clip's tracks are kept. */
export function addCharacters(drawing: Drawing, input: Motion | undefined, rig: Rig | undefined, spec: unknown): { animation: Motion; report: CharacterReport } {
  if (!input) return bad('Save an animation before adding character interactions to it.');
  const { tracks, report, replaces } = compileCharacters(drawing, input, spec);
  const kept = input.tracks.filter((t) => !replaces.includes(`${t.target}|${t.property}`));
  const animation = readMotion({ duration: input.duration, tracks: [...kept, ...tracks] }, drawing);
  readRig(rig, drawing, animation);
  return { animation, report };
}

export function addInteractions(drawing: Drawing, input: Motion | undefined, rig: Rig | undefined, spec: unknown): { animation: Motion; report: InteractionReport } {
  if (!input) return bad('Save an animation before adding contact effects to it.');
  const { tracks, report } = compileInteractions(drawing, input, rig, spec);
  const animation = readMotion({ duration: input.duration, tracks: [...input.tracks, ...tracks] }, drawing);
  readRig(rig, drawing, animation);
  return { animation, report };
}

/**
 * Deterministic corrections for what the motion inspection finds. `smooth` softens hard linear or stepped keys of the named
 * parts into eased ones (values and times stay); `clamp` pulls turning keys back inside their rig joint limits. Baked
 * walk and IK tracks are left alone because their feet are solved against their exact keys. Reports what changed.
 */
export function correctMotion(drawing: Drawing, input: Motion | undefined, rig: Rig | undefined, operation: 'smooth' | 'clamp', targets: unknown): { animation: Motion; changed: number } {
  if (!input) return bad('Save an animation before correcting it.');
  if (!Array.isArray(targets) || !targets.length || targets.length > 40 || targets.some(t => typeof t !== 'string')) return bad('Choose the parts to correct.');
  const chosen = new Set(targets as string[]);
  let changed = 0;
  const tracks = input.tracks.map(track => {
    if (!chosen.has(track.target) || track.id?.startsWith('walk-v1-') || track.id?.startsWith('ik-')) return track;
    if (operation === 'smooth') {
      if (!['translate', 'rotate', 'scale'].includes(track.property)) return track;
      const keys = track.keys.map((k, i) => { if (i > 0 && (k.ease === undefined || k.ease === 'linear' || k.ease === 'step')) { changed++; return { ...k, ease: 'smooth' }; } return k; });
      return { ...track, keys };
    }
    const joint = rig?.joints.find(j => j.target === track.target);
    if (track.property !== 'rotate' || !joint || (joint.min === undefined && joint.max === undefined)) return track;
    const keys = track.keys.map(k => { const v = k.value as number; const c = Math.min(joint.max ?? 720, Math.max(joint.min ?? -720, v)); if (c !== v) { changed++; return { ...k, value: c }; } return k; });
    return { ...track, keys };
  });
  if (!changed) return bad(operation === 'smooth' ? 'Nothing to soften: those parts have no hard keys, or are solved walk motion.' : 'Nothing to clamp: those keys are already within their limits.');
  const animation = readMotion({ duration: input.duration, tracks }, drawing);
  readRig(rig, drawing, animation);
  return { animation, changed };
}
