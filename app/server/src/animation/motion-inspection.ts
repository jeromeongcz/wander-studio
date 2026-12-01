import {Resvg} from '@resvg/resvg-js';
import {rasterizeSvg} from './safe-raster.ts';
import {drawFrame,parseArtwork,drawingTarget,type Drawing,type Motion,type DrawingElement} from './model.ts';
import type {DepthPlane} from './motion-editor.ts';
import {EngineError} from '../engine.ts';

export interface MotionInspectionOptions{targets?:string[];intentionalOffscreen?:string[];intentionalOverlaps?:[string,string][];safeMargin?:number;depths?:Record<string,DepthPlane>}
type Box={x:number;y:number;width:number;height:number};
type Warning={opaquePixelOverlap?:number;sampleSize?:[number,number];code:string;severity:'warning'|'info';targets:string[];time:number;message:string};
const inside=(node:DrawingElement,parent:DrawingElement)=>{for(let n:DrawingElement|undefined=node;n;n=n.parent)if(n===parent)return true;return false;};
const definitions=new Set('defs symbol clipPath mask filter marker pattern linearGradient radialGradient'.split(' '));

/** Isolate a visible subtree while retaining its transforms, ancestors and inert definitions. */
function isolated(frame:string,id:string){
  const drawing=parseArtwork(frame),target=drawingTarget(drawing,id);
  if(!target)return undefined;
  const hide=(node:DrawingElement)=>{
    if(definitions.has(node.tag)||inside(node,target))return;
    if(!inside(target,node)){node.attr.display='none';return;}
    for(const child of node.children)if(typeof child!=='string')hide(child);
  };
  hide(drawing.root);
  const empty={duration:1,tracks:[]} as Motion;
  return {box:new Resvg(drawFrame(drawing,empty,0,drawing.size[0],drawing.size[1]),{font:{loadSystemFonts:false}}).getBBox(),drawing};
}
function overlap(a:Box,b:Box){return Math.max(0,Math.min(a.x+a.width,b.x+b.width)-Math.max(a.x,b.x))*Math.max(0,Math.min(a.y+a.height,b.y+b.height)-Math.max(a.y,b.y));}

