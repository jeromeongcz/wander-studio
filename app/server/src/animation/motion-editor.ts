import { isMotionEasing } from './easing.ts';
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
import { SLOTS } from '../../../shared/src/motion-segments.ts';
import { MAX_OPS, MotionOpError, applyMotionOps, solvedTargets } from '../../../shared/src/motion-ops.ts';
import type { EditorOp } from '../../../shared/src/motion-ops.ts';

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
  const baked = solvedTargets(motion.tracks, isWithinOf(drawing));
  const protectedTargets = new Set(baked);
  for (const id of baked) {
    for (let el = drawing.ids.get(id)?.parent; el; el = el.parent) {
      if (el.attr.id) protectedTargets.add(el.attr.id);
    }
  }
  return protectedTargets;
}

const isWithinOf = (drawing: Drawing) => (node: string, ancestor: string) => {
  const a = drawing.ids.get(node), b = drawing.ids.get(ancestor);
  return !!a && !!b && within(a, b);
};

/** The Motion Editor's manual edits: the shared edit rules, then the same model and rig validation every motion passes. */
export function applyEditorOps(drawing: Drawing, input: Motion, rig: Rig | undefined, ops: unknown): Motion {
  if (!Array.isArray(ops) || !ops.length || ops.length > MAX_OPS || ops.some(op => !op || typeof op !== 'object')) return bad(`Send 1 to ${MAX_OPS} motion edits.`);
  for (const op of ops as Record<string, unknown>[]) {
    if (op.target !== undefined && (typeof op.target !== 'string' || !drawingTarget(drawing, op.target))) return bad('Choose a drawable layer.');
    if (op.op === 'layer' && op.set !== null && (typeof op.set !== 'object' || Array.isArray(op.set))) return bad('Choose the layer settings to change.');
  }
  let edited: Motion;
  try {
    edited = applyMotionOps(input, ops as EditorOp[], isWithinOf(drawing));
  } catch (error) {
    if (error instanceof MotionOpError) return bad(error.message);
    throw error;
  }
  return checked(drawing, edited, rig);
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

/** A curved path's bend moves with its keys: the same change about the same resting pose. */
function bent(key: MotionTrack['keys'][number], rest: number[], scale: (v: [number, number]) => number) {
  return key.via ? { via: [scale([rest[0], key.via[0] - rest[0]]), scale([rest[1], key.via[1] - rest[1]])] as [number, number] } : {};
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
      return { ...key, value, ...bent(key, rest, delta => Math.max(min, Math.min(max, delta[0] + delta[1] * factor))) };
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
    ...previous,
    ...(patch.ease === undefined ? {} : { curve: undefined }),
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
  const segments = input.segments && Object.fromEntries(Object.entries(input.segments).map(([id, subject]) => [id, { ...subject,
    ...Object.fromEntries(SLOTS.filter(slot => subject[slot]).map(slot => {
      const effect = { ...subject[slot]! };
      for (const key of ['start', 'duration', 'delay'] as const) if (effect[key] !== undefined) effect[key] = Math.max(key === 'duration' ? 0.05 : 0, r(effect[key]! * factor));
      // an unset length is one second on the old clock too
      if (slot !== 'main' && effect.duration === undefined) effect.duration = Math.max(0.05, r(factor));
      return [slot, effect];
    })) }]));
  const view = input.view && { keys: input.view.keys.map(k => ({ ...k, time: Math.min(duration, r(k.time * factor)) })) };
  const animation = readMotion({ ...input, duration, tracks, ...(segments ? { segments } : {}), ...(view ? { view } : {}) }, drawing);
  readRig(rig, drawing, animation);
  return animation;
}

/**
 * Physics, contact effects and character interactions are worked out from keyframes and the artwork as drawn. A layer
 * they name that the Motion Editor has placed or given an Intro, Main Motion or Outro (itself, around it or inside it)
 * would be somewhere else on screen, so the effect is refused instead of being computed wrongly.
 */
function unplaced(drawing: Drawing, motion: Motion, spec: unknown) {
  const adjusted = [
    ...Object.entries(motion.layers ?? {}).filter(([, l]) => l.x || l.y || l.rotate || l.scale).map(([id]) => id),
    ...Object.keys(motion.segments ?? {}),
  ];
  if (!adjusted.length) return;
  const named: string[] = [];
  const collect = (value: unknown) => {
    if (typeof value === 'string') { if (drawing.ids.has(value)) named.push(value); }
    else if (value && typeof value === 'object') Object.values(value).forEach(collect);
  };
  collect(spec);
  const related = isWithinOf(drawing);
  const clash = adjusted.find(id => named.some(n => related(n, id) || related(id, n)));
  if (clash) bad(`${clash} has a placement or an Intro, Main Motion or Outro from the Motion Editor, which this effect cannot take into account. Reset it, add the effect, then apply it again.`);
}

/** Add simulated physics (springs, drops, attachments) to a saved clip. The clip's own tracks are kept as they are; the result is validated like any motion. */
export function addPhysics(drawing: Drawing, input: Motion | undefined, rig: Rig | undefined, spec: unknown): { animation: Motion; report: PhysicsReport } {
  if (!input) return bad('Save an animation before adding physics to it.');
  unplaced(drawing, input, spec);
  const { tracks, report } = simulatePhysics(drawing, input, spec);
  const animation = readMotion({ ...input, tracks: [...input.tracks, ...tracks] }, drawing);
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
  const animation = readMotion({ ...base, ...(specs.character !== undefined ? { character: specs.character } : {}), ...(specs.environment !== undefined ? { environment: specs.environment } : {}), ...(specs.camera !== undefined ? { camera: specs.camera } : {}) }, drawing);
  if (animation.tracks.length === base.tracks.length) return bad('That added no motion.');
  readRig(rig, drawing, animation);
  return animation;
}

/** Add contact effects (footprints, dust, splash, shadow, vegetation response) worked out from the clip's own pose. The clip's tracks are kept. */
export function addCharacters(drawing: Drawing, input: Motion | undefined, rig: Rig | undefined, spec: unknown): { animation: Motion; report: CharacterReport } {
  if (!input) return bad('Save an animation before adding character interactions to it.');
  unplaced(drawing, input, spec);
  const { tracks, report, replaces } = compileCharacters(drawing, input, spec);
  const kept = input.tracks.filter((t) => !replaces.includes(`${t.target}|${t.property}`));
  const animation = readMotion({ ...input, tracks: [...kept, ...tracks] }, drawing);
  readRig(rig, drawing, animation);
  return { animation, report };
}

export function addInteractions(drawing: Drawing, input: Motion | undefined, rig: Rig | undefined, spec: unknown): { animation: Motion; report: InteractionReport } {
  if (!input) return bad('Save an animation before adding contact effects to it.');
  unplaced(drawing, input, spec);
  const { tracks, report } = compileInteractions(drawing, input, rig, spec);
  const animation = readMotion({ ...input, tracks: [...input.tracks, ...tracks] }, drawing);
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
      const keys = track.keys.map((k, i) => { if (i > 0 && !k.curve && (k.ease === undefined || k.ease === 'linear' || k.ease === 'step')) { changed++; return { ...k, ease: 'smooth' }; } return k; });
      return { ...track, keys };
    }
    const joint = rig?.joints.find(j => j.target === track.target);
    if (track.property !== 'rotate' || !joint || (joint.min === undefined && joint.max === undefined)) return track;
    const keys = track.keys.map(k => { const v = k.value as number; const c = Math.min(joint.max ?? 720, Math.max(joint.min ?? -720, v)); if (c !== v) { changed++; return { ...k, value: c }; } return k; });
    return { ...track, keys };
  });
  if (!changed) return bad(operation === 'smooth' ? 'Nothing to soften: those parts have no hard keys, or are solved walk motion.' : 'Nothing to clamp: those keys are already within their limits.');
  const animation = readMotion({ ...input, tracks }, drawing);
  readRig(rig, drawing, animation);
  return { animation, changed };
}


