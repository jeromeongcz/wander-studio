import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {openDb} from '../src/db.ts';
import {Engine,EngineError} from '../src/engine.ts';
import {JobRunner} from '../src/jobs.ts';
import {RenderService} from '../src/render/service.ts';
import {parseFormat} from '../src/render/formats.ts';
import {DEFAULT_STYLE} from '../src/captions/track.ts';
import {sha256File} from '../src/media.ts';

async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'render-stage-recovery-')),db=openDb(),engine=new Engine(db),projectId=engine.createProject('Master recovery',['en']);
 const comp=engine.createArtifact({projectId,kind:'composition',label:'Timeline'});
 engine.saveVersion(comp,{version:1,lang:'en',format:parseFormat('vertical_9x16'),duration:3,
  scenes:[{scene_id:'one',index:0,title:'Fixture',start:0,duration:3,timing_source:'audio',asset:{id:'image',sha256:'fixture',rel_path:'still.png',kind:'image',width:1080,height:1920},focal:{x:0.5,y:0.5},camera:{movement:'static'},transition_in:{type:'cut',duration:0}}],
  captions:{enabled:false,style:DEFAULT_STYLE,words:[],placement:[]},audio:{chunks:[],narration_total:3,mix:{},music:[],sfx:[]},overrides:{},source:{}});
 const service=new RenderService(engine,null as never,null as never,{root,maxImportBytes:0,maxRemoteBytes:0}),calls={mix:0,scene:0,clean:0,captioned:0};
 await mkdir(join(root,'cache','mix'),{recursive:true});await mkdir(join(root,'cache','scene_clips'),{recursive:true});
 const clip=join(root,'cache','scene_clips','one.mp4'),mix=join(root,'cache','mix','one.wav');
 const mock=service as any;
 mock.ensureMix=async()=>{calls.mix++;await writeFile(mix,'mix');return mix;};
 mock.ensureSceneClip=async()=>{calls.scene++;await writeFile(clip,'clip');return {path:clip,hash:await sha256File(clip),cached:false};};
 mock.verify=async()=>({width:1080,height:1920,duration:3,bytes:6});
 mock.compose=async(_tl:unknown,_clips:unknown,_mix:unknown,variant:'clean'|'captioned',out:string)=>{calls[variant]++;if(variant==='captioned'&&calls.captioned===1)throw new EngineError('TOOL_FAILED','fixture encoder failure');await writeFile(out,'master');};
 const runner=new JobRunner(engine,{render_composition:async c=>service.render(comp,['clean','captioned'],{signal:c.signal,checkpoint:c.checkpoint,pausePoint:c.pausePoint})});
 return {root,db,engine,projectId,comp,service,calls,runner,clip};
}

test('render retry retains verified scene, mix and successful master when a later variant fails',async()=>{
 const f=await fixture();
 try{
  const first=f.runner.enqueue('render_composition',{projectId:f.projectId,params:{compositionId:f.comp}});await f.runner.idle();
  assert.equal(f.runner.get(first.id).error?.code,'TOOL_FAILED');const saved=f.service.listRenders(f.projectId)[0];assert.ok(saved);
  const retry=f.runner.retry(first.id);await f.runner.idle();assert.equal(f.runner.get(retry.id).state,'succeeded',JSON.stringify(f.runner.get(retry.id).error));
  assert.deepEqual(f.calls,{mix:1,scene:1,clean:1,captioned:2});assert.equal(f.service.listRenders(f.projectId).length,2);assert.ok(f.service.listRenders(f.projectId).some(r=>r.id===saved.id));
 }finally{await f.runner.idle();f.db.close();await rm(f.root,{recursive:true,force:true});}
});

test('retained corrupt intermediates block regeneration until the user explicitly repairs that suffix',async()=>{
 const f=await fixture();
 try{
  const first=f.runner.enqueue('render_composition',{projectId:f.projectId,params:{compositionId:f.comp}});await f.runner.idle();await writeFile(f.clip,'bad!');
  const retry=f.runner.retry(first.id);await f.runner.idle();assert.equal(f.runner.get(retry.id).error?.code,'CHECKPOINT_INVALID');assert.equal(f.calls.scene,1);assert.equal(f.calls.clean,1);
  const repaired=f.runner.retry(retry.id,{fromStage:`render:${f.comp}:scene:0`});await f.runner.idle();assert.equal(f.runner.get(repaired.id).state,'succeeded');assert.equal(f.calls.mix,1);assert.equal(f.calls.scene,2);
 }finally{await f.runner.idle();f.db.close();await rm(f.root,{recursive:true,force:true});}
});
