import { createHash } from 'node:crypto';
import { EngineError } from './engine.ts';
let recorder:((entry:{kind:string;changes:string[];beforeHash:string;afterHash:string})=>void)|undefined;
export function configureRepairRecorder(next:typeof recorder){recorder=next;}
const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
function notify(kind:string,changes:string[],before:string,after:string){if(changes.length)try{recorder?.({kind,changes,beforeHash:digest(before),afterHash:digest(after)});}catch{}}
export interface RepairResult<T>{value:T;changes:string[];repaired:boolean}
/** Bounded syntax-only repairs. Semantic keys, values, SVG elements, layers and references are never removed. */
export function repairGenerated<T>(text:string,kind:'json'|'svg',validate:(source:string)=>T):RepairResult<T>{
  if(Buffer.byteLength(text)>2*1024*1024)throw new EngineError('VALIDATION','Generated output exceeds local repair limit');
  const changes:string[]=[];
  let source=text.replace(/^\uFEFF/,'').trim();
  if(source!==text)changes.push('Removed outer whitespace / BOM');
  const fenced=source.match(/^```(?:json|svg|xml)?\s*\n([\s\S]*?)\n```$/i);
  if(fenced){source=fenced[1];changes.push('Removed outer code fence');}
  try{const value=validate(source);notify(kind,changes,text,source);return {value,changes,repaired:changes.length>0};}catch(original){
    let repaired=source;
    if(kind==='json'){
      let quoted=false,escaped=false,out='';
      for(let i=0;i<source.length;i++){
        const c=source[i];
        if(quoted){out+=c;if(escaped)escaped=false;else if(c==='\\')escaped=true;else if(c==='"')quoted=false;continue;}
        if(c==='"')quoted=true;
        if(c===','&&/^\s*[}\]]/.test(source.slice(i+1)))continue;
        out+=c;
      }
      repaired=out;if(out!==source)changes.push('Removed trailing JSON separators outside strings');
    }else{
      // Bare ampersands are XML syntax errors; known/numeric entities and all markup stay intact.
      repaired=source.replace(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/g,'&amp;');
      if(repaired!==source)changes.push('Escaped bare XML ampersands');
    }
    if(repaired===source)throw original;
    const value=validate(repaired);notify(kind,changes,text,repaired);return {value,changes,repaired:true};
  }
}