/** Local numeric corrections keep the scene clock and rest pose. Solved contact tracks stay protected. */
export function adjustMotion(drawing:Drawing,input:Motion,rig:Rig|undefined,request:Record<string,unknown>){
  const selected=request.scope==='scene'?new Set(input.tracks.map(t=>t.target)):new Set(targetIds(drawing,request.targets));
  if(request.scope!==undefined&&!['scene','selected'].includes(String(request.scope)))return bad('Choose scene-wide or selected-layer correction.');
  const factor=(key:string,min:number,max:number,otherwise=1)=>{const v=request[key]===undefined?otherwise:request[key];if(typeof v!=='number'||!Number.isFinite(v)||v<min||v>max)return bad(`${key} must be between ${min} and ${max}.`);return v;};
  const intensity=factor('intensity',0,6),displacement=factor('displacement',0,6),rotation=factor('rotation',0,6),speed=factor('speed',0.25,4);
  const segment=request.motionDuration===undefined?undefined:factor('motionDuration',0.1,input.duration);
  if(segment!==undefined&&speed!==1)return bad('Choose speed or motion segment duration, not both.');
  if(request.duration!==undefined&&request.duration!==input.duration)return bad('The scene clock is locked to storyboard/audio. Change scene duration there before adjusting synchronized motion.');
  const ease=request.easing;
  if(ease!==undefined&&!isMotionEasing(ease))return bad('Choose a supported easing.');
  const protectedTargets=protectedMotionTargets(drawing,input),changed:string[]=[],skipped:{target:string;reason:string}[]=[];
  const tracks=input.tracks.map(track=>{
    if(!selected.has(track.target))return track;
    if(!numeric.has(track.property)||protectedTargets.has(track.target)){
      skipped.push({target:track.target,reason:protectedTargets.has(track.target)?'Solved walk/IK contacts must be edited in their solver.':'Path, paint and visibility timing stays unchanged.'});return track;
    }
    const requested=(transforms.has(track.property)?intensity:1)*(track.property==='translate'?displacement:track.property==='rotate'?rotation:1);
    const rest=axes(track.keys[0].value),deltas=track.keys.map(k=>axes(k.value).map((v,i)=>v-rest[i]));
    const [min,max]=bounds(track,rig);let applied=requested;
    for(const delta of deltas)delta.forEach((v,i)=>{if(!v)return;applied=Math.min(applied,(v>0?max-rest[i]:rest[i]-min)/Math.abs(v));});
    if(applied<0)return bad('The starting pose exceeds its numeric or rig limits.');
    const start=track.keys[0].time,last=track.keys.at(-1)!.time;
    const scale=segment===undefined?1/speed:segment/(last-start);
    if(start+(last-start)*scale>input.duration+1e-8)return bad(`${track.target}: slower timing extends past the scene. Shorten the motion segment or keep speed at 1; scene/audio duration is preserved.`);
    const keys=track.keys.map(k=>{const values=axes(k.value).map((v,i)=>rest[i]+(v-rest[i])*applied);return {...k,time:start+(k.time-start)*scale,value:Array.isArray(k.value)?values as [number,number]:values[0],...bent(k,rest,([from,delta])=>from+delta*applied),...(ease?{ease:String(ease),curve:undefined}:{})};});
    if(keys.at(-1)!.time<input.duration&&last===input.duration){
      if(keys.length>=80)return bad('There is no room for the final hold key. Reduce keys before changing speed.');
      keys.push({...keys.at(-1)!,time:input.duration});
    }
    if(JSON.stringify(keys)!==JSON.stringify(track.keys))changed.push(`${track.target}:${track.property}`);
    return {...track,keys};
  });
  if(!changed.length)return bad('No eligible track changed. Select an unprotected numeric track or change a correction control.');
  return {animation:checked(drawing,{...input,tracks},rig),report:{changed,skipped,sceneDuration:input.duration}};
}

