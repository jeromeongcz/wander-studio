import { isLegacyEasingError, isMotionResponseStage } from '../../../shared/src/motion-easing.ts';
import { applyEditorOps, correctionCandidate } from './motion-editor.ts';
import { RATINGS, SAMPLE_FPS, THRESHOLDS, movingTargets, rateSubject, sampleSubjects, sampleTimes } from './measure.ts';
import { runChecks } from './checks.ts';
import { segmentProblem } from '../../../shared/src/motion-segments.ts';
import type { Segments } from '../../../shared/src/motion-segments.ts';
import { inspectMotion as inspectSampledMotion } from './motion-inspection.ts';
import { policyFor } from '../workflow.ts';
import { sceneDirectionFingerprint, fingerprint } from '../dependencies.ts';
import { createHash, randomUUID } from 'node:crypto';
import { specText } from '../style-spec.ts';
import type { StyleSpec } from '../style-spec.ts';
import { mkdir, mkdtemp, readFile, rm, lstat, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { EngineError, canonical } from '../engine.ts';
import type { Job, JobCtx } from '../jobs.ts';
import { sha256File } from '../media.ts';
import type { TextLLMProvider } from '../providers/llm/types.ts';
import type { Studio } from '../services.ts';
import type { StoryboardContent } from '../studios/storyboard.ts';
import { FRAME } from '../research/sketch.ts';
import { bad, canonicalArtwork, drawFrame, drawingTarget, parseArtwork, prepareFrameRenderer, readMotion, readRig } from './model.ts';
import { ANIMATED_SVG_PRESETS, animatedSvgRenderPreference, animatedSvgRenderCacheMatches, renderAnimatedSvg, renderAnimatedSvgFrame, type AnimatedSvgBackend } from './render.ts';
import { generateAnimatedArtwork, generateAnimatedScene, readGeneratedMotion, type GenerateAnimatedSceneOptions, type ImageReference } from './generate.ts';
import { buildAnimatedSketchPrompt } from './prompts.ts';
import { combineCharacterRigs, extractCharacter, placeCharacter, selectCharacterRig } from './character-rig.ts';
import { bindMotionClip, exportMotionClip } from './motion-clip.ts';
import { inspectMotion, poseAt } from './pose.ts';
import { inspectShapes } from './shape-inspect.ts';
import { inspectFraming, suggestTracking } from '../render/camera-framing.ts';
import type { Camera } from '../render/motion.ts';
import { buildMotionTimeline } from './motion-timeline.ts';
import { buildCorrectionPrompt, parseCorrectionAnswer } from './ai-correction.ts';
import { requireBudget } from '../ai-budget.ts';
import { rigCoverage } from './rig-coverage.ts';
import { suggestFromPlan, mapActionsToRig } from './plan-motion.ts';
import { suggestSecondary } from './secondary.ts';
import { replaceColour, optimizeSvg, transformLayer,reorderLayer,groupLayers,ungroupLayer} from './svg-edit.ts';
import { editRig } from './rig-edit.ts';
import type { Rig } from './model.ts';
import type { SceneDirection } from '../studios/animation-direction.ts';
import { correctMotion, addCharacters, addInteractions, addMotionPreset, addPhysics, addProcedural, amplifyMotion, editMotionKey, retimeMotion } from './motion-editor.ts';
import { suggestDialogueCues } from './dialogue-timing.ts';
import { ANIMATED_OPTIONAL_STAGES, readAnimatedGenerationControls, readTimedMouthCues } from './generation-controls.ts';

export const animatedSvgDefaults = {mode:'static',quality:'professional',style:'dark-folklore',fps:30,complexity:'standard',character:true,environment:true,dialogue:false,camera:true,detail:70,strategy:'multi-pass',advancedShading:true,visualReview:true,reuseApproved:true,customDirection:''} as const;
const styles = 'archival-sepia dark-folklore cinematic-25d professional-cartoon anime folklore graphic-novel watercolor documentary motion-graphics minimalist historical-graphic-novel cinematic-anime painterly-storybook engraved-horror custom'.split(' ');
export function readSettings(o: Record<string,unknown> = {}) {
  const options = (k:keyof typeof animatedSvgDefaults, allowed:readonly unknown[]) => {
    const v=o[k]??animatedSvgDefaults[k];if(!allowed.includes(v))return bad('Invalid animation '+k+'.');return v;
  };
  const flag = (k:keyof typeof animatedSvgDefaults) => options(k,[true,false]) as boolean;
  const detail=o.detail??70;
  if(typeof detail!=='number'||!Number.isInteger(detail)||detail<0||detail>100)return bad('Detail must be from 0 to 100.');
  return {...readAnimatedGenerationControls(o),mode:options('mode',['static','animated','mixed']) as 'static'|'animated'|'mixed',quality:options('quality',['draft','standard','professional','studio']) as 'draft'|'standard'|'professional'|'studio',style:options('style',styles) as string,fps:options('fps',[24,30,60]) as 24|30|60,complexity:options('complexity',['basic','standard','advanced']) as 'basic'|'standard'|'advanced',character:flag('character'),environment:flag('environment'),dialogue:flag('dialogue'),camera:flag('camera'),detail,strategy:options('strategy',['single-pass','multi-pass']) as 'single-pass'|'multi-pass',advancedShading:flag('advancedShading'),visualReview:flag('visualReview'),reuseApproved:flag('reuseApproved'),customDirection:str(o.customDirection,2000)};
}
function str(v:unknown,max:number){if(v===undefined||v===null)return '';if(typeof v!=='string'||v.length>max)return bad('Animation text exceeds its allowed length.');return v.trim();}
function json(v:unknown,limit:number){if(v===undefined||v===null)return undefined;const x=JSON.stringify(v);if(x.length>limit)return bad('Animation metadata exceeds its allowed size.');return JSON.parse(x) as unknown;}
const generationOperations=['scene','artwork','motion','refine-motion'] as const;
type GenerationOperation=(typeof generationOperations)[number];
type ArtworkSource={kind:'still';assetId:string;sha256:string}|{kind:'animated';revision:string;sha256:string};
type Draft = {svg:string;easingWarnings?:string[];animation?:ReturnType<typeof readMotion>;rig?:unknown;scene?:unknown;passes?:unknown;provider?:string};
function savedEasingStage(job: Job): string | undefined {
  if (job.kind !== 'animated_svg_generate' || job.state !== 'failed' || job.params.operation !== 'motion'
    || job.error?.code !== 'VALIDATION' || !isLegacyEasingError(job.error.message)) return;
  return job.checkpoints?.find(stage => stage.state === 'complete' && isMotionResponseStage(stage.stage))?.stage;
}
type CapturedPrompts = Partial<Record<'baseArtwork'|'motion',string>>;
type VerifiedOutput = {token:string;sha256:string;bytes:number};
/** Motion edit history of one artwork: revision ids only, the revisions themselves are never rewritten. */
type EditHistory = {original:string;undo:string[];redo:string[]};
/** History after an ordinary edit of `source`: it can be undone, and anything that had been undone is dropped. */
const edited=(source:{revision:string;history?:EditHistory}):EditHistory=>({original:source.history?.original??source.revision,undo:[...(source.history?.undo??[]),source.revision].slice(-100),redo:[]});
/** What a person set in the Motion Editor and a replacement motion keeps: placements, and segments that still fit. */
function personal(previous:{layers?:unknown;segments?:Segments;view?:{keys:{time:number}[]}}|undefined,duration:number|undefined){
  const view=previous?.view&&typeof duration==='number'&&previous.view.keys.every(k=>k.time<=duration)?previous.view:undefined;
  const segments=Object.entries(previous?.segments??{}).filter(([,subject])=>typeof duration==='number'&&!segmentProblem(subject,duration));
  return {...(previous?.layers?{layers:previous.layers}:{}),...(segments.length?{segments:Object.fromEntries(segments)}:{}),...(view?{view}:{})};
}
const HISTORY_OPS=new Set(['editor','undo','redo','restore-original','restore-revision']);
type Stored = Draft & {history?:EditHistory;dependencyInputs?:{direction:string;motion:string};motionDepths?:Record<string,import('./motion-editor.ts').DepthPlane>;motionCorrection?:unknown;verifiedOutput?:VerifiedOutput;cameraBaked?:boolean;artworkHash?:string;artworkApproved?:boolean;artworkSource?:ArtworkSource;parentRevision?:string;prompts?:CapturedPrompts;sourceFingerprint?:string; revision:string;state:'draft'|'approved'|'rendered'|'attached';duration:number;layers:string[];assetId?:string;video?:{width:number;height:number;fps:number;frames:number;durationSeconds:number;backend?:AnimatedSvgBackend}};
type LibraryItem={id:string;revision:string;name:string;kind:string;groupId:string;createdAt:string;svg:string;rig_json:string|null};
type Key = ReturnType<AnimatedSvgStudio['locate']>;
/** One local motion edit on in-memory motion (no storage). Shared by the motion editor and the AI correction, so both go through the same validation. */
export function applyEditOp(drawing:ReturnType<typeof parseArtwork>,current:ReturnType<typeof readMotion>|undefined,rig:ReturnType<typeof readRig>,duration:number,request:Record<string,unknown>):{animation:NonNullable<Stored['animation']>;report?:ReturnType<typeof amplifyMotion>['report']} {
  switch (request.operation) {
    case 'preset':
      return {animation:addMotionPreset(drawing,current,rig,duration,request.preset,request.targets)};
    case 'amplify': {
      if (!current) return bad('Save an animation before strengthening its motion.');
      const result = amplifyMotion(drawing,current,rig,request.targets,request.multiplier);
      return {animation:result.animation,report:result.report};
    }
    case 'smooth':
    case 'clamp':
      return {animation:correctMotion(drawing,current,rig,request.operation,request.targets).animation};
    case 'characters':
      return {animation:addCharacters(drawing,current,rig,request.characters).animation};
    case 'interactions':
      return {animation:addInteractions(drawing,current,rig,request.interactions).animation};
    case 'procedural':
      return {animation:addProcedural(drawing,current,rig,duration,{character:request.character,environment:request.environment,camera:request.camera})};
    case 'physics':
      return {animation:addPhysics(drawing,current,rig,request.physics).animation};
    case 'editor':
      if (!current) return bad('Save an animation before editing it.');
      {
        const animation = applyEditorOps(drawing,current,rig,request.ops);
        if (canonical(animation) === canonical(current)) return bad('That edit changes nothing.');
        return {animation};
      }
    case 'retime':
      if (!current) return bad('Save an animation before retiming it.');
      return {animation:retimeMotion(drawing,current,rig,request.duration)};
    case 'keyframe': {
      if (!current) return bad('Save an animation before editing its keyframes.');
      const animation = editMotionKey(drawing,current,rig,request);
      if (canonical(animation) === canonical(current)) return bad('Change the time, value or easing before saving.');
      return {animation};
    }
    default:
      return bad('Choose a local motion edit.');
  }
}

/** A per-generation override from a request: only a model and/or a reasoning effort, nothing else. */
export function overrideOf(v:unknown):{model?:string;reasoning?:string}|undefined{
  if(v===undefined||v===null)return undefined;
  if(typeof v!=='object'||Array.isArray(v))return bad('An AI override is {model, reasoning}.');
  const o=v as Record<string,unknown>;
  if(Object.keys(o).some(x=>x!=='model'&&x!=='reasoning'))return bad('An AI override can only set a model and a reasoning effort.');
  return {...(o.model!==undefined?{model:o.model as string}:{}),...(o.reasoning!==undefined?{reasoning:o.reasoning as string}:{})};
}
export class AnimatedSvgStudio {
  private s:Studio;
  private referenceBatches=new Map<string,{provider:TextLLMProvider;model?:string;reasoning?:string;images:ImageReference[];settings:ReturnType<typeof readSettings>}>();
  private corrections=new Map<string,{key:string;revision:string;storyboardVersion:string|null;animation:ReturnType<typeof readMotion>;request:Record<string,unknown>;inspection:Awaited<ReturnType<typeof inspectSampledMotion>>;expires:number}>();
  private verifiedFiles=new Map<string,{stamp:string;confirmed:Promise<string>}>();
  private previews=new Map<string,{bytes:Buffer;until:number}>();
  private cueAnalysisActive=false;
  private previewsInFlight=new Map<string,Promise<Buffer>>();
  constructor(studio:Studio){this.s=studio;}
  settings(projectId:string,b:Record<string,unknown>){
    const p=this.s.engine.getProject(projectId);const settings=readSettings(b);
    this.s.engine.db.prepare('UPDATE projects SET settings_json=? WHERE id=?').run(JSON.stringify({...p.settings,animatedSvg:settings}),p.id);return settings;
  }
  locate(id:string,index:number){
    const a=this.s.engine.get(id);
    if(a.kind!=='storyboard')throw new EngineError('NOT_FOUND','Storyboard not found.');
    const c=this.s.engine.getContent(a.id) as StoryboardContent|null;
    const scene=Number.isInteger(index)&&index>=0?c?.scenes[index]:undefined;
    if(!scene?.scene_id)throw new EngineError('NOT_FOUND','Save the storyboard scene first.');
    const project=this.s.engine.getProject(a.project_id);
    const format=(project.settings.formats as string[]|undefined)?.[0]??'vertical_9x16';
    return {a,scene,sceneId:scene.scene_id,project,format,index,size:FRAME[format]??FRAME.vertical_9x16,total:c!.scenes.length,styleNotes:[c!.style_notes,specText((project.settings as {styleSpec?:StyleSpec}).styleSpec)].filter(Boolean).join('\n')+(scene.scene_id&&this.s.characterText(a.project_id,scene.scene_id)?'\n'+this.s.characterText(a.project_id,scene.scene_id):'')};
  }
  private get(k:Key):Stored|null {
    const row=this.s.engine.db.prepare('SELECT package_json FROM animated_svg_scenes WHERE storyboard_id=? AND scene_id=?').get(k.a.id,k.sceneId) as {package_json:string}|undefined;
    return row?JSON.parse(row.package_json) as Stored:null;
  }
  /** Compare the scene's saved rig with the joints its Animation Direction planned. Read-only. */
  rigCoverage(id:string,index:number){
    const k=this.locate(id,index),e=this.get(k);
    const [dirArt]=this.s.engine.list(k.project.id,{kind:'animation_direction'});
    const dir=dirArt?this.s.engine.getContent(dirArt.id) as {scenes?:SceneDirection[]}|null:null;
    const plan=dir?.scenes?.find(s=>s.scene_id===k.sceneId);
    let rig:Rig|undefined;
    if(e?.rig){const d=parseArtwork(e.svg);rig=readRig(e.rig,d,e.animation?readMotion(e.animation,d):{duration:e.duration,tracks:[]});}
    return rigCoverage(plan?.joints,rig);
  }
  /** What the Animation Direction plan implies for this scene's artwork (fixed rules, no AI). Read-only; applying it is a normal motion edit. */
  planMotion(id:string,index:number){
    const k=this.locate(id,index),e=this.get(k);
    if(!e)throw new EngineError('NOT_FOUND','This scene has no animation yet.');
    const [dirArt]=this.s.engine.list(k.project.id,{kind:'animation_direction'});
    const dir=dirArt&&dirArt.current_version_id?this.s.engine.getContent(dirArt.id) as {scenes?:SceneDirection[]}|null:null;
    return suggestFromPlan(parseArtwork(e.svg),dir?.scenes?.find(s=>s.scene_id===k.sceneId),e.duration);
  }
  /** Which rig joints the plan's actions involve (a report; no motion is generated). */
  actionRigMap(id:string,index:number){
    const k=this.locate(id,index),e=this.get(k);
    if(!e?.rig)throw new EngineError('NOT_FOUND','This scene has no rig yet.');
    const [dirArt]=this.s.engine.list(k.project.id,{kind:'animation_direction'});
    const dir=dirArt&&dirArt.current_version_id?this.s.engine.getContent(dirArt.id) as {scenes?:SceneDirection[]}|null:null;
    const drawing=parseArtwork(e.svg),motion=e.animation?readMotion(e.animation,drawing):{duration:e.duration,tracks:[]};
    const rig=readRig(e.rig,drawing,motion);
    return {actions:mapActionsToRig(dir?.scenes?.find(s=>s.scene_id===k.sceneId),(rig?.joints??[]).map(j=>({id:j.id,target:j.target})))};
  }
  /** Follow-through springs for the scene's hair and clothing, from its own artwork and motion (fixed rules). Read-only. */
  secondaryMotion(id:string,index:number){
    const k=this.locate(id,index),e=this.get(k);
    if(!e?.animation)throw new EngineError('NOT_FOUND','This scene has no saved animation to add follow-through to.');
    const [dirArt]=this.s.engine.list(k.project.id,{kind:'animation_direction'});
    const dir=dirArt&&dirArt.current_version_id?this.s.engine.getContent(dirArt.id) as {scenes?:SceneDirection[]}|null:null;
    const drawing=parseArtwork(e.svg);
    return suggestSecondary(drawing,readMotion(e.animation,drawing),dir?.scenes?.find(s=>s.scene_id===k.sceneId)?.physics?.wind);
  }
  /** Fingerprints of a scene's saved rig and motion (null when it has no animation), for dependency tracking. Read-only. */
  fingerprints(storyboardId:string,sceneId:string):{rig:string;motion:string}|null{
    const row=this.s.engine.db.prepare('SELECT package_json FROM animated_svg_scenes WHERE storyboard_id=? AND scene_id=?').get(storyboardId,sceneId) as {package_json:string}|undefined;
    if(!row)return null;
    const e=JSON.parse(row.package_json) as Stored;
    if(!e.animation)return null;
    const hash=(v:unknown)=>createHash('sha256').update(canonical(v??null)).digest('hex');
    return {rig:hash(e.rig),motion:hash(e.animation)};
  }
  list(id:string){
    const a=this.s.engine.get(id);if(a.kind!=='storyboard')throw new EngineError('NOT_FOUND','Storyboard not found.');
    const c=this.s.engine.getContent(id) as StoryboardContent|null;
    return (c?.scenes??[]).map((_,i)=>{
      const entry=this.get(this.locate(id,i));
      if(!entry)return null;
      const {prompts,verifiedOutput:_privateOutput,...metadata}=entry;
      return {...metadata,hasArtworkPrompt:!!prompts?.baseArtwork,hasMotionPrompt:!!prompts?.motion};
    });
  }
  private check(k:Key,revision:unknown,initial=false) {
    const now=this.locate(k.a.id,k.index);
    if(now.sceneId!==k.sceneId)throw new EngineError('STALE','The scene moved. Refresh the storyboard.');
    const entry=this.get(k);
    if(!entry && initial && (revision===undefined||revision===null||revision===''))return null;
    if(!entry || revision!==entry.revision)throw new EngineError('STALE','This animation changed. Refresh it first.');
    return entry;
  }
  private put(k:Key,e:Stored){
    if (!e.dependencyInputs) {
      const direction=sceneDirectionFingerprint(this.s.engine,k.a,k.sceneId);
      e={...e,dependencyInputs:{direction,motion:fingerprint({direction,duration:k.scene.target_duration,animation:k.scene.animation_plan})}};
    }
    const db=this.s.engine.db, serialized=JSON.stringify(e);
    db.exec('SAVEPOINT wander_animated_revision');
    try {
      db.prepare('INSERT INTO animated_svg_revisions(storyboard_id,scene_id,revision,package_json) VALUES (?,?,?,?) ON CONFLICT(storyboard_id,scene_id,revision) DO UPDATE SET package_json=excluded.package_json')
        .run(k.a.id,k.sceneId,e.revision,serialized);
      db.prepare('INSERT INTO animated_svg_scenes(storyboard_id,scene_id,package_json) VALUES(?,?,?) ON CONFLICT(storyboard_id,scene_id) DO UPDATE SET package_json=excluded.package_json')
        .run(k.a.id,k.sceneId,serialized);
      db.exec('RELEASE wander_animated_revision');
    }catch(e){db.exec('ROLLBACK TO wander_animated_revision; RELEASE wander_animated_revision');throw e;}
    return e;
  }
  private assertNoAnimationWork(projectId:string){
    const row=this.s.engine.db.prepare("SELECT 1 FROM jobs WHERE project_id=? AND kind IN ('animated_svg_generate','animated_svg_render') AND state IN ('queued','running') LIMIT 1").get(projectId);
    if(row)throw new EngineError('BUSY','Wait for queued animation jobs to finish before attaching a clip.');
  }
  private revision(k:Key,revision:string):Stored{
    const row=this.s.engine.db.prepare('SELECT package_json FROM animated_svg_revisions WHERE storyboard_id=? AND scene_id=? AND revision=?')
      .get(k.a.id,k.sceneId,revision) as {package_json:string}|undefined;
    if(!row)throw new EngineError('NOT_FOUND','That scene revision was not found.');
    return JSON.parse(row.package_json);
  }
  history(id:string,i:number){
    const k=this.locate(id,i),current=this.get(k)?.revision;
    const rows=this.s.engine.db.prepare("SELECT revision,saved_at,json_extract(package_json,'$.state') AS state,json_extract(package_json,'$.parentRevision') AS parentRevision,json_extract(package_json,'$.artworkHash') AS artworkHash,json_type(package_json,'$.animation')='object' AS hasAnimation,json_type(package_json,'$.video')='object' AS hasVideo FROM animated_svg_revisions WHERE storyboard_id=? AND scene_id=? ORDER BY rowid DESC LIMIT 50").all(id,k.sceneId);
    return rows.map(row=>({...row,current:row.revision===current}));
  }
  private fingerprint(k:Key){const {scene_id:_,order_index:__,...scene}=k.scene;return createHash('sha256').update(JSON.stringify({format:k.format,scene})).digest('hex');}
  private current(k:Key,e:Stored){
    if(e.dependencyInputs){
      const direction=sceneDirectionFingerprint(this.s.engine,k.a,k.sceneId);
      if(e.dependencyInputs.direction!==direction || e.animation && e.dependencyInputs.motion!==fingerprint({direction,duration:k.scene.target_duration,animation:k.scene.animation_plan}))throw new EngineError('STALE','Scene artwork or motion inputs changed. Revalidate or generate a new draft.');
      return;
    }
    if(e.sourceFingerprint&&e.sourceFingerprint!==this.fingerprint(k))throw new EngineError('STALE','Storyboard direction changed. Edit or reimport the animation as a new draft before using it.');
  }
  private savePackage(k:Key,b:Record<string,unknown>,internal:{passes?:unknown;provider?:string;prompts?:CapturedPrompts;artworkOnly?:boolean;artworkApproved?:boolean;artworkSource?:ArtworkSource}={}) {
    const previous=this.check(k,b.revision,true);
    const d=parseArtwork(b.svg), svg=canonicalArtwork(d);
    const easingWarnings:string[]=[];
    const animation=internal.artworkOnly?undefined:readMotion(b.animation,d,message=>{if(easingWarnings.length<12)easingWarnings.push(message);});
    const rig=readRig(b.rig,d,animation??{duration:1,tracks:[]});
    const layers=[...d.ids].filter(([,el])=>el.tag==='g').map(([id])=>id);
    // a replacement motion on the very same artwork and rig can still be undone; new artwork starts a new trail
    const history=previous?.animation&&animation&&previous.svg===svg&&canonical(previous.rig)===canonical(rig)?edited(previous):undefined;
    return this.put(k,{history,svg,animation,rig,...(easingWarnings.length?{easingWarnings}:{}),scene:json(b.scene,64_000),passes:json(internal.passes,36_000),provider:internal.provider,prompts:internal.prompts,
      sourceFingerprint:this.fingerprint(k),revision:randomUUID(),parentRevision:previous?.revision,state:'draft',duration:animation?.duration??Math.min(60,Math.max(0.1,k.scene.target_duration??5)),layers,
      artworkHash:createHash('sha256').update(svg).digest('hex'),artworkApproved:internal.artworkApproved??false,artworkSource:internal.artworkSource});
  }
  import(id:string,i:number,b:Record<string,unknown>,internal?:{passes?:unknown;provider?:string;prompts?:CapturedPrompts;artworkSource?:ArtworkSource}) {
    return this.savePackage(this.locate(id,i),b,{...internal,artworkOnly:b.artworkOnly===true});
  }
  restoreRevision(id:string,i:number,b:Record<string,unknown>){
    const k=this.locate(id,i);
    if(typeof b.sourceRevision!=='string')return bad('Choose a previously saved revision.');
    const source=this.revision(k,b.sourceRevision);
    return this.savePackage(k,{svg:source.svg,animation:source.animation,rig:source.rig,scene:source.scene,revision:b.revision},
      {artworkOnly:!source.animation,provider:source.provider,artworkSource:{kind:'animated',revision:source.revision,sha256:source.artworkHash??createHash('sha256').update(source.svg).digest('hex')}});
  }
  /** Deterministic artwork edits (colour replacement, optimization, move or scale a layer). A new draft revision; the artwork must be approved again. */
  editArtwork(id:string,i:number,b:Record<string,unknown>){
    const k=this.locate(id,i),source=this.check(k,b.revision)!;
    this.current(k,source);
    this.assertNoAnimationWork(k.project.id);
    let svg:string,summary:string;
    const tracked=source.animation?[...new Set((source.animation as {tracks:{target:string}[]}).tracks.map(t=>t.target))]:[];
    switch(b.operation){
      case 'replace-colour':{const r=replaceColour(source.svg,b.from,b.to,b.tolerance??0);svg=r.svg;summary=`Replaced ${r.replaced} use${r.replaced===1?'':'s'} of ${String(b.from)}.`;break;}
      case 'optimize':{const r=optimizeSvg(source.svg);if(!r.changes.length)return bad('The markup is already as small as this can make it.');svg=r.svg;summary=`${r.changes.join(' ')} ${r.bytes_before} to ${r.bytes_after} bytes.`;break;}
      case 'transform-layer':{const r=transformLayer(source.svg,b.target,{dx:b.dx,dy:b.dy,scale:b.scale,about:b.about},tracked);svg=r.svg;summary=`${String(b.target)} ${r.applied}.`;break;}
      case 'reorder-layer':case 'group-layers':case 'ungroup-layer':{
        const drawing=parseArtwork(source.svg);
        const m=source.animation as {tracks:{target:string}[];layers?:object;segments?:object}|undefined;
        const used=new Set([...tracked,...Object.keys(m?.layers??{}),...Object.keys(m?.segments??{}),...((source.rig as {joints?:{target:string}[]}|undefined)?.joints??[]).map(j=>j.target)]);
        const r=b.operation==='reorder-layer'?reorderLayer(drawing,b.target,b.to):b.operation==='group-layers'?groupLayers(drawing,b.targets,b.name):ungroupLayer(drawing,b.target,used);
        svg=canonicalArtwork(drawing);summary=r.summary;break;
      }
      default:return bad('Choose replace-colour, optimize, transform-layer, reorder-layer, group-layers or ungroup-layer.');
    }
    const result=this.savePackage(k,{svg,animation:source.animation,rig:source.rig,scene:source.scene,revision:b.revision},{artworkOnly:!source.animation,provider:source.provider});
    return {...result,summary};
  }
  /** A rig joint edit. The rig is part of the artwork, so the result is a new draft whose artwork needs approval again. */
  editJoint(id:string,i:number,b:Record<string,unknown>){
    const k=this.locate(id,i),source=this.check(k,b.revision)!;
    this.current(k,source);
    this.assertNoAnimationWork(k.project.id);
    const drawing=parseArtwork(source.svg),motion=source.animation?readMotion(source.animation,drawing):undefined;
    const rig=readRig(source.rig,drawing,motion??{duration:source.duration,tracks:[]});
    const done=editRig(drawing,motion,rig,b.change);
    const result=this.savePackage(k,{svg:source.svg,animation:done.animation,rig:done.rig,scene:source.scene,revision:b.revision},{artworkOnly:!done.animation,provider:source.provider});
    return {...result,summary:done.summary};
  }
  /** One saved revision's motion, for viewing and comparing. Read-only. */
  revisionMotion(id:string,i:number,revision:string){
    const k=this.locate(id,i),current=this.get(k),found=this.revision(k,revision);
    return {revision:found.revision,state:found.state,animation:found.animation??null,sameArtwork:!!current&&found.svg===current.svg&&canonical(found.rig)===canonical(current.rig)};
  }
  revalidateComponents(id:string,i:number,b:Record<string,unknown>){
    return this.s.engine.tx(()=>{
      const k=this.locate(id,i),e=this.check(k,b.revision)!;
      if(b.snapshot!==this.s.engine.dependencies.graph(k.project.id).snapshot)throw new EngineError('STALE_DEPENDENCY','Project changed after preview. Refresh the impact preview.');
      if(!Array.isArray(b.components)||!b.components.length||!b.components.every(c=>['artwork','rig','motion'].includes(c)))return bad('Choose artwork, rig or motion to retain. Renders must be verified again locally.');
      const selected=new Set(b.components);
      const direction=sceneDirectionFingerprint(this.s.engine,k.a,k.sceneId);
      if(!selected.has('artwork')&&e.dependencyInputs?.direction!==direction)return bad('Revalidate the stale artwork first.');
      const d=parseArtwork(e.svg);
      const animation=e.animation?readMotion(e.animation,d):undefined;
      readRig(e.rig,d,animation??{duration:e.duration,tracks:[]});
      if(selected.has('motion')&&(!animation||animation.duration!==k.scene.target_duration))return bad('Motion duration differs from the scene. Adjust it in Motion before revalidating.');
      const {video:_video,verifiedOutput:_output,assetId:_asset,...source}=e;
      return this.put(k,{...source,revision:randomUUID(),parentRevision:e.revision,state:'draft',artworkApproved:selected.has('artwork')?false:e.artworkApproved,
        sourceFingerprint:this.fingerprint(k),dependencyInputs:{direction:selected.has('artwork')?direction:e.dependencyInputs!.direction,
          motion:selected.has('motion')?fingerprint({direction,duration:k.scene.target_duration,animation:k.scene.animation_plan}):e.dependencyInputs?.motion??'unverified'}});
    });
  }
  copyApprovedStill(id:string,i:number,revision:unknown){
    const k=this.locate(id,i);this.check(k,revision,true);
    const art=this.s.engine.list(k.project.id,{kind:'scene_asset'}).find(x=>x.scene_id===k.sceneId);
    const primary=art&&this.s.engine.getContent(art.id) as {primary_asset_id?:string}|null|undefined;
    if(art?.state!=='approved'||!primary?.primary_asset_id)return bad('Approve a still illustration for this scene first.');
    const asset=this.s.assets.get(primary.primary_asset_id);
    if(asset.project_id!==k.project.id||asset.type!=='illustration'||asset.approval_status!=='approved')return bad('The approved primary asset is not a project still illustration.');
    const src=this.s.engine.db.prepare('SELECT svg,source_hash FROM storyboard_svg_sources WHERE asset_id=?').get(asset.id) as {svg:string;source_hash:string}|undefined;
    if(!src)throw new EngineError('NOT_FOUND','This still has no saved editable SVG. Import the original SVG or draw it again before copying.');
    if(createHash('sha256').update(src.svg).digest('hex')!==src.source_hash)return bad('The retained still source did not match its recorded hash.');
    return this.savePackage(k,{svg:src.svg,revision},{artworkOnly:true,artworkSource:{kind:'still',assetId:asset.id,sha256:src.source_hash}});
  }
  exportClip(id:string,i:number,b:Record<string,unknown>){
    const k=this.locate(id,i),e=this.check(k,b.revision)!;
    this.current(k,e);
    if(!e.animation||e.state==='draft')return bad('Approve the motion before exporting a reusable clip.');
    const drawing=parseArtwork(e.svg);
    return exportMotionClip(readMotion(e.animation,drawing),drawing,b.roles);
  }
  motionLibrary(){
    return this.s.engine.db.prepare('SELECT id,name,source_revision,created_at FROM animated_motion_library ORDER BY rowid DESC LIMIT 200').all();
  }
  motionLibraryClip(id:string){
    const row=this.s.engine.db.prepare('SELECT clip_json FROM animated_motion_library WHERE id=?').get(id) as {clip_json:string}|undefined;
    if(!row)throw new EngineError('NOT_FOUND','That reusable motion was not found.');
    return JSON.parse(row.clip_json) as unknown;
  }
  saveMotionClip(id:string,i:number,b:Record<string,unknown>){
    const clip=this.exportClip(id,i,b),name=str(b.name,100);
    if(!name)return bad('Name the reusable motion preset.');
    const count=this.s.engine.db.prepare('SELECT COUNT(*) AS n FROM animated_motion_library').get() as {n:number};
    if(count.n>=200)return bad('The reusable motion library is full. Export the motion as JSON instead.');
    const entry={id:randomUUID(),name,source_revision:b.revision as string};
    this.s.engine.db.prepare('INSERT INTO animated_motion_library(id,name,source_revision,clip_json) VALUES (?,?,?,?)')
      .run(entry.id,entry.name,entry.source_revision,JSON.stringify(clip));
    return entry;
  }
  bindClip(id:string,i:number,b:Record<string,unknown>){
    const k=this.locate(id,i),e=this.check(k,b.revision)!;
    this.current(k,e);
    if(!e.artworkApproved)return bad('Approve the destination artwork before binding motion.');
    const drawing=parseArtwork(e.svg);
    if(b.translationScale!==undefined&&typeof b.translationScale!=='number')return bad('Translation scale must be a number.');
    const animation=bindMotionClip(typeof b.libraryClipId==='string'?this.motionLibraryClip(b.libraryClipId):b.clip,drawing,{bindings:b.bindings,duration:Math.min(60,Math.max(0.1,k.scene.target_duration??5)),translationScale:b.translationScale});
    return this.savePackage(k,{svg:e.svg,animation:{...animation,...personal(e.animation,animation.duration)},rig:e.rig,revision:e.revision,scene:{artwork:(e.scene as {artwork?:unknown}|undefined)?.artwork??(e.animation?undefined:e.scene),reusedMotion:true}},{artworkApproved:true,prompts:{baseArtwork:e.prompts?.baseArtwork},
      artworkSource:e.artworkSource?.kind==='still'?e.artworkSource:{kind:'animated',revision:e.revision,sha256:e.artworkHash??createHash('sha256').update(e.svg).digest('hex')}});
  }
  /**
   * Estimated length (storyboard) against the measured narration of each language and the saved motion's own length, with the
   * retime that would reconcile them. A small difference is left alone. Read-only; retiming is an explicit, undoable edit.
   */
  motionTiming(id:string,index:number){
    const k=this.locate(id,index),e=this.get(k);
    const scene=k.scene as {target_duration?:number};
    const motion=e?.animation?(e.animation as {duration:number}).duration:null;
    const rows=this.s.engine.db.prepare('SELECT lang_code, audio_seconds FROM scene_timing WHERE scene_id = ? ORDER BY lang_code').all(k.sceneId) as {lang_code:string;audio_seconds:number}[];
    const tolerance=0.25;
    return {estimate_seconds:scene.target_duration??null,motion_seconds:motion,tolerance,narration:rows.map(r=>{
      const delta=motion===null?null:Number((r.audio_seconds-motion).toFixed(3));
      const factor=motion?r.audio_seconds/motion:null;
      return {lang:r.lang_code,seconds:r.audio_seconds,delta,needs_retime:delta!==null&&Math.abs(delta)>tolerance,can_retime:factor!==null&&factor>=0.25&&factor<=4};
    })};
  }
  /** Every scene's planned length, saved motion length and measured narration side by side, with what could be retimed (read-only). */
  timingReconciliation(storyboardId:string){
    const a=this.s.engine.get(storyboardId);
    if(a.kind!=='storyboard')throw new EngineError('NOT_FOUND','Storyboard not found.');
    const c=this.s.engine.getContent(a.id) as StoryboardContent|null;
    return {scenes:(c?.scenes??[]).map((sc,index)=>{
      if(!sc.scene_id)return null;
      const t=this.motionTiming(storyboardId,index),e=this.get(this.locate(storyboardId,index));
      return {index,scene_id:sc.scene_id,title:sc.title,estimate_seconds:t.estimate_seconds,motion_seconds:t.motion_seconds,narration:t.narration,
        revision:e?.revision??null,animation_state:e?.state??null,needs_attention:t.narration.some(n=>n.needs_retime)};
    }).filter(Boolean)};
  }
  /**
   * Where the subject goes during the clip, how the scene's camera frames it, and a tracking camera that follows it.
   * The subject is a rig joint (named, else the hips). Read-only: applying a camera is a separate, explicit storyboard edit.
   */
  cameraFraming(id:string,index:number,options:{joint?:string;zoom?:number;margin?:number}={}){
    const k=this.locate(id,index),e=this.get(k);
    if(!e?.animation)return bad('This scene has no saved animation to frame yet.');
    const drawing=parseArtwork(e.svg),motion=readMotion(e.animation,drawing),rig=readRig(e.rig,drawing,motion);
    if(!rig?.joints.length)return bad('Framing a moving subject needs a rig joint to follow.');
    const joint=options.joint?rig.joints.find(j=>j.id===options.joint):rig.joints.find(j=>/hip|pelvis|torso|body|root/i.test(`${j.id} ${j.target}`))??rig.joints[0];
    if(!joint)return bad(`There is no rig joint called "${options.joint}".`);
    const [w,h]=drawing.size,fps=12,count=Math.max(1,Math.floor(motion.duration*fps));
    const subject=Array.from({length:count+1},(_,i)=>{const t=Math.min(motion.duration,i/fps);const p=poseAt(drawing,motion,rig,t).find(q=>q.id===joint.id)!;return {t:Number(t.toFixed(4)),x:p.x/w,y:p.y/h};});
    const scene=k.scene as {camera?:Camera};
    const camera=scene.camera??{movement:'static' as const};
    const focal={x:subject[0].x,y:subject[0].y};
    const suggested=suggestTracking(subject,motion.duration,options.zoom);
    const margin=options.margin??0.1;
    const captions={top:0.8,severity:(k.project.settings.reserve_caption_space===true?'warn':'info') as 'warn'|'info'};
    return {joint:joint.id,duration:motion.duration,subject:{start:subject[0],end:subject.at(-1)!},
      current:{camera,report:inspectFraming(camera,camera.focal??focal,subject,motion.duration,margin,captions)},
      suggested:{camera:suggested,report:inspectFraming(suggested,suggested.focal??focal,subject,motion.duration,margin,captions)}};
  }
  /** The scene's motion laid out on shared lanes with its plan, camera and narration. Read-only. */
  motionTimeline(id:string,index:number){
    const k=this.locate(id,index),e=this.get(k);
    if(!e?.animation)return bad('This scene has no saved animation yet.');
    const drawing=parseArtwork(e.svg),motion=readMotion(e.animation,drawing),rig=readRig(e.rig,drawing,motion);
    const [dirArt]=this.s.engine.list(k.project.id,{kind:'animation_direction'});
    const dir=dirArt?this.s.engine.getContent(dirArt.id) as {scenes?:SceneDirection[]}|null:null;
    const narration=(this.s.engine.db.prepare('SELECT lang_code, audio_seconds FROM scene_timing WHERE scene_id = ?').all(k.sceneId) as {lang_code:string;audio_seconds:number}[]).map(r=>({lang:r.lang_code,seconds:r.audio_seconds}));
    const scene=k.scene as {target_duration?:number;camera?:{movement?:string;direction?:string;intensity?:string};sfx_cues?:string[]};
    return buildMotionTimeline({motion,rig,plan:dir?.scenes?.find(s=>s.scene_id===k.sceneId),sceneSeconds:scene.target_duration,camera:scene.camera,narration,sfxCues:scene.sfx_cues});
  }
  /**
   * Every check and the measured visibility for the saved motion, or for it with proposed editor operations applied in
   * memory, so a correction can be judged before it is saved. Read-only; no provider is ever called.
   */
  async motionChecks(id:string,index:number,b:Record<string,unknown>,signal?:AbortSignal){
    const k=this.locate(id,index),e=this.check(k,b.revision)!;
    if(!e.animation)return bad('This scene has no saved animation to check yet.');
    const drawing=parseArtwork(e.svg);
    const easingWarnings:string[]=[...((e as {easingWarnings?:string[]}).easingWarnings??[])];
    let motion=readMotion(e.animation,drawing,w=>easingWarnings.push(w));
    const rig=readRig(e.rig,drawing,motion);
    if(b.ops!==undefined)motion=applyEditorOps(drawing,motion,rig,b.ops);
    const moving=movingTargets(drawing,motion);
    let targets=moving;
    if(b.targets!==undefined){
      if(!Array.isArray(b.targets)||b.targets.length>24||b.targets.some(t=>typeof t!=='string'||!drawingTarget(drawing,t)))return bad('Choose up to 24 drawable layers to measure.');
      if(b.targets.length)targets=b.targets as string[];
    }
    const from=b.from===undefined?0:Number(b.from),to=b.to===undefined?motion.duration:Number(b.to);
    if(!(from>=0&&to<=motion.duration+1e-6&&to-from>=0.05))return bad('Choose a time range inside the clip of at least 0.05 seconds.');
    const [dirArt]=this.s.engine.list(k.project.id,{kind:'animation_direction'});
    const dir=dirArt?this.s.engine.getContent(dirArt.id) as {scenes?:SceneDirection[]}|null:null;
    const coverage=rigCoverage(dir?.scenes?.find(s=>s.scene_id===k.sceneId)?.joints,rig);
    return this.s.render.scheduler.run('preview',async()=>{
      // checks judge the whole clip; the visibility table follows the chosen layers and time range
      const whole=sampleSubjects(drawing,motion,moving,sampleTimes(0,motion.duration),signal);
      const checks=runChecks({drawing,motion,rig,coverage,easingWarnings:[...new Set(easingWarnings)],series:whole,visibility:whole.map(s=>rateSubject(drawing,motion,s))});
      const scoped=sampleSubjects(drawing,motion,targets,sampleTimes(from,Math.min(to,motion.duration)),signal);
      const visibility=scoped.map(s=>rateSubject(drawing,motion,s));
      const overall=RATINGS[Math.max(0,...visibility.map(v=>RATINGS.indexOf(v.rating)))];
      return {revision:e.revision,checks,visibility,overall,range:{from,to},thresholds:THRESHOLDS,sample_fps:SAMPLE_FPS,
        subjects:scoped.map(s=>({target:s.target,samples:s.samples.flatMap(x=>x.box?[{time:x.time,box:x.box}]:[])})),providerCalls:0};
    },signal);
  }
  /** Measure the saved motion of a scene (foot sliding, balance, leaving the picture). Read-only; nothing is stored or generated. */
  inspectMotion(id:string,index:number,options:{fps?:number;feet?:string[];hip?:string}={}) {
    const k=this.locate(id,index),e=this.get(k);
    if(!e?.animation)return bad('This scene has no saved animation to inspect yet.');
    const drawing=parseArtwork(e.svg),motion=readMotion(e.animation,drawing);
    const report=inspectMotion(drawing,motion,readRig(e.rig,drawing,motion),options);
    const shapes=inspectShapes(drawing,motion);
    return {...report,findings:[...report.findings,...shapes],passed:report.passed&&!shapes.some(f=>f.severity==='error')};
  }

  async correctMotion(id:string,index:number,b:Record<string,unknown>,signal?:AbortSignal){
    const key=this.locate(id,index),owner=`${id}:${key.sceneId}`;
    if(b.mode!==undefined&&b.mode!=='engine')return bad('Local correction uses Animation Engine mode. Use the explicit AI generation action for semantic correction.');
    for(const [token,staged] of this.corrections)if(staged.expires<Date.now())this.corrections.delete(token);
    if(b.action==='reset'){
      if(typeof b.previewToken==='string'&&this.corrections.get(b.previewToken)?.key===owner)this.corrections.delete(b.previewToken);
      return {reset:true};
    }
    if(b.action==='apply'){
      if(b.confirm!==true||typeof b.previewToken!=='string')return bad('Preview the correction, then explicitly confirm Apply.');
      const staged=this.corrections.get(b.previewToken);
      if(!staged||staged.key!==owner)return bad('This preview expired or belongs to another scene. Preview again.');
      if(staged.inspection.warnings.some(w=>w.severity==='warning')&&b.acknowledgeWarnings!==true)return bad('Review the sampled framing/overlap warnings before applying. Intentional movement can be acknowledged explicitly.');
      const source=this.check(key,staged.revision)!;
      this.current(key,source);this.assertNoAnimationWork(key.project.id);
      if(key.a.current_version_id!==staged.storyboardVersion)throw new EngineError('STALE','Storyboard changed after preview. Refresh the correction.');
      signal?.throwIfAborted();
      const {video:_video,verifiedOutput:_output,assetId:_asset,cameraBaked:_camera,...previous}=source;
      const {frames:_frames,...inspection}=staged.inspection;
      const revision=randomUUID();
      this.put(key,{...previous,animation:staged.animation,revision,parentRevision:source.revision,state:'draft',duration:source.duration,history:edited(source),
        motionDepths:staged.request.operation==='preset'&&staged.request.preset==='parallax'?staged.request.depths as Stored['motionDepths']:source.motionDepths,
        motionCorrection:{mode:'engine',sourceRevision:source.revision,parameters:staged.request,inspection}});
      this.corrections.delete(b.previewToken);
      return {revision,state:'draft',artworkApproved:source.artworkApproved};
    }
    if(b.action!==undefined&&b.action!=='preview')return bad('Choose Preview, Apply or Reset.');
    const source=this.check(key,b.revision)!;this.current(key,source);
    if(!source.artworkApproved||!source.animation)return bad('Approve artwork and save motion before previewing local corrections.');
    const drawing=parseArtwork(source.svg),motion=readMotion(source.animation,drawing),rig=readRig(source.rig,drawing,motion);
    const request=JSON.parse(JSON.stringify(b)) as Record<string,unknown>;
    delete request.action;delete request.mode;delete request.revision;
    const candidate=correctionCandidate(drawing,motion,rig,request);
    const targets=b.scope==='scene'?source.layers.filter(id=>!!drawingTarget(drawing,id)):b.targets as string[]|undefined;
    const options={targets,intentionalOffscreen:b.intentionalOffscreen as string[]|undefined,intentionalOverlaps:b.intentionalOverlaps as [string,string][]|undefined,safeMargin:b.safeMargin as number|undefined,depths:b.depths as Stored['motionDepths']??source.motionDepths};
    return this.s.render.scheduler.run('preview',async()=>{
      const before=await inspectSampledMotion(drawing,motion,options,signal),after=await inspectSampledMotion(drawing,candidate.animation,options,signal);
      signal?.throwIfAborted();
      this.check(this.locate(id,index),source.revision);
      if(this.locate(id,index).a.current_version_id!==key.a.current_version_id)throw new EngineError('STALE','Storyboard changed during preview. Preview again.');
      if(this.corrections.size>=16)this.corrections.delete(this.corrections.keys().next().value!);
      const previewToken=randomUUID();this.corrections.set(previewToken,{key:owner,revision:source.revision,storyboardVersion:key.a.current_version_id,animation:candidate.animation,request,inspection:after,expires:Date.now()+10*60_000});
      return {previewToken,sourceRevision:source.revision,animation:candidate.animation,report:candidate.report,before,after,expiresInSeconds:600,providerCalls:0};
    },signal);
  }
  editMotion(id:string, index:number, request:Record<string,unknown>) {
    const key = this.locate(id,index);
    const source = this.check(key,request.revision)!;
    this.current(key,source);
    this.assertNoAnimationWork(key.project.id);
    if (!source.artworkApproved) return bad('Approve the artwork before editing motion.');
    // The Motion Editor never changes approved motion without the person's go-ahead. The approved revision itself is kept.
    if (HISTORY_OPS.has(String(request.operation)) && source.state !== 'draft' && request.reopen !== true && !(request.operation === 'undo' && request.sourceRevision !== undefined)) {
      throw new EngineError('PROTECTED','This motion is approved. Reopen it as a new draft before changing it.');
    }
    const drawing = parseArtwork(source.svg);
    const current = source.animation ? readMotion(source.animation,drawing) : undefined;
    const rig = readRig(source.rig,drawing,current ?? {duration:source.duration,tracks:[]});
    let animation: NonNullable<Stored['animation']>;
    let report: ReturnType<typeof amplifyMotion>['report'] | undefined;
    let history = edited(source);
    let motionDepths = source.motionDepths;
    const earlier = (revision: string) => {
      const found = this.revision(key,revision);
      if (!found.animation || found.svg !== source.svg || canonical(found.rig) !== canonical(source.rig)) {
        return bad('The previous revision does not share the current artwork and rig.');
      }
      const restored = readMotion(found.animation,drawing);
      readRig(rig,drawing,restored);
      return {animation:restored,motionDepths:found.motionDepths};
    };
    if (request.operation === 'undo' && request.sourceRevision !== undefined) {
      if (typeof request.sourceRevision !== 'string' || request.sourceRevision !== source.parentRevision) {
        return bad('Choose the immediately previous motion revision.');
      }
      ({animation,motionDepths} = earlier(request.sourceRevision));
    } else if (request.operation === 'undo' || request.operation === 'redo') {
      const trail = source.history, from = request.operation === 'undo' ? trail?.undo : trail?.redo;
      const target = from?.at(-1);
      if (!trail || !target) return bad(`There is nothing to ${request.operation}.`);
      ({animation,motionDepths} = earlier(target));
      history = request.operation === 'undo'
        ? {original:trail.original,undo:trail.undo.slice(0,-1),redo:[...trail.redo,source.revision]}
        : {original:trail.original,undo:[...trail.undo,source.revision],redo:trail.redo.slice(0,-1)};
    } else if (request.operation === 'restore-revision') {
      if (typeof request.sourceRevision !== 'string') return bad('Choose a saved revision.');
      ({animation,motionDepths} = earlier(request.sourceRevision));
      if (canonical(animation) === canonical(current)) return bad('The motion is already the same as that revision.');
    } else if (request.operation === 'restore-original') {
      if (!source.history) return bad('This motion has not been edited yet.');
      ({animation,motionDepths} = earlier(source.history.original));
      if (canonical(animation) === canonical(current)) return bad('This is already the original motion.');
    } else {
      const done = applyEditOp(drawing,current,rig,source.duration,request);
      animation = done.animation;
      report = done.report;
    }
    // Retain source art, rig, metadata and prompts verbatim. Old renders and attached assets belong to their original revision.
    const {video:_video,verifiedOutput:_output,assetId:_asset,cameraBaked:_baked,...previous} = source;
    const revision = randomUUID();
    this.put(key,{...previous,animation,revision,parentRevision:source.revision,state:'draft',duration:animation.duration,motionDepths,history});
    return {revision, report, animation, history, state:'draft' as const};
  }
  /** Queue an AI correction of the saved motion (V3-MOT-COR-04). Nothing is sent until the job runs; needs a selected provider. */
  startAiCorrection(id:string,index:number,request:Record<string,unknown>){
    const key=this.locate(id,index);
    const source=this.check(key,request.revision)!;
    this.current(key,source);
    this.assertNoAnimationWork(key.project.id);
    if(!source.artworkApproved)return bad('Approve the artwork before correcting motion.');
    if(!source.animation)return bad('Save an animation before asking for a correction.');
    const instruction=typeof request.instruction==='string'?request.instruction.trim():'';
    if(instruction.length<4||instruction.length>500)return bad('Describe the change in 4 to 500 characters.');
    const busy=this.s.engine.db.prepare("SELECT 1 FROM jobs WHERE project_id=? AND kind='ai_correct_motion' AND state IN ('queued','running') LIMIT 1").get(key.project.id);
    if(busy)throw new EngineError('BUSY','A correction is already being worked out. Wait for it or cancel it.');
    requireBudget(this.s.engine,'motion',key.project.id,this.s.config.aiBudgets?.motion,1);
    const job=this.s.jobs.enqueue('ai_correct_motion',{projectId:key.project.id,artifactId:key.a.id,params:{ai:this.s.pinAI('motion',overrideOf(request.ai)),storyboardId:key.a.id,index,revision:source.revision,instruction}});
    return {job};
  }
  async runAiCorrection(ctx:JobCtx){
    const p=ctx.params as {storyboardId:string;index:number;revision:string;instruction:string};
    const {provider,model,reasoning}=this.s.resolvePinnedAI(ctx.params.ai,'motion');
    const key=this.locate(p.storyboardId,p.index);
    const source=this.check(key,p.revision)!;
    const drawing=parseArtwork(source.svg);
    const current=readMotion(source.animation,drawing);
    const rig=readRig(source.rig,drawing,current);
    const [dirArt]=this.s.engine.list(key.project.id,{kind:'animation_direction'});
    const dir=dirArt&&dirArt.current_version_id?this.s.engine.getContent(dirArt.id) as {scenes?:SceneDirection[]}|null:null;
    const prompt=buildCorrectionPrompt({instruction:p.instruction,drawing,motion:current,rig,plan:dir?.scenes?.find(x=>x.scene_id===key.sceneId),duration:current.duration});
    ctx.progress(0,'Checking the AI provider.');
    const st=await provider.healthCheck();
    if(!st.ok)throw new EngineError('PROVIDER_ERROR',`${st.detail}. Select a working AI provider in Settings → AI Provider.`);
    requireBudget(this.s.engine,'motion',key.project.id,this.s.config.aiBudgets?.motion);
    const metered=this.s.meter(provider as TextLLMProvider,{stage:'motion',project_id:key.project.id,job_id:ctx.job.id,model,reasoning});
    ctx.progress(0.2,'Asking the AI for the edits.');
    const answer=await ctx.checkpoint('motion:correction',{provider:provider.id,model:model??null,prompt},()=>metered.generateText({prompt,model,reasoning,signal:ctx.signal}));
    const {operations,reason}=parseCorrectionAnswer(String(answer));
    // run every edit in memory first; one failing edit saves nothing
    let motion=current,duration=current.duration;
    operations.forEach((op,i)=>{
      try{
        const r=applyEditOp(drawing,motion,readRig(source.rig,drawing,motion),duration,op);
        motion=readMotion(r.animation,drawing);duration=motion.duration;
      }catch(e){throw new EngineError('VALIDATION',`Edit ${i+1} (${String(op.operation)}) could not be applied: ${(e as Error).message} Nothing was changed.`);}
    });
    if(canonical(motion)===canonical(current))throw new EngineError('VALIDATION','The edits did not change the motion. Nothing was changed.');
    this.check(key,p.revision); // the scene must not have changed while the AI worked
    const {video:_video,verifiedOutput:_output,assetId:_asset,cameraBaked:_baked,...previous}=source;
    const revision=randomUUID();
    this.put(key,{...previous,animation:motion,revision,parentRevision:source.revision,state:'draft',duration:motion.duration,history:edited(source)});
    return {revision,edits:operations.map(o=>String(o.operation)),reason};
  }
  approveArtwork(id:string,i:number,revision:unknown){
    const k=this.locate(id,i),e=this.check(k,revision)!;
    this.current(k,e);
    if(e.artworkApproved)return e;
    if(!e.layers.length)return bad('Add named, drawable groups before approving artwork for motion.');
    this.s.ai.feedbackOutput(`animated:${k.a.id}:${k.sceneId}:${e.revision}`,'approved');
    return this.put(k,{...e,artworkApproved:true});
  }
  reuse(id:string,i:number,b:Record<string,unknown>){
    const k=this.locate(id,i);this.check(k,b.revision,true);
    if(typeof b.fromIndex!=='number'||b.fromIndex===i)return bad('Choose another approved scene.');
    const source=this.get(this.locate(id,b.fromIndex));
    if(!source?.animation||source.state==='draft')return bad('The source scene must have approved motion.');
    return this.import(id,i,{svg:source.svg,animation:source.animation,rig:source.rig,scene:{reusedFrom:source.revision,metadata:source.scene},revision:b.revision},{provider:source.provider});
  }
  approve(id:string,i:number,revision:unknown){
    const k=this.locate(id,i),e=this.check(k,revision)!;
    this.current(k,e);
    if(!e.animation)return bad('Approve the artwork, then generate or import motion before approving the animation.');
    if(e.state!=='draft')return e;
    this.s.ai.feedbackOutput(`animated:${k.a.id}:${k.sceneId}:${e.revision}`,'approved');
    return this.put(k,{...e,artworkApproved:true,state:'approved'});
  }
  start(id:string,i:number,b:Record<string,unknown>,kind:'animated_svg_generate'|'animated_svg_render'){
    const k=this.locate(id,i);this.s.creativeConfig.requireComplete(k.a.project_id,kind==='animated_svg_generate'?'generating scene animation':'rendering scene animation');const e=this.check(k,b.revision,kind==='animated_svg_generate');
    // JobRunner processes every project job serially, so generation, motion, and render requests can queue safely.
    if(kind==='animated_svg_generate'){
      if(b.recoverMotionJobId!==undefined){
        if(typeof b.recoverMotionJobId!=='string')return bad('Choose the failed motion job to recover locally.');
        const source=this.s.jobs.get(b.recoverMotionJobId);
        if(!e?.artworkApproved||source.project_id!==k.project.id||source.artifact_id!==id||source.params.sceneId!==k.sceneId
          ||source.params.storyboardVersion!==k.a.current_version_id||source.params.revision!==e.revision)
          throw new EngineError('STALE_CHECKPOINT','Local recovery needs the same approved artwork revision and storyboard.');
        this.current(k,e);
        if(!savedEasingStage(source))throw new EngineError('CHECKPOINT_INVALID','No recoverable motion response was saved for this job. No AI request was sent.');
        const params={id,i,sceneId:k.sceneId,storyboardVersion:k.a.current_version_id,revision:e.revision,operation:'motion',recoverEasing:true};
        return {job:this.s.jobs.enqueue(kind,{projectId:k.project.id,artifactId:id,params,retryOf:source.id})};
      }
      const operation=b.operation??'scene';
      if(operation==='refine-motion'&&b.correctionMode!==undefined&&b.correctionMode!=='ai')return bad('AI motion correction requires explicit AI Assisted mode. Local correction never escalates automatically.');
      if(typeof operation!=='string'||!generationOperations.includes(operation as GenerationOperation))return bad('Unknown illustration generation operation.');
      if(operation==='motion'||operation==='refine-motion'){
        if(!e||!e.artworkApproved)return bad('Approve the exact artwork revision before generating or refining motion.');
        this.current(k,e);
        if(operation==='refine-motion'&&(!e.animation||b.targetLayerIds===undefined))return bad('Select motion targets in a scene with saved animation.');
      }
      if(b.consent!==true)return bad('Confirm the selected provider may receive the scene and reference notes.');
      let provider=this.s.llm.active();
      if(!provider)throw new EngineError('PROVIDER_ERROR','Choose an AI provider in Settings first.');
      if(b.expectedProvider!==undefined&&b.expectedProvider!==provider.id)throw new EngineError('STALE','The active provider changed. Review its name and confirm again.');
      const requestedOverride=overrideOf(b.workflowOverride);
      const saved=typeof b.resumeJobId==='string'?this.s.jobs.get(b.resumeJobId):undefined;
      if(saved&&(saved.project_id!==k.project.id||saved.artifact_id!==id||saved.kind!==kind||saved.params.sceneId!==k.sceneId))return bad('Recovery job does not match this scene');
      const savedPin=saved?.params.ai as ReturnType<Studio['pinAI']>|undefined;
      if(savedPin&&requestedOverride&&canonical(requestedOverride)!==canonical(savedPin.override))throw new EngineError('STALE_CHECKPOINT','A temporary override conflicts with this recovery snapshot. Clear it to resume, or start a new confirmed job.');
      if(savedPin&&b.expectedProvider!==savedPin.provider)throw new EngineError('STALE','Confirm the original recovery provider before resuming');
      const selectionPin=savedPin??this.s.pinAI('animation',requestedOverride);
      const pinned=this.s.resolvePinnedAI(selectionPin,'animation');
      provider=pinned.provider;
      const {model,reasoning}=pinned;
      requireBudget(this.s.engine,'animation',k.project.id,this.s.config.aiBudgets?.animation,1);
      const targetLayerIds=b.targetLayerIds;
      const artworkStrategy=b.artworkStrategy;
      if(artworkStrategy!==undefined&&(
        operation!=='artwork'||targetLayerIds!==undefined||
        (artworkStrategy!=='single-pass'&&artworkStrategy!=='multi-pass')
      ))return bad('Choose Single pass or Multi-pass only when drawing new layered artwork.');
      if(targetLayerIds!==undefined&&operation==='motion')return bad('Use targeted motion refinement to select layers.');
      if(targetLayerIds!==undefined){
        if(!e||!Array.isArray(targetLayerIds)||!targetLayerIds.length||targetLayerIds.length>6||new Set(targetLayerIds).size!==targetLayerIds.length)
          return bad('Select up to six distinct named targets in the current artwork.');
        const d=operation==='refine-motion'?parseArtwork(e.svg):undefined;
        if(!targetLayerIds.every(x=>typeof x==='string'&&(d?drawingTarget(d,x):e.layers.includes(x))))
          return bad('Select up to six named drawable targets in the current artwork.');
      }
      const reuseLayer=typeof b.reuseLayer==='object'&&b.reuseLayer&&!Array.isArray(b.reuseLayer)?b.reuseLayer as Record<string,unknown>:undefined;
      if(reuseLayer){
        if(typeof reuseLayer.fromIndex!=='number'||reuseLayer.fromIndex===i||typeof reuseLayer.sourceGroupId!=='string'||typeof reuseLayer.targetId!=='string')return bad('Choose a named group from an approved previous scene.');
        const source=this.get(this.locate(id,reuseLayer.fromIndex));
        if(!source||source.state==='draft'||!source.layers.includes(reuseLayer.sourceGroupId))return bad('This group is not in approved source artwork.');
        reuseLayer.revision=source.revision;
      }
      const libraryReuse=typeof b.libraryReuse==='object'&&b.libraryReuse&&!Array.isArray(b.libraryReuse)?b.libraryReuse as Record<string,unknown>:undefined;
      if(libraryReuse){
        if(typeof libraryReuse.id!=='string'||typeof libraryReuse.targetId!=='string')return bad('Choose a reusable vector layer and placeholder.');
        this.libraryItem(libraryReuse.id);
      }
      const images=this.images(b.references);
      const legacyVision=b.visionConsent===true;
      const analyzeVision=legacyVision||b.referenceVisionConsent===true, reviewVision=artworkStrategy!=='single-pass'&&(legacyVision||b.reviewVisionConsent===true);
      if(images.length&&!analyzeVision)return bad('Confirm that reference images may be sent to the selected provider.');
      if((analyzeVision||reviewVision)&&typeof provider.generateVision!=='function')return bad('This provider has no image-capable adapter. Use the reference notes or select a supported vision model.');
      if((analyzeVision||reviewVision)&&b.expectedProvider!==provider.id)return bad('Confirm image use for the currently selected provider.');
      const brief=str(b.brief,5000),referenceNotes=str(b.referenceNotes,3000);
      if(b.fromStage!==undefined&&(typeof b.fromStage!=='string'||typeof b.resumeJobId!=='string'))return bad('Stage repair requires a saved stage name and failed job.');
      const referenceBatch=randomUUID();
      if(this.referenceBatches.size>=12)throw new EngineError('BUSY','Generation queue is full.');
      if((operation==='motion'||operation==='refine-motion')&&(reuseLayer||libraryReuse||images.length))return bad('Motion-only generation cannot replace artwork or analyze new image references.');
      const projectSettings=readSettings(k.project.settings.animatedSvg as Record<string,unknown>|undefined);
      // An explicit single-pass job draws once. Separately consented reference-image analysis may still run.
      const settings=artworkStrategy===undefined?projectSettings:{
        ...projectSettings,strategy:artworkStrategy as 'single-pass'|'multi-pass',
        ...(artworkStrategy==='single-pass'?{
          visualReview:false,
          stages:{...projectSettings.stages,...Object.fromEntries(ANIMATED_OPTIONAL_STAGES
            .filter(stage=>stage!=='referenceAnalysis').map(stage=>[stage,false]))},
        }:{}),
      };
      const dialogueCues=readTimedMouthCues(b.dialogueCues,Math.min(60,Math.max(0.1,k.scene.target_duration??5)));
      if(dialogueCues?.length&&(operation!=='motion'||!settings.dialogue))return bad('Enable dialogue and request motion before supplying timed mouth cues.');
      const params={ai:selectionPin,allowAiRepair:b.allowAiRepair===true,id,i,sceneId:k.sceneId,storyboardVersion:k.a.current_version_id,revision:e?.revision,provider:provider.id,brief,referenceNotes,targetLayerIds,reuseLayer,libraryReuse,analyzeVision,reviewVision,operation,artworkStrategy,dialogueCues,referenceBatch,
        resumeFingerprint:createHash('sha256').update(canonical({provider:selectionPin,model,settings,storyboardVersion:k.a.current_version_id,scene:k.scene,revision:e?.revision,brief,referenceNotes,targetLayerIds,reuseLayer,libraryReuse,analyzeVision,reviewVision,operation,artworkStrategy,dialogueCues,images:images.map(ref=>({label:ref.label,mime:ref.mime,hash:createHash('sha256').update(ref.bytes).digest('hex')}))})).digest('hex')};
      let retryOf:string|undefined;
      if(b.resumeJobId!==undefined){
        if(typeof b.resumeJobId!=='string')return bad('Choose a failed generation job to resume.');
        const source=this.s.jobs.get(b.resumeJobId);
        if(source.project_id!==k.project.id||source.artifact_id!==id||source.kind!==kind||source.params.sceneId!==k.sceneId||source.params.resumeFingerprint!==params.resumeFingerprint)
          throw new EngineError('STALE_CHECKPOINT','The scene, provider, settings or reference inputs changed. Restore them or start a new confirmed job.');
        retryOf=source.id;
      }
      this.referenceBatches.set(referenceBatch,{provider,model,images,settings,reasoning});
      setTimeout(()=>this.referenceBatches.delete(referenceBatch),60*60*1000).unref();
      try{return {job:this.s.jobs.enqueue(kind,{projectId:k.project.id,artifactId:id,params,retryOf,fromStage:typeof b.fromStage==='string'?b.fromStage:undefined})};}
      catch(error){this.referenceBatches.delete(referenceBatch);throw error;}
    }
    if(e)this.current(k,e);
    if(e?.state==='attached')return bad('Save a new draft to render a replacement for an attached clip.');
    if(!e?.animation||(e.state!=='approved'&&e.state!=='rendered'))return bad('Approve the animation first.');
    if(typeof b.preset!=='string'||!Object.hasOwn(ANIMATED_SVG_PRESETS,b.preset))return bad('Unknown render preset.');
    return {job:this.s.jobs.enqueue(kind,{projectId:k.project.id,artifactId:id,params:{id,i,sceneId:k.sceneId,storyboardVersion:k.a.current_version_id,revision:e.revision,preset:b.preset}})};
  }
  private images(input:unknown):ImageReference[]{
    if(input===undefined)return [];
    if(!Array.isArray(input)||input.length>2)return bad('Provide at most two reference images.');
    return input.map((o:unknown)=>{
      if(!o||typeof o!=='object')return bad('Invalid reference image.');
      const {mime,base64,label}=o as Record<string,unknown>;
      if(typeof base64!=='string'||base64.length>273_068||!(/^[A-Za-z0-9+/]+={0,2}$/).test(base64)||base64.length%4!==0)return bad('Invalid or oversized image payload.');
      const bytes=Buffer.from(base64,'base64');
      const png=bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
      const jpeg=bytes[0]===255&&bytes[1]===216&&bytes[2]===255;
      const webp=bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP';
      if(bytes.length>200*1024||!((mime==='image/png'&&png)||(mime==='image/jpeg'&&jpeg)||(mime==='image/webp'&&webp)))return bad('Use PNG, JPEG or WebP references no larger than 200 KB.');
      return {mime:mime as ImageReference['mime'],bytes,label:str(label,100)};
    });
  }
  private jobKey(ctx:JobCtx) {
    const p=ctx.params,k=this.locate(p.id,p.i);
    if(k.project.id!==ctx.job.project_id||k.a.id!==ctx.job.artifact_id||k.sceneId!==p.sceneId||k.a.current_version_id!==p.storyboardVersion)
      throw new EngineError('STALE','Storyboard changed since this job was queued.');
    return k;
  }
  private dir(k:Key){return join(this.s.config.root,'projects','proj_'+k.project.id,'animated-svg');}
  private filename(k:Key,e:Stored){
    const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
    const token=e.verifiedOutput?.token;
    if(!uuid.test(e.revision)||token!==undefined&&!uuid.test(token))return bad('Invalid stored render identifier.');
    return join(this.dir(k),e.revision+(token?'-'+token:'')+'.mp4');
  }
  private async verifiedClip(k:Key,e:Stored,requireDigest=false){
    const path=this.filename(k,e);
    const file=await lstat(path).catch(()=>undefined);
    if(!file?.isFile()||!file.size)throw new EngineError('NOT_FOUND','The rendered clip is missing. Render this revision again.');
    const expected=e.verifiedOutput;
    if(!expected){
      if(requireDigest)throw new EngineError('RENDER_VERIFY','Run a fresh render to verify this older clip.');
      return {path,bytes:file.size};
    }
    const damaged=()=>new EngineError('RENDER_VERIFY','The rendered clip changed on disk. Render this revision again before using it.');
    if(file.size!==expected.bytes)throw damaged();
    const identify=(f:typeof file)=>[f.dev,f.ino,f.size,f.mtimeMs,f.ctimeMs,expected.sha256].join(':');
    const stamp=identify(file);
    let record=this.verifiedFiles.get(path);
    if(record?.stamp!==stamp){
      const confirmed=sha256File(path).then(async digest=>{
        const after=await lstat(path);
        if(!after.isFile()||identify(after)!==stamp)throw damaged();
        return digest;
      });
      record={stamp,confirmed};
      if(this.verifiedFiles.size>=16)this.verifiedFiles.delete(this.verifiedFiles.keys().next().value!);
      this.verifiedFiles.set(path,record);
    }
    let sha:string;
    try{sha=await record.confirmed;}catch{
      if(this.verifiedFiles.get(path)===record)this.verifiedFiles.delete(path);
      throw damaged();
    }
    if(sha!==expected.sha256)throw damaged();
    return {path,bytes:file.size};
  }
  private async raster(svg:string,w:number,h:number,signal?:AbortSignal){
    const dir=join(this.s.config.root,'cache');await mkdir(dir,{recursive:true});const temp=await mkdtemp(join(dir,'svg-preview-'));
    try{
      const outputPath=join(temp,'preview.png');
      await renderAnimatedSvgFrame({svg,outputPath,width:w,height:h,assertSafeSvg:parseArtwork,ffprobeOverride:this.s.config.ffprobePath,signal});
      return await readFile(outputPath);
    }finally{await rm(temp,{recursive:true,force:true});}
  }
  private dims(k:Key,edge:number){const even=(n:number)=>Math.round(n/2)*2;const max=(edge===2160?3840:Infinity),r=Math.min(edge/Math.min(k.size.w,k.size.h),max/Math.max(k.size.w,k.size.h));return {width:even(k.size.w*r),height:even(k.size.h*r)};}
  async preview(id:string,i:number,t:number,revision?:string,artworkOnly=false,historical=false){
    const k=this.locate(id,i),e=revision?(historical?this.revision(k,revision):this.check(k,revision)):this.get(k);
    if(!e)throw new EngineError('NOT_FOUND','No animated artwork for this scene.');
    if(!Number.isFinite(t))return bad('Use a finite preview time.');
    const {width,height}=this.dims(k,360),backend=animatedSvgRenderPreference();
    const time=artworkOnly?0:Math.max(0,Math.min(e.duration,t));
    const key=[e.revision,width,height,backend,artworkOnly,time].join(':');
    const now=Date.now(),cached=this.previews.get(key),pending=this.previewsInFlight.get(key);
    if(cached&&cached.until>now)return cached.bytes;
    if(pending)return pending;
    if(this.previewsInFlight.size>=3)throw new EngineError('BUSY','Other frames are previewing; retry shortly.');
    const d=parseArtwork(e.svg),m=e.animation&&!artworkOnly?readMotion(e.animation,d):{duration:e.duration,tracks:[]};
    const run=this.s.render.scheduler.run('preview',()=>this.raster(drawFrame(d,m,time,width,height),width,height)).then(bytes=>{
      for(const [entry,old] of this.previews)if(old.until<=Date.now())this.previews.delete(entry);
      if(bytes.byteLength<=1_000_000){
        if(this.previews.size>=8)this.previews.delete(this.previews.keys().next().value!);
        this.previews.set(key,{bytes,until:Date.now()+12_000});
      }
      return bytes;
    }).finally(()=>this.previewsInFlight.delete(key));
    this.previewsInFlight.set(key,run);
    return run;
  }
  async dialogueTiming(id:string,i:number,wav:unknown,recognizer:unknown){
    const k=this.locate(id,i);
    if(!readSettings(k.project.settings.animatedSvg as Record<string,unknown>|undefined).dialogue)
      return bad('Enable dialogue in the project settings first.');
    if(this.cueAnalysisActive)throw new EngineError('BUSY','Finish the current local dialogue analysis first.');
    this.cueAnalysisActive=true;
    try {
      return await suggestDialogueCues(wav,Math.min(60,Math.max(.1,k.scene.target_duration??5)),recognizer??'phonetic');
    }finally{this.cueAnalysisActive=false;}
  }
  capturedPrompt(id:string,i:number,revision:unknown,stage:keyof CapturedPrompts){
    const prompt=this.check(this.locate(id,i),revision)?.prompts?.[stage];
    if(!prompt)throw new EngineError('NOT_FOUND','This revision does not have a captured prompt for that stage.');
    return {prompt};
  }
  private recoverEasing(ctx:JobCtx,k:Key,e:Stored|null) {
    const source=ctx.job.retry_of?this.s.jobs.get(ctx.job.retry_of):undefined;
    const stage=source&&savedEasingStage(source);
    if(!source||!stage||!e?.artworkApproved||source.params.revision!==e.revision||source.params.sceneId!==k.sceneId)
      throw new EngineError('STALE_CHECKPOINT','No saved easing failure matches this approved artwork.');
    this.current(k,e);
    // Never rebuild (or bypass) a prompt fingerprint: this path only reads the completed inherited response.
    const answer=this.s.jobs.checkpoints.readCompleted(ctx.job.id,stage);
    if(typeof answer!=='string')throw new EngineError('CHECKPOINT_INVALID','The saved motion response was not text. No AI request was sent.');
    const duration=Math.min(60,Math.max(0.1,k.scene.target_duration??5));
    // The legacy easing error was raised after the original checks for enabled motion categories.
    const motion=readGeneratedMotion(answer,{duration,allowIK:true,allowCycles:true,dialogueCues:readTimedMouthCues(source.params.dialogueCues,duration)});
    const prior=e.scene as {artwork?:unknown;characterPlacements?:unknown}|undefined;
    ctx.signal.throwIfAborted();
    const saved=this.savePackage(k,{svg:e.svg,animation:motion.animation,rig:e.rig??motion.rig,revision:e.revision,
      scene:{metadata:motion.scene??e.scene,artwork:prior?.artwork??(e.animation?undefined:e.scene),characterPlacements:prior?.characterPlacements}},
      {passes:[{name:'rig-and-motion',status:'preserved',note:'Recovered the existing response locally; no AI requests were sent.'}],
       provider:typeof source.params.provider==='string'?source.params.provider:undefined,prompts:e.prompts,artworkApproved:true,
       artworkSource:e.artworkSource?.kind==='still'?e.artworkSource:e.artworkHash?{kind:'animated',revision:e.revision,sha256:e.artworkHash}:undefined});
    this.s.ai.linkOutput(`animated:${k.a.id}:${k.sceneId}:${saved.revision}`,this.s.ai.requestsForJob(source.id));
    const warnings=saved.easingWarnings??[];
    for(const warning of warnings)ctx.log(warning,'warn');
    ctx.progress(1,'Recovered saved motion locally; ready for approval');
    return {revision:saved.revision,state:saved.state,...(warnings.length?{warnings}:{})};
  }
  async generate(ctx:JobCtx) {
    const p=ctx.params,k=this.jobKey(ctx),e=this.check(k,p.revision,true);
    if(p.recoverEasing===true)return this.recoverEasing(ctx,k,e);
    const operation=(p.operation??'scene') as GenerationOperation;
    const pinned=this.referenceBatches.get(p.referenceBatch);
    this.referenceBatches.delete(p.referenceBatch);
    if(!pinned)return bad('Provider selection expired. Choose Generate again to confirm the current provider.');
    const {provider:rawProvider,model,reasoning,images,settings}=pinned;
    const provider=this.s.meter(rawProvider,{stage:'animation',project_id:k.project.id,job_id:ctx.job.id,model,reasoning});
    const artOnly=operation==='artwork'||(operation==='scene'&&!!e&&!e.animation);
    const baseArtworkPrompt=buildAnimatedSketchPrompt(k.scene,{
      size:k.size,category:k.project.category??undefined,number:k.index+1,total:k.total,
      styleNotes:k.styleNotes,captionSpace:k.project.settings.reserve_caption_space===true,
    });
    const additionalArt=artOnly&&!p.targetLayerIds&&p.brief&&p.brief!==k.scene.visual_description.trim()?p.brief:undefined;
    const stageDefaults=artOnly&&settings.strategy==='multi-pass'?{artDirection:true,renderedReview:settings.visualReview,targetedCorrections:true}:{};
    const reusable=settings.reuseApproved?this.list(k.a.id).filter((v,i)=>i!==k.index&&v&&v.state!=='draft').slice(0,6):[];
    const vision = provider.generateVision?.bind(provider);
    let visionIndex=0;
    const reuse=reusable.map(x=>({id:x!.revision,version:x!.revision,kind:'background',notes:'Approved scene layers: '+x!.layers.join(', '),layers:undefined as {target:string;svg:string}[]|undefined}));
    const characterRigs:ReturnType<typeof extractCharacter>['rig'][]=[];
    if(p.reuseLayer){
      const r=p.reuseLayer,source=this.get(this.locate(p.id,r.fromIndex));
      if(!source||source.state==='draft'||source.revision!==r.revision)throw new EngineError('STALE','The selected approved reuse source changed.');
      const {layer,rig}=extractCharacter(source.svg,source.rig,r.sourceGroupId,r.targetId);
      reuse.unshift({id:source.revision,version:source.revision,kind:'background',notes:'Use the approved locked group at the named placeholder.',layers:[layer]});
      characterRigs.push(rig);
    }
    if(p.libraryReuse){
      const asset=this.libraryItem(p.libraryReuse.id);
      const {layer,rig}=extractCharacter(asset.svg,this.libraryRig(asset),asset.groupId,p.libraryReuse.targetId);
      reuse.unshift({id:asset.id,version:asset.revision,kind:asset.kind,notes:'Explicitly selected immutable library artwork',layers:[layer]});
      characterRigs.push(rig);
    }
    const reusedRig=combineCharacterRigs(characterRigs);
    const motionOperation=operation==='motion'||operation==='refine-motion';
    const prompts:CapturedPrompts=motionOperation?{baseArtwork:e?.prompts?.baseArtwork}:{};
    const opts:GenerateAnimatedSceneOptions={
      onRequest:(stage,id)=>{if(this.s.ai.requestsForJob(ctx.job.id).some(previous=>previous!==id)&&ctx.job.retry_of)this.s.ai.feedback(id,'retry');this.s.ai.recordJobRequest(ctx.job.id,id,stage);},
      onTokenUsage: (stage, usage) => ctx.log(`Token usage · ${stage}: ${Object.entries(usage).map(([key, count]) => `${key}=${count}`).join(', ')}`),
      checkpoint:(stage,input,operation)=>ctx.checkpoint(stage,input,operation),
      provider,model,reasoning,allowAiRepair:p.allowAiRepair===true||provider.workflowPolicy?.allowAIRepair===true,beforeRequest:()=>{requireBudget(this.s.engine,'animation',k.project.id,this.s.config.aiBudgets?.animation);},settings:{...settings,adaptive:provider.workflowPolicy?.adaptive??false,reuseApproved:settings.reuseApproved||!!p.reuseLayer||!!p.libraryReuse,stages:{...stageDefaults,...settings.stages}},
      baseArtworkPrompt:additionalArt?baseArtworkPrompt+'\nAdditional scene artwork direction: '+additionalArt:baseArtworkPrompt,
      dialogueCues:p.dialogueCues,
      scene:{id:k.sceneId,visualDescription:[k.scene.visual_description,p.brief].filter(Boolean).join('\n'),duration:Math.min(60,Math.max(0.1,k.scene.target_duration??5)),width:k.size.w,height:k.size.h,context:k.scene.animation_plan?JSON.stringify(k.scene.animation_plan):undefined},
      referenceNotes:p.referenceNotes,
      reuse,images,
      ...(vision&&(p.analyzeVision||p.vision)?{analyzeReferences:({images:refs,prompt,signal})=>ctx.checkpoint('vision:references',{model:model??null,prompt,images:refs.map(x=>createHash('sha256').update(x.bytes).digest('hex'))},async()=>{const output=await vision({model,prompt,images:refs.map(x=>x.bytes),signal});signal?.throwIfAborted();return output;})}:{}),
      ...(vision&&(p.reviewVision||p.vision)?{visionReview:({image,prompt,signal})=>ctx.checkpoint(`vision:review:${++visionIndex}`,{model:model??null,prompt,image:createHash('sha256').update(image).digest('hex')},async()=>{const output=await vision({model,prompt,images:[image],signal});signal?.throwIfAborted();return output;})}:{}),
      ...(operation==='motion'&&e?{motionOnly:{svg:e.svg,scene:e.scene,rig:e.rig}}:{}),
      ...(operation==='refine-motion'&&e?{refineMotion:{svg:e.svg,animation:e.animation,rig:e.rig,scene:e.scene,targetLayerIds:p.targetLayerIds,notes:p.brief}}:{}),
      ...(!motionOperation&&e&&p.targetLayerIds?{refine:{svg:e.svg,animation:e.animation,rig:e.rig,scene:e.scene,targetLayerIds:p.targetLayerIds,notes:p.brief}}:{}),
      signal:ctx.signal,
      onPromptRequest:(stage,prompt)=>{if(Buffer.byteLength(prompt,'utf8')<=128_000)prompts[stage]=prompt;},
      onProgress:(fraction,message)=>ctx.progress(fraction,message),
      validateArtwork:parseArtwork,
      validate:(v)=>{const d=parseArtwork(v.svg);const m=readMotion(v.animation,d);readRig(reusedRig??v.rig,d,m);},
      rasterizePreview:(svg,signal)=>this.s.render.scheduler.run('preview',()=>{
        const d=parseArtwork(svg);const {width,height}=this.dims(k,360);
        return this.raster(drawFrame(d,{duration:1,tracks:[]},0,width,height),width,height,signal);
      }, signal),
    };
    this.check(k,p.revision,true);
    if(motionOperation&&(!e?.artworkApproved))return bad('This artwork revision has not been approved.');
    const generated=artOnly?await generateAnimatedArtwork(opts):await generateAnimatedScene(opts);
    this.jobKey(ctx);
    if(ctx.signal.aborted)throw new EngineError('CANCELLED','Animation generation cancelled.');
    if(motionOperation&&generated.svg!==e?.svg)throw new EngineError('PROVIDER_ERROR','A motion-only request attempted to change artwork.');
    const metadata:Record<string,unknown>={metadata:'scene' in generated?generated.scene:undefined,artPlan:generated.artPlan,review:generated.review,finalReview:generated.finalReview,referenceAnalysis:generated.referenceAnalysis,reused:generated.reused,preparation:generated.preparation};
    if(motionOperation){
      const prior=e?.scene as {artwork?:unknown;metadata?:unknown;characterPlacements?:unknown}|undefined;
      metadata.characterPlacements=prior?.characterPlacements;
      metadata.artwork=prior?.artwork??(e?.animation?undefined:prior);
      if(operation==='refine-motion')metadata.metadata=prior?.metadata??prior;
    }
    // placements a person made in the Motion Editor survive a replacement of the motion
    const motionNow=motionOperation&&'animation' in generated?generated.animation as {duration?:number}|undefined:undefined;
    const kept=motionNow?{animation:{...motionNow,...personal(e?.animation,motionNow.duration)}}:{};
    const saved=this.savePackage(k,{...generated,...kept,rig:reusedRig??((motionOperation||p.targetLayerIds)?e?.rig:undefined)??('rig' in generated?generated.rig:undefined),revision:p.revision,scene:metadata},{passes:generated.passes,provider:provider.id,prompts,artworkOnly:artOnly,artworkApproved:motionOperation,
      artworkSource:motionOperation&&e?.artworkHash?(e.artworkSource?.kind==='still'?e.artworkSource:{kind:'animated',revision:e.revision,sha256:e.artworkHash}):e&&p.targetLayerIds&&e.artworkHash?{kind:'animated',revision:e.revision,sha256:e.artworkHash}:undefined});
    this.s.ai.linkOutput(`animated:${k.a.id}:${k.sceneId}:${saved.revision}`,this.s.ai.requestsForJob(ctx.job.id));
    const warnings=generated.passes.filter((pass)=>pass.status==='failed').map((pass)=>`${pass.name}: ${pass.note??'This optional generation stage could not be completed.'}`);
    for(const warning of saved.easingWarnings??[]){ctx.log(warning,'warn');warnings.push(warning);}
    return {revision:saved.revision,state:saved.state,...(warnings.length?{warnings}:{})};
  }
  render(ctx:JobCtx) {
    return this.s.render.scheduler.run('export', () => this.renderRevision(ctx), ctx.signal);
  }
  private async renderRevision(ctx:JobCtx){
    const p=ctx.params,k=this.jobKey(ctx),e=this.check(k,p.revision)!;
    this.current(k,e);
    if(!e.animation||e.state==='draft'||e.state==='attached')return bad('Approve an unattached animation first.');
    const d=parseArtwork(e.svg);
    let easingWarnings=0;
    const m=readMotion(e.animation,d,message=>{if(easingWarnings++<12)ctx.log(message,'warn');});
    if(typeof p.preset!=='string'||!Object.hasOwn(ANIMATED_SVG_PRESETS,p.preset))return bad('Unknown render preset.');
    const preset=ANIMATED_SVG_PRESETS[p.preset as keyof typeof ANIMATED_SVG_PRESETS],{width,height}=this.dims(k,preset.shortEdge);
    const fps=p.preset==='ultra'?readSettings(k.project.settings.animatedSvg as Record<string,unknown>|undefined).fps:preset.fps;
    const backend=animatedSvgRenderPreference();
    if(e.video?.width===width&&e.video.height===height&&e.video.fps===fps&&animatedSvgRenderCacheMatches(e.video.backend,backend)&&await this.verifiedClip(k,e,true).then(()=>true,()=>false)){ctx.progress(1,'Using existing verified render');return {revision:e.revision,video:e.video};}
    await mkdir(this.dir(k),{recursive:true});
    const cache=join(this.s.config.root,'cache');await mkdir(cache,{recursive:true});
    const staging=await mkdtemp(join(cache,'animated-svg-'));
    let candidate:string|undefined;
    try{
      const temporary=join(staging,'scene.mp4');
      let lastBucket=-1,lastStage='';
      const {outputPath:_,...video}=await renderAnimatedSvg({outputPath:temporary,width,height,fps,durationSeconds:m.duration,backend,
        onBackend:(name)=>ctx.progress(.01,`Preparing ${name} animation frames`),frameAt:prepareFrameRenderer(d,m,width,height),
        assertSafeSvg:parseArtwork,ffprobeOverride:this.s.config.ffprobePath,signal:ctx.signal,onProgress:p=>{
          const part=p.completed/Math.max(1,p.total);
          const raw=p.stage==='frames'?.02+.76*part:p.stage==='encoding'?.79+.17*part:.98;
          const bucket=Math.floor(raw*50);
          if(p.stage===lastStage&&bucket<=lastBucket)return;
          lastStage=p.stage;lastBucket=bucket;
          ctx.progress(raw,p.stage==='frames'?'Preparing animation frames':p.stage==='encoding'?'Encoding MP4':'Verifying output');
        }});
      const [sha,file]=await Promise.all([sha256File(temporary),lstat(temporary)]);
      this.jobKey(ctx);
      const fresh=this.check(k,p.revision)!;
      if(ctx.signal.aborted)throw new EngineError('CANCELLED','Animation render cancelled.');
      const verifiedOutput={token:randomUUID(),sha256:sha,bytes:file.size};
      const next={...fresh,verifiedOutput,video,state:'rendered' as const};
      candidate=this.filename(k,next);
      await rename(temporary,candidate);
      this.jobKey(ctx);
      const latest=this.check(k,p.revision)!;
      if(latest.state==='attached')throw new EngineError('STALE','This revision was already attached. Its render was not replaced.');
      if(ctx.signal.aborted)throw new EngineError('CANCELLED','Animation render cancelled.');
      this.put(k,next);
      candidate=undefined; // the database now owns the new file
      if(fresh.video){
        const prior=this.filename(k,fresh);
        this.verifiedFiles.delete(prior);
        void rm(prior,{force:true}).catch(()=>{});
      }
      return {revision:fresh.revision,video};
    }catch(error){
      if(candidate)await rm(candidate,{force:true}).catch(()=>{});
      throw error;
    }finally{await rm(staging,{recursive:true,force:true});}
  }
  private libraryItem(id:string):LibraryItem{
    const row=this.s.engine.db.prepare('SELECT * FROM animated_svg_library WHERE id=?').get(id);
    if(!row)throw new EngineError('NOT_FOUND','Reusable vector layer not found.');
    return row as unknown as LibraryItem;
  }
  private libraryRig(asset:LibraryItem):unknown{
    return asset.rig_json?JSON.parse(asset.rig_json):undefined;
  }
  library(){
    return this.s.engine.db.prepare('SELECT id,revision,name,kind,groupId,createdAt,rig_json IS NOT NULL AS hasRig FROM animated_svg_library ORDER BY createdAt DESC LIMIT 200').all()
      .map(row=>({...row,hasRig:!!row.hasRig}));
  }
  placeLibraryCharacter(id:string,i:number,b:Record<string,unknown>){
    const k=this.locate(id,i),e=this.check(k,b.revision)!;
    this.current(k,e);
    if(typeof b.libraryId!=='string'||typeof b.targetId!=='string')return bad('Choose a saved character and a receiving group.');
    const asset=this.libraryItem(b.libraryId);
    if(asset.kind!=='character'||!asset.rig_json)return bad('Choose a saved character with a rig.');
    const placed=placeCharacter(e.svg,e.rig,asset.svg,this.libraryRig(asset),asset.groupId,b.targetId);
    const previous=e.scene as {artwork?:unknown;characterPlacements?:unknown[]}|undefined;
    const placements=Array.isArray(previous?.characterPlacements)?previous.characterPlacements.slice(-19):[];
    return this.savePackage(k,{...placed,revision:e.revision,scene:{artwork:previous?.artwork,characterPlacements:[...placements,{libraryId:asset.id,sourceRevision:asset.revision,targetId:b.targetId}]}},
      {artworkOnly:true,artworkSource:{kind:'animated',revision:e.revision,sha256:e.artworkHash??createHash('sha256').update(e.svg).digest('hex')}});
  }
  promote(id:string,i:number,b:Record<string,unknown>){
    const k=this.locate(id,i),e=this.check(k,b.revision)!;
    this.current(k,e);
    if(e.state==='draft'&&!e.artworkApproved)return bad('Approve artwork before adding a reusable layer.');
    const name=str(b.name,120);
    if(!name||typeof b.groupId!=='string'||!e.layers.includes(b.groupId)||typeof b.kind!=='string'||!['character','background','prop','environment','effect'].includes(b.kind))return bad('Name the approved layer and select its type.');
    const count=(this.s.engine.db.prepare('SELECT COUNT(*) AS n FROM animated_svg_library').get() as {n:number}).n;
    if(count>=200)return bad('The reusable vector library is full.');
    const duplicate=this.s.engine.db.prepare('SELECT id,revision,name,kind,groupId,createdAt,rig_json IS NOT NULL AS hasRig FROM animated_svg_library WHERE revision=? AND groupId=?').get(e.revision,b.groupId);
    if(duplicate)return {...duplicate,hasRig:!!duplicate.hasRig};
    const rig=selectCharacterRig(e.svg,b.kind==='character'?e.rig:undefined,b.groupId);
    const entry={id:randomUUID(),revision:e.revision,name,kind:b.kind,groupId:b.groupId,createdAt:new Date().toISOString(),hasRig:!!rig};
    this.s.engine.db.prepare('INSERT INTO animated_svg_library(id,revision,name,kind,groupId,createdAt,svg,rig_json) VALUES (?,?,?,?,?,?,?,?)')
      .run(entry.id,entry.revision,entry.name,entry.kind,entry.groupId,entry.createdAt,e.svg,rig?JSON.stringify(rig):null);
    return entry;
  }
  part(id:string,i:number,name:string,revision?:string){
    const k=this.locate(id,i),e=revision?this.revision(k,revision):this.get(k);
    if(!e)throw new EngineError('NOT_FOUND','No package for this scene.');
    const data:Record<string,unknown>={'animation.json':e.animation,'rig.json':e.rig,'scene.json':{id:k.sceneId,revision:e.revision,duration:e.duration,state:e.state,provider:e.provider,artworkHash:e.artworkHash,artworkApproved:e.artworkApproved,artworkSource:e.artworkSource,parentRevision:e.parentRevision,metadata:e.scene,passes:e.passes,layers:e.layers,video:e.video}};
    if(name==='scene.svg')return {mime:'image/svg+xml',bytes:Buffer.from(canonicalArtwork(parseArtwork(e.svg)))};
    if(!Object.hasOwn(data,name)||data[name]===undefined)throw new EngineError('NOT_FOUND','This package file is unavailable.');
    return {mime:'application/json',bytes:Buffer.from(JSON.stringify(data[name],null,2))};
  }
  async video(id:string,i:number,revision?:string,historical=false){
    const k=this.locate(id,i),e=revision?(historical?this.revision(k,revision):this.check(k,revision)):this.get(k);
    if(!e?.video)throw new EngineError('NOT_FOUND','Render a video first.');
    return this.verifiedClip(k,e);
  }
  async attach(id:string,i:number,b:Record<string,unknown>){
    const k=this.locate(id,i),e=this.check(k,b.revision)!;
    this.current(k,e);
    if(k.a.state!=='approved')return bad('Approve the storyboard before attaching the clip.');
    if(!e.video)return bad('Render the approved animation before attaching it.');
    this.assertNoAnimationWork(k.project.id);
    const art=this.s.engine.list(k.project.id,{kind:'scene_asset'}).find(a=>a.scene_id===k.sceneId);
    if(!art)throw new EngineError('NOT_FOUND','Scene asset artifact not found.');
    if(art.state==='approved'&&b.reopen!==true)throw new EngineError('PROTECTED','Reopen the approved scene asset in Visuals before replacing it.');
    const sceneMeta=e.scene as {cameraBaked?:unknown;metadata?:{cameraBaked?:unknown}}|undefined;
    // a camera keyed in the Motion Editor is part of the clip, so composition must not move the camera a second time
    const cameraBaked=sceneMeta?.metadata?.cameraBaked===true||sceneMeta?.cameraBaked===true||!!(e.animation as {view?:unknown}|undefined)?.view;
    const sourceFingerprint=e.sourceFingerprint??this.fingerprint(k);
    const attachment={camera_baked:cameraBaked,source_fingerprint:sourceFingerprint,duration_seconds:e.video.durationSeconds};
    const original=e.artworkSource?.kind==='still'?e.artworkSource.assetId:undefined;
    let assetId:string;
    try{
      const {path}=await this.verifiedClip(k,e);
      const asset=await this.s.assets.importLocal(k.project.id,path,{type:'motion_graphic',name:'Animated SVG: scene '+(i+1),license:{type:e.provider?'ai-generated':'other',commercial_use:'unknown',notes:'Approved animated scene. Verify rights to imported artwork and provider outputs before commercial use.'},provider:e.provider??'animated-svg-import',tags:['animated-svg'],params:{scene_id:k.sceneId,revision:e.revision,animated_svg:attachment,...(original?{source_asset_id:original}:{})}});
      assetId=asset.id;
    }catch(err){
      const x=err as EngineError;
      if(x.code!=='DUPLICATE_ASSET'||typeof (x.details as any)?.existing_id!=='string')throw err;
      assetId=(x.details as any).existing_id;
      const existing=this.s.assets.get(assetId);
      const meta=existing.params.animated_svg as {camera_baked?:unknown;source_fingerprint?:unknown}|undefined;
      if(existing.params.scene_id!==k.sceneId||meta?.source_fingerprint!==sourceFingerprint||meta.camera_baked!==cameraBaked)
        throw new EngineError('DUPLICATE_ASSET','Identical video already exists with a different scene or provenance. Render this scene with a different preset or revision.');
    }
    const fresh=this.check(k,b.revision)!;
    this.current(this.locate(id,i),fresh);
    if(fresh.verifiedOutput?.token!==e.verifiedOutput?.token)throw new EngineError('STALE','The render changed before attachment. Review the latest clip.');
    this.assertNoAnimationWork(k.project.id);
    if(this.locate(id,i).a.current_version_id!==k.a.current_version_id)throw new EngineError('STALE','Storyboard changed before attachment.');
    this.s.setSceneAssets(k.sceneId,[{asset_id:assetId,role:'primary'}],assetId,{reopen:b.reopen===true});
    return this.put(k,{...fresh,assetId,cameraBaked,state:'attached'});
  }
}