/** Bounded local observations, not an exhaustive continuous collision or aesthetic quality proof. */
export async function inspectMotion(drawing:Drawing,motion:Motion,options:MotionInspectionOptions={},signal?:AbortSignal){
  const margin=options.safeMargin??0.05;
  if(typeof margin!=='number'||!Number.isFinite(margin)||margin<0||margin>0.25)throw new EngineError('VALIDATION','Safe margin must be 0–0.25 of the canvas.');
  const requested=options.targets??[...new Set(motion.tracks.map(t=>t.target))];
  if(!Array.isArray(requested)||requested.some(id=>typeof id!=='string'||!drawingTarget(drawing,id)))throw new EngineError('VALIDATION','Inspection targets must be drawable layers.');
  if(options.intentionalOffscreen!==undefined&&(!Array.isArray(options.intentionalOffscreen)||options.intentionalOffscreen.some(id=>!requested.includes(id))))throw new EngineError('VALIDATION','Intentional off-screen targets must be inspected layers.');
  if(options.intentionalOverlaps!==undefined&&(!Array.isArray(options.intentionalOverlaps)||options.intentionalOverlaps.length>32||options.intentionalOverlaps.some(pair=>!Array.isArray(pair)||pair.length!==2||pair.some(id=>!requested.includes(id)))))throw new EngineError('VALIDATION','Intentional overlap pairs must use inspected layers.');
  const ratio=drawing.size[0]/drawing.size[1],width=Math.max(1,Math.round(Math.min(224,224*ratio))),height=Math.max(1,Math.round(Math.min(224,224/ratio)));
  const targets=[...new Set(requested)].slice(0,12),times=[0,0.13,0.29,0.47,0.61,0.83,1].map(f=>motion.duration*f);
  const warnings:Warning[]=[],boxes:Record<string,(Box|null)[]>={},seen=new Set<string>();
  const warn=(w:Warning)=>{const key=w.code+w.targets.join(':');if(!seen.has(key)){seen.add(key);warnings.push(w);}};
  for(const id of targets)boxes[id]=[];
  for(const time of times){
    signal?.throwIfAborted();
    const frame=drawFrame(drawing,motion,time,drawing.size[0],drawing.size[1]);
    const isolatedDrawings=new Map<string,Drawing>(),alpha=new Map<string,Buffer>();
    for(const id of targets){
      const item=isolated(frame,id),b=item?.box;if(item)isolatedDrawings.set(id,item.drawing);boxes[id].push(b?{x:b.x,y:b.y,width:b.width,height:b.height}:null);
      if(!b)continue;
      const off=b.x<0||b.y<0||b.x+b.width>drawing.size[0]||b.y+b.height>drawing.size[1];
      const edge=b.x<margin*drawing.size[0]||b.y<margin*drawing.size[1]||b.x+b.width>(1-margin)*drawing.size[0]||b.y+b.height>(1-margin)*drawing.size[1];
      if(off||edge)warn({code:off?'offscreen':'safe_area',severity:options.intentionalOffscreen?.includes(id)?'info':'warning',targets:[id],time,message:options.intentionalOffscreen?.includes(id)?'Declared intentional off-screen motion is retained.':off?'Sampled transformed bounds cross the canvas; inspect clipping.':'Sampled bounds enter the configured safe margin.'});
    }
    for(let a=0;a<targets.length;a++)for(let b=a+1;b<targets.length;b++){
      const one=targets[a],two=targets[b],first=drawing.ids.get(one)!,second=drawing.ids.get(two)!;
      if(inside(first,second)||inside(second,first)||options.depths?.[one]==='background'||options.depths?.[two]==='background')continue;
      const x=boxes[one].at(-1),y=boxes[two].at(-1);
      if(x&&y&&overlap(x,y)>Math.min(x.width*x.height,y.width*y.height)*0.02&&!seen.has('possible_overlap'+[one,two].join(':'))){
        const pixels=async(id:string)=>{if(!alpha.has(id)){signal?.throwIfAborted();const d=isolatedDrawings.get(id)!;alpha.set(id,(await rasterizeSvg(drawFrame(d,{duration:1,tracks:[]},0,width,height),{options:{font:{loadSystemFonts:false}},pixels:true,signal})).pixels!);}return alpha.get(id)!;};
        const pa=await pixels(one),pb=await pixels(two);let count=0;for(let p=3;p<pa.length;p+=4)if(pa[p]>32&&pb[p]>32)count++;
        if(!count)continue;
        const intended=options.intentionalOverlaps?.some(pair=>pair.includes(one)&&pair.includes(two));
        warn({code:'possible_overlap',severity:intended?'info':'warning',targets:[one,two],time,opaquePixelOverlap:count,sampleSize:[width,height],message:intended?'Declared intentional overlap is retained.':'Sampled transformed layers have overlapping opaque pixels; inspect whether this intersection is intended. This is not a continuous collision/contact solver.'});
      }
    }
  }
  const frames: {time:number;png:string}[]=[];let prior:Buffer|undefined,changed=0,absolute=0,comparisons=0;
  for(const f of [0,0.29,0.61,1]){
    signal?.throwIfAborted();
    const image=await rasterizeSvg(drawFrame(drawing,motion,motion.duration*f,width,height),{options:{font:{loadSystemFonts:false}},pixels:true,signal});
    const pixels=image.pixels!;
    if(prior){for(let i=0;i<pixels.length;i+=4){let delta=0;for(let c=0;c<4;c++){const diff=Math.abs(pixels[i+c]-prior[i+c]);absolute+=diff;delta=Math.max(delta,diff);}if(delta>8)changed++;}comparisons++;}
    frames.push({time:motion.duration*f,png:image.png.toString('base64')});prior=pixels;
  }
  const pixelComparisons=Math.max(1,width*height*comparisons),visibility={sampleCount:frames.length,width,height,changedPixelFraction:changed/pixelComparisons,meanAbsoluteDifference:absolute/(pixelComparisons*4*255),threshold:8,measurement:'Observed RGBA changes at fixed sample times; not a quality score or proof of continuous motion.'};
  if(!changed)warn({code:'no_sampled_pixel_change',severity:'info',targets:[],time:0,message:'No pixel change was observed at these sample times. Stillness, occlusion or cyclic motion may be intentional; inspect playback.'});
  return {warnings,boxes,times,visibility,frames,coverage:{inspected:targets.length,requested:requested.length,limit:12,continuous:false,notes:'Transformed renderer bounds are approximate for paths, filters, masks and referenced geometry. No automatic clipping, collision resolution or approval is applied.'}};
}