export type DepthPlane='background'|'middle'|'foreground';
export function parallaxOrder(drawing:Drawing,selection:unknown,depths:unknown):string[]{
  const targets=targetIds(drawing,selection);
  if(!depths||typeof depths!=='object'||Array.isArray(depths))return bad('Assign background, middle or foreground to each parallax layer.');
  const ranks={background:0,middle:1,foreground:2};
  const assigned=depths as Record<string,DepthPlane>;
  if(Object.keys(assigned).some(id=>!targets.includes(id))||targets.some(id=>!['background','middle','foreground'].includes(assigned[id])))return bad('Each selected parallax layer needs an explicit depth plane.');
  const ordered=targets.slice().sort((a,b)=>drawing.root.children.indexOf(drawing.ids.get(a)!)-drawing.root.children.indexOf(drawing.ids.get(b)!));
  if(ordered.some(id=>drawing.ids.get(id)?.parent!==drawing.root||drawing.ids.get(id)?.tag!=='g'))return bad('Parallax requires top-level SVG groups.');
  for(let i=1;i<ordered.length;i++)if(ranks[assigned[ordered[i]]]<ranks[assigned[ordered[i-1]]])return bad('Depth assignments conflict with SVG paint order. Set planes back to front; the artwork will not be reordered automatically.');
  if(new Set(targets.map(id=>assigned[id])).size<2)return bad('Use at least two distinct depth planes for parallax.');
  return ordered;
}

export function correctionCandidate(drawing:Drawing,input:Motion,rig:Rig|undefined,request:Record<string,unknown>){
  if(request.operation==='adjust')return adjustMotion(drawing,input,rig,request);
  if(request.operation==='amplify')return amplifyMotion(drawing,input,rig,request.targets,request.multiplier);
  if(request.operation==='preset'){
    const selection=request.preset==='parallax'?parallaxOrder(drawing,request.targets,request.depths):request.targets;
    let animation=addMotionPreset(drawing,input,rig,input.duration,request.preset,selection);
    if(request.preset==='parallax'){
      const depths=request.depths as Record<string,DepthPlane>,ranks={background:1,middle:2,foreground:3};
      const ids=new Set(selection as string[]);
      animation=checked(drawing,{...animation,tracks:animation.tracks.map(t=>ids.has(t.target)&&!input.tracks.some(old=>old.target===t.target&&old.property===t.property)?{...t,keys:t.keys.map(k=>({...k,value:Array.isArray(k.value)?[(k.value[0]===0?0:drawing.size[0]*0.045*ranks[depths[t.target]]/3),k.value[1]] as [number,number]:k.value}))}:t)},rig);
    }
    if(request.intensity!==undefined&&request.intensity!==1){const added=animation.tracks.filter(t=>!input.tracks.some(old=>old.target===t.target&&old.property===t.property));const corrected=adjustMotion(drawing,{duration:input.duration,tracks:added},rig,{scope:'selected',targets:selection,intensity:request.intensity});animation=checked(drawing,{...input,tracks:[...input.tracks,...corrected.animation.tracks]},rig);}
    return {animation,report:{changed:(selection as string[]).map(id=>`${id}:${request.preset}`),skipped:[]}};
  }
  return bad('Choose adjust, amplify or a local secondary-motion preset.');
}
