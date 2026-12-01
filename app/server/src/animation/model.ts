import { normalizeEasing, type EasingWarning } from './easing.ts';
import { compileCharacter } from './character-presets.ts';
import { bakeChain } from './ik-chain.ts';
import { compileEnvironment } from './environment-presets.ts';
import { compileCamera } from './camera-presets.ts';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { SaxesParser } from 'saxes';
import { EngineError } from '../engine.ts';
import { bakeWalk } from './walk.ts';
import { bakeTwoBoneTracks, type TwoBoneBake } from './ik.ts';
import { keySpan, layerAttributes, sampleNumber, trackPart } from '../../../shared/src/motion-eval.ts';
import type { Curve, LayerEdit } from '../../../shared/src/motion-eval.ts';
import { checkEffect, needsPivot, segmentProblem, segmentState, segmentTurn, SLOTS } from '../../../shared/src/motion-segments.ts';
import type { Effect, Segments, SubjectSegments } from '../../../shared/src/motion-segments.ts';
import { checkView, viewBoxAt } from '../../../shared/src/motion-camera.ts';
import type { CameraView, ViewBox } from '../../../shared/src/motion-camera.ts';

// Use GSAP only for trusted, seekable numeric/color interpolation. No timers, DOM, or generated JavaScript.
const { gsap } = createRequire(import.meta.url)('gsap') as typeof import('gsap');
const textTags = new Set(['title','desc','text','tspan','textPath']);
export const bad = (message: string): never => { throw new EngineError('VALIDATION', message); };
const NS = 'http://www.w3.org/2000/svg';
const tags = new Set('svg g path rect circle ellipse line polyline polygon defs use symbol marker title desc text tspan textPath linearGradient radialGradient stop clipPath mask pattern filter feGaussianBlur feOffset feMerge feMergeNode feBlend feColorMatrix feFlood feComposite feTurbulence feDisplacementMap feDropShadow feComponentTransfer feFuncR feFuncG feFuncB feFuncA feMorphology feTile feDiffuseLighting feSpecularLighting feDistantLight fePointLight feSpotLight'.split(' '));
const attrs = new Set('id width height viewBox preserveAspectRatio d x y x1 y1 x2 y2 cx cy fx fy rx ry r points transform opacity fill fill-rule fill-opacity stroke stroke-width stroke-opacity stroke-dasharray stroke-dashoffset stroke-linecap stroke-linejoin stroke-miterlimit clip-path clip-rule mask filter color vector-effect gradientUnits gradientTransform spreadMethod offset stop-color stop-opacity clipPathUnits maskUnits maskContentUnits patternUnits patternContentUnits patternTransform filterUnits primitiveUnits in in2 result stdDeviation dx dy mode type values value operator k1 k2 k3 k4 baseFrequency numOctaves seed scale xChannelSelector yChannelSelector flood-color flood-opacity tableValues slope intercept amplitude exponent radius color-interpolation-filters href xlink:href display visibility font-family font-size font-weight font-style font-variant font-stretch letter-spacing word-spacing text-anchor dominant-baseline alignment-baseline baseline-shift textLength lengthAdjust startOffset method spacing rotate style marker-start marker-mid marker-end markerWidth markerHeight markerUnits refX refY orient paint-order surfaceScale diffuseConstant kernelUnitLength specularConstant specularExponent lighting-color azimuth elevation z pointsAtX pointsAtY pointsAtZ limitingConeAngle'.split(' '));
// Convert a bounded subset of inline presentation declarations to attributes. Never pass CSS rules to a renderer.
const paintRefs = new Set(['fill','stroke','clip-path','mask','filter','marker-start','marker-mid','marker-end']);
const styleAttrs = new Set('display visibility opacity fill fill-rule fill-opacity stroke stroke-width stroke-opacity stroke-dasharray stroke-dashoffset stroke-linecap stroke-linejoin stroke-miterlimit clip-path clip-rule mask filter color vector-effect stop-color stop-opacity flood-color flood-opacity color-interpolation-filters font-family font-size font-weight font-style font-variant font-stretch letter-spacing word-spacing text-anchor dominant-baseline alignment-baseline baseline-shift marker-start marker-mid marker-end paint-order lighting-color'.split(' '));
function styleDeclarations(value:string): [string,string][] {
  if(value.length>2200||/[\\{}!<>@]/.test(value)||value.includes('/*'))return bad('Unsupported SVG inline styling.');
  const p=value.split(';').map((v)=>v.trim()).filter(Boolean);
  if(p.length>24)return bad('Too many inline SVG style declarations.');
  return p.map((pair)=>{
    const i=pair.indexOf(':'); const key=pair.slice(0,i).trim().toLowerCase(); const val=pair.slice(i+1).trim();
    if(i<1||!styleAttrs.has(key)||!val||val.length>180||!/^[-+%,.()#'" a-zA-Z0-9]+$/.test(val))return bad('Unsupported SVG inline style: '+key+'.');
    return [key,val];
  });
}
const idRx = /^[A-Za-z_][A-Za-z0-9_.:-]{0,95}$/;
const escape = (v: string) => v.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
export type DrawingElement = {tag:string; attr:Record<string,string>; children:(DrawingElement|string)[]; parent?:DrawingElement};
type El = DrawingElement;
export type Drawing = {root:El; ids:Map<string,El>; size:[number,number]};
export function parseArtwork(svg: unknown): Drawing {
  if (typeof svg !== 'string' || !svg.trim() || Buffer.byteLength(svg)>600_000) return bad('Artwork must be one SVG under 600 KB.');
  if (/<!DOCTYPE|<!ENTITY/i.test(svg)) return bad('SVG declarations are not allowed.');
  const ids = new Map<string,El>(); const stack:El[]=[]; const refs: [El,string][]=[]; let root:El|undefined; let count=0; let textLength=0;
  const p = new SaxesParser({xmlns:true});
  p.on('error',()=>bad('Invalid SVG XML.'));
  p.on('processinginstruction',()=>bad('SVG processing instructions are not allowed.'));
  p.on('opentag',(el)=>{
    if (el.uri!==NS || !tags.has(el.local) || el.prefix || (stack.length>48) || ++count>8000) return bad('Unsupported SVG element or drawing complexity: '+el.local+'.');
    const parent=stack.at(-1);
    if ((!parent && el.local!=='svg') || el.local==='svg' && parent) return bad('Use one root SVG.');
    const node:El={tag:el.local,attr:Object.create(null),children:[],parent};
    let inline: [string,string][] = [];
    const attribute=(k:string,v:string)=>{
      if(v.length>50_000 || /[\\<>\x00-\x08]|(?:https?|file|data|javascript)\s*:|@import/i.test(v))return bad('External SVG resources are not allowed.');
      if(k==='numOctaves' && (!/^\d$/.test(v)||Number(v)>4))return bad('SVG texture complexity exceeds the limit.');
      if(k==='stdDeviation' && (!/^\d+(?:\.\d+)?(?: \d+(?:\.\d+)?)?$/.test(v)||v.split(' ').some(x=>Number(x)>45)))return bad('SVG blur exceeds the limit.');
      if(k==='id'){if(!idRx.test(v)||ids.has(v))return bad('SVG layer IDs must be valid and unique.');ids.set(v,node);}
      if(k==='href'){
        if(!['use','linearGradient','radialGradient','pattern','textPath'].includes(node.tag) || !v.startsWith('#') || !idRx.test(v.slice(1)))return bad('Only internal SVG references are allowed.');
        refs.push([node,v.slice(1)]);
      }
      if(/url\s*\(/i.test(v)){
        const ref=/^url\(#([A-Za-z_][A-Za-z0-9_.:-]{0,95})\)$/.exec(v);
        if(!ref||!paintRefs.has(k))return bad('Unsupported SVG paint reference.');
        refs.push([node,ref[1]]);
      }
      if(k==='display' && !['inline','none'].includes(v) || k==='visibility' && !['visible','hidden'].includes(v))return bad('Unsupported SVG visibility setting.');
      node.attr[k]=v;
    };
    for(const a of Object.values(el.attributes)){
      if(a.name==='xmlns' && !parent && a.value===NS)continue;
      if(a.name==='xmlns:xlink' && !parent && a.value==='http://www.w3.org/1999/xlink')continue;
      if(!attrs.has(a.name) || a.name==='xlink:href' && a.uri!=='http://www.w3.org/1999/xlink')return bad('Unsupported SVG attribute: '+a.name+'.');
      const k=a.name==='xlink:href'?'href':a.name; const v=a.value.trim();
      if(k==='style')inline=styleDeclarations(v);else attribute(k,v);
    }
    for(const [k,v] of inline)attribute(k,v);
    if(parent)parent.children.push(node);else root=node; stack.push(node);
  });
  p.on('closetag',()=>{stack.pop();});
  p.on('text',(s)=>{
    const el=stack.at(-1);
    if(el && textTags.has(el.tag)){
      textLength+=s.length;
      if(s.length>1500||textLength>10_000)return bad('SVG lettering exceeds the text limit.');
      el.children.push(s);
    } else if(s.trim())return bad('Only named SVG text elements can contain text.');
  });
  p.on('cdata',()=>bad('SVG CDATA is not allowed.')); p.write(svg).close();
  if(!root)return bad('Missing SVG.');
  const box=(root.attr.viewBox??'').split(/[ ,]+/).map(Number);
  if(box.length!==4||!box.every(Number.isFinite)||Math.abs(box[0])>10000||Math.abs(box[1])>10000||box.slice(2).some(v=>v<16||v>10000))return bad('Include a valid SVG viewBox (16–10000 unit canvas).');
  const edges=new Map<El,El[]>();
  for(const [node,id] of refs){const target=ids.get(id);if(!target)return bad('Missing internal SVG reference: '+id+'.');if(node.tag==='textPath'&&target.tag!=='path')return bad('Text paths must reference a path.');edges.set(node,[...(edges.get(node)??[]),target]);}
  const seen=new Set<El>(); const active=new Set<El>(); const memo=new Map<El,number>();
  function budget(el:El):number{
    if(active.has(el))return bad('Cyclic SVG references are not allowed.');
    if(seen.has(el))return memo.get(el)!;
    active.add(el);
    let n=1;
    for(const c of [...el.children.filter((x):x is El=>typeof x!=='string'),...(edges.get(el)??[])]){n+=budget(c);if(n>120_000)return bad('SVG expanded complexity exceeds the limit.');}
    active.delete(el);seen.add(el);memo.set(el,n);return n;
  }
  budget(root);
  return {root,ids,size:[box[2],box[3]]};
}
const record=(v:unknown):Record<string,any>=>v!==null && typeof v==='object'&&!Array.isArray(v)?v as Record<string,any>:bad('Expected a JSON object.');
const number=(v:unknown,min:number,max:number):number=>typeof v==='number'&&Number.isFinite(v)&&v>=min&&v<=max?v:bad('Invalid animation number.');
const pair=(v:unknown,min:number,max:number):[number,number]=>Array.isArray(v)&&v.length===2?[number(v[0],min,max),number(v[1],min,max)]:bad('Expected [x,y].');
export type MotionValue=number|[number,number]|string;
function pathParts(s:unknown){
  if(typeof s!=='string'||s.length>3500||!/^M/.test(s))return bad('Path deformation needs a bounded absolute SVG path.');
  const tokens=s.match(/[MLCQZ]|[+-]?(?:\d+(?:\.\d*)?|\.\d+)/g)??[];
  const flatten=s.replace(/[ ,\t\n\r]/g,'');
  if(tokens.join('')!==flatten)return bad('Path deformation supports absolute M, L, C, Q, Z only.');
  let expected=0;
  const parts=tokens.map(token=>{
    if(/^[MLCQZ]$/.test(token)){
      if(expected!==0)return bad('Each deformation command needs its coordinates.');
      expected=({M:2,L:2,C:6,Q:4,Z:0} as Record<string,number>)[token];return token;
    }
    if(--expected<0)return bad('Repeat each path command explicitly.');
    return number(Number(token),-10000,10000);
  });
  if(expected!==0||parts.length>600)return bad('Unsupported path deformation topology.');
  return parts;
}
export type MotionTrack={id?:string;target:string;property:'translate'|'rotate'|'scale'|'opacity'|'path'|'fill'|'stroke'|'visibility';pivot?:[number,number];keys:{time:number;value:MotionValue;ease?:string;curve?:Curve;via?:[number,number]}[]};
export type Motion={duration:number;tracks:MotionTrack[];layers?:Record<string,LayerEdit>;segments?:Segments;view?:CameraView};
const drawableTags = new Set('g path rect circle ellipse use polygon polyline line text tspan textPath'.split(' '));
const definitionTags = new Set('defs symbol marker clipPath mask pattern filter linearGradient radialGradient'.split(' '));
export function drawingTarget(d:Drawing,id:string):DrawingElement|undefined {
  const target=d.ids.get(id);
  if(!target||!drawableTags.has(target.tag))return;
  for(let node=target.parent;node;node=node.parent)if(definitionTags.has(node.tag))return;
  return target;
}

function compileIK(value:unknown,d:Drawing,warn?:EasingWarning):unknown[] {
  if(value===undefined)return [];
  if(!Array.isArray(value)||value.length>12)return bad('Use at most 12 two-bone IK chains.');
  return value.flatMap((entry:unknown,index:number)=>{
    const spec=record(entry);
    const upper=typeof spec.upperGroup==='string'?drawingTarget(d,spec.upperGroup):undefined;
    const lower=typeof spec.lowerGroup==='string'?drawingTarget(d,spec.lowerGroup):undefined;
    // The pivot math uses the upper group's unposed coordinate system. Transformed
    // intermediaries or a pretransformed bone would require inverse coordinate mapping.
    if(upper?.tag!=='g'||lower?.tag!=='g'||upper===lower||upper.attr.transform||lower.attr.transform)return bad('IK bones must be distinct, untransformed, named groups.');
    let parent=lower.parent;
    while(parent&&parent!==upper){
      if(parent.attr.transform)return bad('IK bones cannot cross an intermediate SVG transform.');
      parent=parent.parent;
    }
    if(parent!==upper)return bad('The lower IK group must be nested in the upper group.');
    if(!Array.isArray(spec.keys))return bad('Provide two-bone IK target keyframes.');
    const keys=spec.keys.map((key:unknown)=>{
      const k=record(key);
      return {time:k.time,target:k.target,ease:k.ease};
    });
    return bakeTwoBoneTracks({...spec,keys} as TwoBoneBake,warn,`IK ${index+1}`).tracks.map(track => ({
      ...track,
      id: 'ik-v1-' + createHash('sha256').update(track.target + ' ' + track.property).digest('hex').slice(0,22),
    }));
  });
}

function compileIKChains(value:unknown,d:Drawing,warn?:EasingWarning):unknown[] {
  if(value===undefined)return [];
  if(!Array.isArray(value)||value.length>8)return bad('Use at most 8 IK chains.');
  return value.flatMap((entry:unknown,index:number)=>{
    const spec=record(entry);
    const groups=Array.isArray(spec.groups)?spec.groups:bad('Name the bones of the IK chain.') as never;
    const els=groups.map((g:unknown)=>typeof g==='string'?drawingTarget(d,g):undefined);
    if(els.some((e:DrawingElement|undefined)=>e?.tag!=='g'||e.attr.transform))return bad('IK chain bones must be named, untransformed groups.');
    for(let i=1;i<els.length;i++){
      let parent=els[i]!.parent;
      while(parent&&parent!==els[i-1]){if(parent.attr.transform)return bad('IK chain bones cannot cross an intermediate SVG transform.');parent=parent.parent;}
      if(parent!==els[i-1])return bad('Each IK chain bone must be nested in the one before it.');
    }
    return bakeChain(spec as never,warn,`IK chain ${index+1}`).tracks.map(track=>({...track,id:'ik-v1-'+createHash('sha256').update(track.target+' '+track.property).digest('hex').slice(0,22)}));
  });
}

function compileVisemes(value:unknown,d:Drawing,duration:number):unknown[] {
  if(value===undefined)return [];
  const {groups,cues}=record(value), shapes=Object.entries(record(groups));
  if(shapes.length<2||shapes.length>12||!Object.hasOwn(groups,'rest'))return bad('Use 2–12 mouth shapes including a rest group.');
  const targets=new Map<string,string>();
  let parent:DrawingElement|undefined;
  for(const [shape,id] of shapes){
    const el=typeof id==='string'?drawingTarget(d,id):undefined;
    if(!/^[a-z][a-z0-9_-]{0,23}$/.test(shape)||typeof id!=='string'||el?.tag!=='g'||[...targets.values()].includes(id))return bad('Mouth shapes need distinct named SVG groups.');
    if(parent&&parent!==el.parent)return bad('Mouth shape groups must be siblings under the same artwork group.');
    parent=el.parent;
    targets.set(shape,id);
  }
  // Each interval can introduce two state edges. Leave one key for each scene boundary.
  if(!Array.isArray(cues)||!cues.length||cues.length>38)return bad('Use 1–38 timed mouth cues.');
  const events=new Map<number,string>([[0,'rest']]);
  let previousEnd=0;
  for(const cue of cues){
    const {start,end,shape}=record(cue), from=number(start,0,duration), to=number(end,0,duration);
    if(from<previousEnd||to<=from||typeof shape!=='string'||!targets.has(shape))return bad('Mouth cues must be ordered, non-overlapping intervals using a known shape.');
    events.set(from,shape);events.set(to,'rest');previousEnd=to;
  }
  events.set(duration,'rest');
  return [...targets].map(([shape,target])=>{
    const keys:{time:number;value:string;ease:'step'}[]=[];
    for(const [time,current] of events){
      const value=current===shape?'visible':'hidden';
      if(keys.at(-1)?.value!==value||time===duration)keys.push({time,value,ease:'step'});
    }
    return {target,property:'visibility',keys};
  });
}

function compileCycles(value:unknown,duration:number,warn?:EasingWarning):unknown[] {
  if(value===undefined)return [];
  if(!Array.isArray(value)||value.length>24)return bad('Use at most 24 ambient motion cycles.');
  return value.map((entry:unknown,index:number)=>{
    const {target,property,pivot,from,to,ease:rawEase,start,end,period}=record(entry);
    const ease=normalizeEasing(rawEase,`ambient cycle ${index+1}`,warn);
    if(!['translate','rotate','scale','opacity','fill','stroke'].includes(property))return bad('Ambient cycles support transforms, opacity and paint only.');
    const begins=number(start??0,0,duration), ends=number(end??duration,0,duration), every=number(period,0.1,60);
    if(ends-begins+1e-6<every)return bad('An ambient cycle needs at least one complete period in its time range.');
    const count=Math.floor((ends-begins+1e-6)/every);
    if(count>38)return bad('Use at most 38 periods per ambient cycle.');
    const keys:{time:number;value:unknown;ease?:unknown}[]=[{time:0,value:from},...(begins>0?[{time:begins,value:from}]:[])];
    for(let i=0;i<count;i++){
      keys.push({time:begins+(i+0.5)*every,value:to,ease},{time:Math.min(ends,begins+(i+1)*every),value:from,ease});
    }
    if(keys.at(-1)!.time<duration)keys.push({time:duration,value:from});
    return {target,property,pivot,keys};
  });
}

/** The base placements a person set in the Motion Editor. Untouched entries are dropped so old motion stays as it was. */
function readLayers(value:unknown,d:Drawing):Record<string,LayerEdit>|undefined {
  if(value===undefined||value===null)return undefined;
  const entries=Object.entries(record(value));
  if(entries.length>120)return bad('Adjust at most 120 layers.');
  const out:[string,LayerEdit][]=[];
  for(const [id,raw] of entries){
    if(!drawingTarget(d,id))return bad('A layer adjustment names something that is not a drawing layer.');
    const o=record(raw),layer:LayerEdit={};
    if(Object.keys(o).some(k=>!['x','y','rotate','scale','pivot','opacity','hidden'].includes(k)))return bad('Unknown layer setting.');
    if(o.x!==undefined)layer.x=number(o.x,-10000,10000);
    if(o.y!==undefined)layer.y=number(o.y,-10000,10000);
    if(o.rotate!==undefined)layer.rotate=number(o.rotate,-720,720);
    if(o.scale!==undefined)layer.scale=pair(o.scale,0.001,5);
    if(o.pivot!==undefined)layer.pivot=pair(o.pivot,-20000,20000);
    if(o.opacity!==undefined)layer.opacity=number(o.opacity,0,1);
    if(o.hidden!==undefined){if(typeof o.hidden!=='boolean')return bad('Hidden must be true or false.');layer.hidden=o.hidden;}
    if(Object.keys(layer).length)out.push([id,layer]);
  }
  return out.length?Object.fromEntries(out):undefined;
}

/** Each subject's Intro, Main Motion and Outro. An unknown easing falls back to the preset's own curve with a warning. */
function readSegments(value:unknown,d:Drawing,duration:number,warn?:EasingWarning):Segments|undefined {
  if(value===undefined||value===null)return undefined;
  const entries=Object.entries(record(value));
  if(entries.length>40)return bad('Give at most 40 subjects an Intro, Main Motion or Outro.');
  const out:[string,SubjectSegments][]=[];
  for(const [id,raw] of entries){
    if(!drawingTarget(d,id))return bad('A segment names something that is not a drawing layer.');
    const o=record(raw),subject:SubjectSegments={};
    if(Object.keys(o).some(k=>!['pivot','intro','main','outro'].includes(k)))return bad('Unknown segment setting.');
    if(o.pivot!==undefined)subject.pivot=pair(o.pivot,-20000,20000);
    for(const slot of SLOTS){
      if(o[slot]===undefined||o[slot]===null)continue;
      const source=record(o[slot]);
      const easing=normalizeEasing(source.easing,`${slot} of ${id}`,warn,slot==='outro'?'easeIn':'easeOut');
      const effect=checkEffect(slot,{...source,...(easing?{easing}:{})});
      if(typeof effect==='string')return bad(effect);
      if(needsPivot(slot,effect as Effect)&&!subject.pivot)return bad('This effect turns or resizes the layer, so it needs a pivot.');
      subject[slot]=effect;
    }
    const problem=segmentProblem(subject,duration);
    if(problem)return bad(problem);
    if(subject.intro||subject.main||subject.outro)out.push([id,subject]);
  }
  return out.length?Object.fromEntries(out):undefined;
}

/** The clip's camera. Easing names are normalized like any other key. */
function readView(value:unknown,duration:number,warn?:EasingWarning):CameraView|undefined {
  if(value===undefined||value===null)return undefined;
  const keys=record(value).keys;
  const view=checkView({keys:Array.isArray(keys)?keys.map((raw,index)=>{const k=record(raw),ease=normalizeEasing(k.ease,`camera key ${index+1}`,warn,'linear');return {...k,...(ease?{ease}:{})};}):keys},duration);
  return typeof view==='string'?bad(view):view;
}
export const viewBoxOf=(d:Drawing)=>(d.root.attr.viewBox??'').split(/[ ,]+/).map(Number) as ViewBox;

export function readMotion(input:unknown,d:Drawing,warn?:EasingWarning):Motion {
  const o=record(input),duration=number(o.duration,0.1,60); const seen=new Set<string>(); const trackIds=new Set<string>();
  if(o.tracks!==undefined&&(!Array.isArray(o.tracks)||o.tracks.length>80))return bad('Use 1–80 animation tracks.');
  const authored=[...(o.tracks??[]),...compileIK(o.ik,d,warn),...compileIKChains(o.ikChains,d,warn),...compileVisemes(o.visemes,d,duration),...compileCycles(o.cycles,duration,warn),...compileCharacter(o.character,duration,warn),...compileEnvironment(o.environment,duration),...compileCamera(o.camera,duration,d,warn)];
  const walk=bakeWalk(o.walk,d,duration);
  for(const entry of authored){
    const t=record(entry);
    if(walk.protectedTransforms.has(t.target)&&['translate','rotate','scale'].includes(t.property))
      return bad('Do not layer another transform on a walk joint or its SVG ancestors.');
  }
  const compiled=[...authored,...walk.tracks];
  if(compiled.length<1||compiled.length>80)return bad('Use 1–80 animation tracks, including compiled cues.');
  const tracks=compiled.map((t:unknown):MotionTrack=>{
    const {id,target,property,pivot,keys}=record(t);
    if(typeof target!=='string'||!drawableTags.has(d.ids.get(target)?.tag??''))return bad('Animation target is not a drawing layer.');
    if(!['translate','rotate','scale','opacity','path','fill','stroke','visibility'].includes(property)||property==='path'&&d.ids.get(target)?.tag!=='path'||seen.has(target+' '+property))return bad('Unsupported or duplicate motion track.');seen.add(target+' '+property);
    const stableId=id===undefined?'track-'+createHash('sha256').update(target+' '+property).digest('hex').slice(0,24):id;
    if(typeof stableId!=='string'||!idRx.test(stableId)||trackIds.has(stableId))return bad('Motion track IDs must be valid and unique.');
    trackIds.add(stableId);
    if(!Array.isArray(keys)||keys.length<2||keys.length>80)return bad('Use 2–80 keyframes per track.');
    let prev=-1;let previousTopology:string|undefined;
    const checked=keys.map((k:unknown,index:number)=>{
      const {time,value,ease:rawEase}=record(k);const stamp=number(time,0,duration);if(stamp<=prev)return bad('Keyframes must be in strictly increasing order.');prev=stamp;
      const ease=normalizeEasing(rawEase,`${property} track ${target}, key ${index+1}`,warn,property==='visibility'?'step':'linear');
      if(property==='path'){
        const parts=pathParts(value);const topology=parts.map((x)=>typeof x==='number'?'#':x).join('');
        if(previousTopology!==undefined&&previousTopology!==topology)return bad('All deformed path keys need identical topology.');
        previousTopology=topology;
        return {time:stamp,value:parts.join(' '),ease};
      }
      if(property==='fill'||property==='stroke'){
        if(typeof value!=='string'||!/^#[0-9a-fA-F]{6}$/.test(value))return bad('Color keyframes need a six-digit hex color.');
        return {time:stamp,value:value.toLowerCase(),ease};
      }
      if(property==='visibility'){
        if(value!=='hidden'&&value!=='visible')return bad('Visibility keys must be visible or hidden.');
        return {time:stamp,value,ease:'step'};
      }
      return {time:stamp,value:property==='translate'?pair(value,-10000,10000):property==='scale'?pair(value,0.001,5):property==='opacity'?number(value,0,1):number(value,-720,720),ease};
    });
    const shaped=property==='visibility'?checked:checked.map((k,index)=>{
      const {curve,via}=record(keys[index]), extra:{curve?:Curve;via?:[number,number]}={};
      if(curve!==undefined){
        if(Array.isArray(curve)&&curve.length===4&&curve.every((x,i)=>typeof x==='number'&&Number.isFinite(x)&&x>=(i%2?-1:0)&&x<=(i%2?2:1)))extra.curve=curve as Curve;
        else warn?.(`Unsupported easing curve at ${property} track ${target}, key ${index+1}; using its named easing.`);
      }
      if(via!==undefined&&property==='translate')extra.via=pair(via,-20000,20000);
      return extra.curve?{...k,ease:undefined,...extra}:{...k,...extra};
    });
    return {id:stableId,target,property,keys:shaped,pivot:pivot===undefined?undefined:pair(pivot,-10000,10000)};
  });
  const layers=readLayers(o.layers,d), segments=readSegments(o.segments,d,duration,warn), view=readView(o.view,duration,warn);
  return {duration,tracks,...(layers?{layers}:{}),...(segments?{segments}:{}),...(view?{view}:{})};
}
export type Rig = { joints: { id:string; target:string; parent?:string; pivot:[number,number]; min?:number; max?:number }[] };
export function readRig(input:unknown,d:Drawing,m:Motion):Rig|undefined {
  if(input===undefined||input===null)return undefined;
  const {joints}=record(input);
  if(!Array.isArray(joints)||!joints.length||joints.length>64)return bad('Use 1–64 rig joints.');
  const mapped=new Map<string,any>();
  const result=joints.map((j:unknown)=>{
    const {id,target,parent,pivot,min,max}=record(j);
    if(typeof id!=='string'||!idRx.test(id)||mapped.has(id)||typeof target!=='string'||d.ids.get(target)?.tag!=='g')return bad('Rig joint target must be a named SVG group.');
    const v={id,target,parent,pivot:pair(pivot,-10000,10000),min:min===undefined?undefined:number(min,-720,720),max:max===undefined?undefined:number(max,-720,720)};
    if((v.min??-720)>(v.max??720))return bad('Invalid rig joint limits.');
    const track=m.tracks.find(t=>t.target===v.target&&t.property==='rotate');
    const turned=m.layers?.[v.target]?.rotate??0;
    const [less,more]=segmentTurn(m.segments?.[v.target]);
    // a custom curve can overshoot its keys, so the stretch into such a key is sampled as well
    const angles=track?track.keys.flatMap((k,i)=>{
      const a=track.keys[i-1];
      return k.curve&&a?Array.from({length:21},(_,j)=>Number(sampleNumber(track.keys,a.time+(k.time-a.time)*j/20))):[Number(k.value)];
    }):[0];
    if((track||turned||less||more) && angles.some(a=>a+turned+less<(v.min??-720)-1e-6||a+turned+more>(v.max??720)+1e-6))return bad('Rotation exceeds joint limits.');
    if(track?.id?.startsWith('walk-v1-')&&track.pivot&&Math.hypot(track.pivot[0]-v.pivot[0],track.pivot[1]-v.pivot[1])>1e-4)
      return bad('A walk pivot does not match the approved rig joint.');
    if(track&&!track.pivot)track.pivot=v.pivot;
    mapped.set(id,v);return v;
  });
  for(const j of result){
    if(j.parent===undefined)continue;
    const p=mapped.get(j.parent); if(!p||j.parent===j.id)return bad('Invalid rig parent.');
    let n=d.ids.get(j.target)?.parent;while(n&&n!==d.ids.get(p.target))n=n.parent;
    if(!n)return bad('Rig parent must contain its child group.');
  }
  return {joints:result};
}
function value(t:MotionTrack,sec:number):MotionValue {
  const {a,b,mix}=keySpan(t.keys,sec);
  if(mix===null)return a.value;
  if(typeof a.value==='string'&&typeof b.value==='string'){
    if(t.property==='fill'||t.property==='stroke')return gsap.utils.interpolate(a.value,b.value,mix);
    if(t.property!=='path')return a.value;
    const y=pathParts(b.value);return pathParts(a.value).map((x,i)=>typeof x==='string'?x:fmt(gsap.utils.interpolate(x,y[i] as number,mix))).join(' ');}
  return sampleNumber(t.keys,sec);
}
const fmt=(x:number)=>Number(x.toFixed(4));
/** The value of a track at a moment, exactly as the renderer interpolates it (easing included). */
export function sampleTrack(track:MotionTrack,sec:number):MotionValue{return value(track,sec);}
type FrameOptions = {hiddenTargets?:readonly string[]};

/** Serialize static subtrees once for an export while retaining byte-identical frame output. */
export function prepareFrameRenderer(d:Drawing, m:Motion, w:number, h:number, options?:FrameOptions) {
  const dynamic = new Set<El>([d.root]);
  for (const id of [...m.tracks.map(track => track.target), ...Object.keys(m.layers ?? {}), ...Object.keys(m.segments ?? {}), ...(options?.hiddenTargets ?? [])]) {
    for (let node = d.ids.get(id); node && !dynamic.has(node); node = node.parent) dynamic.add(node);
  }
  const staticXml = new Map<El,string>();
  const empty = new Map<string,Record<string,string>>();
  const collect = (node:El) => {
    if (!dynamic.has(node)) staticXml.set(node, serial(node, {}, empty));
    else for (const child of node.children) if (typeof child !== 'string') collect(child);
  };
  collect(d.root);
  return (seconds:number) => frame(d,m,seconds,w,h,options,staticXml);
}

export function drawFrame(d:Drawing,m:Motion,sec:number,w:number,h:number,options?:FrameOptions):string {
  return frame(d,m,sec,w,h,options);
}

function frame(d:Drawing,m:Motion,sec:number,w:number,h:number,options?:FrameOptions,staticXml?:Map<El,string>):string {
  const changed=new Map<string,Record<string,string>>();const motions=new Map<string,Partial<Record<MotionTrack['property'],string>>>();
  const at=Math.min(m.duration,Math.max(0,Number.isFinite(sec)?sec:0));
  for(const t of m.tracks){
    const cur=motions.get(t.target)??{};
    cur[t.property]=trackPart(t.property,value(t,at),t.pivot);
    motions.set(t.target,cur);
  }
  for(const id of [...Object.keys(m.layers??{}),...Object.keys(m.segments??{})])if(!motions.has(id))motions.set(id,{});
  for(const [id,parts] of motions){
    const subject=m.segments?.[id], effect=segmentState(subject,m.duration,at,d.size);
    changed.set(id,layerAttributes(d.ids.get(id)!.attr,parts,m.layers?.[id],effect&&{...effect,pivot:subject!.pivot}));
  }
  for(const id of options?.hiddenTargets??[]){
    if(d.ids.has(id))changed.set(id,{...changed.get(id),display:'none',visibility:'hidden'});
  }
  return serial(d.root,{width:String(w),height:String(h),xmlns:NS,...(m.view?{viewBox:viewBoxAt(m.view,at,viewBoxOf(d))}:{})},changed,staticXml);
}
function serial(el:El,extra:Record<string,string>,changed:Map<string,Record<string,string>>,staticXml?:Map<El,string>):string{
  const cached = staticXml?.get(el);
  if (cached !== undefined) return cached;
  const props={...el.attr,...changed.get(el.attr.id),...extra};
  return `<${el.tag}${Object.entries(props).map(([k,v])=>` ${k}="${escape(v)}"`).join('')}>${el.children.map(v=>typeof v==='string'?escape(v):serial(v,{},changed,staticXml)).join('')}</${el.tag}>`;
}
export function canonicalArtwork(d:Drawing):string{return serial(d.root,{xmlns:NS},new Map());}
