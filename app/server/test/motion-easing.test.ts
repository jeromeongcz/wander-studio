import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { MOTION_EASINGS } from '../../shared/src/motion-easing.ts';
import { buildApi } from '../src/api.ts';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { parseArtwork, readMotion, drawFrame } from '../src/animation/model.ts';
import { normalizeEasing, easingProgress, MOTION_EASING_ENUM } from '../src/animation/easing.ts';
import { buildAnimatedMotionPrompt, buildTargetedMotionRefinementPrompt } from '../src/animation/prompt-directives.ts';
import { LLMProviderRegistry } from '../src/providers/llm/registry.ts';

const svg='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><g id="actor"><rect width="10" height="10"/><g id="mid"><rect width="5" height="5"/><g id="tip"><rect width="2" height="2"/></g></g></g></svg>';
const drawing=parseArtwork(svg);
const motion=(ease?:unknown)=>({duration:2,tracks:[{target:'actor',property:'translate',keys:[{time:0,value:[0,0]},{time:2,value:[40,0],ease}]}]});
const response=(ease:unknown)=>JSON.stringify({animation:motion(ease)});

test('motion easing keeps every canonical curve and normalizes common aliases without a warning',()=>{
  const warnings:string[]=[];
  const normalize=(value:unknown)=>normalizeEasing(value,'fixture',x=>warnings.push(x));
  for(const easing of MOTION_EASINGS)assert.equal(normalize(easing),easing);
  for(const [value,easing] of Object.entries({'ease-in-out':'smooth',' Ease In ':'easeIn','ease_out':'easeOut','power1.out':'easeOut','hold':'step','none':'linear'}))assert.equal(normalize(value),easing);
  assert.equal(normalize(undefined),undefined);
  assert.deepEqual(warnings,[]);
  for(const value of ['cubic-bezier(.1,.2,.3,.4)','__proto__',null,42,''])assert.equal(normalize(value),'linear');
  assert.equal(warnings.length,5);
  assert.ok(warnings.every(x=>x==='Unsupported easing at fixture; using linear.'));
});

test('compiled keyframes and frame samples preserve curves, default linear motion and exact holds',()=>{
  for(const [value,expected,offset] of [['linear','linear',10],['smooth','smooth',6.25],['easeIn','easeIn',2.5],['power1.out','easeOut',17.5],['hold','step',0],['???','linear',10],[undefined,undefined,10]] as const){
    const m=readMotion(motion(value),drawing);
    assert.equal(m.tracks[0].keys[1].ease,expected);
    assert.equal(easingProgress(m.tracks[0].keys[1].ease as any,0.25)*40,offset);
    const samples=(sec:number)=>drawFrame(drawing,m,sec,100,100);
    assert.equal(samples(0.5),drawFrame(drawing,readMotion(motion(expected),drawing),0.5,100,100));
    if(expected==='step'){assert.equal(samples(0.5),samples(0));assert.notEqual(samples(2),samples(0.5));}
  }
  const warnings:string[]=[];
  const v=readMotion({duration:2,tracks:[{target:'actor',property:'visibility',keys:[{time:0,value:'visible'},{time:2,value:'hidden',ease:'nope'}]}]},drawing,x=>warnings.push(x));
  assert.equal(v.tracks[0].keys[1].ease,'step');
  assert.deepEqual(warnings,['Unsupported easing at visibility track actor, key 2; using step.']);
  assert.throws(()=>readMotion({duration:2,tracks:[{target:'missing',property:'translate',keys:motion('ease-in').tracks[0].keys}]},drawing),/not a drawing layer/);
});

test('motion compilers normalize IK, ambient, bend and parallax easings before baking',()=>{
  const warnings:string[]=[];
  const read=(extra:object)=>readMotion({duration:2,...extra},drawing,x=>warnings.push(x));
  const ik=(ease:unknown)=>({upperGroup:'actor',lowerGroup:'mid',origin:[0,0],upperLength:10,lowerLength:10,bend:'clockwise',keys:[{time:0,target:[0,15]},{time:2,target:[3,14],ease}]});
  assert.deepEqual(read({ik:[ik('ease-out')]}),read({ik:[ik('easeOut')]}));
  assert.equal(read({ik:[ik('bad')]}).tracks[0].keys[1].ease,'linear');
  const chain=(ease:unknown)=>({groups:['actor','mid','tip'],origin:[0,0],lengths:[10,10,10],keys:[{time:0,target:[2,25],ease},{time:2,target:[6,22]}]});
  assert.deepEqual(read({ikChains:[chain('ease-in-out')]}),read({ikChains:[chain('smooth')]}));
  assert.deepEqual(read({ikChains:[chain('bad')]}),read({ikChains:[chain('linear')]}));
  assert.equal(read({cycles:[{target:'actor',property:'opacity',from:0,to:1,period:1,ease:'bad'}]}).tracks[0].keys[1].ease,'linear');
  assert.equal(read({character:{bends:[{targets:['actor','mid'],pivots:[[0,0],[0,0]],keys:[{time:0,degrees:0},{time:2,degrees:40,ease:42}]}]}}).tracks[0].keys[1].ease,'smooth');
  assert.equal(read({camera:{parallax:{layers:[{target:'actor',depth:1}],easing:'ease-in-out'}}}).tracks[0].keys[1].ease,'smooth');
  assert.equal(read({camera:{parallax:{layers:[{target:'actor',depth:1}],easing:'hold'}}}).tracks[0].keys[1].ease,'smooth');
  assert.match(warnings.join('\n'),/IK 1, key 2[\s\S]+IK chain 1, key 1[\s\S]+ambient cycle 1[\s\S]+character bend 1, key 2[\s\S]+Camera parallax/);
});

test('generation and targeted-refinement prompt schemas share the engine easing enum',()=>{
  for(const prompt of [
    buildAnimatedMotionPrompt({duration:2,context:'{}',targets:['actor'],allowIK:true,allowCycles:true}),
    buildTargetedMotionRefinementPrompt({duration:2,context:'{}',targets:['actor'],tracks:[],notes:'Improve timing'}),
  ]){
    assert.ok(prompt.includes('ease?:'+MOTION_EASING_ENUM));
    assert.match(prompt,/including IK keys, cycles and character bends/);
    assert.match(prompt,/No CSS names, custom curves/);
  }
});

test('Generate Artwork Motion uses one mocked request, and a legacy failed reply can recover after restart without any provider',async()=>{
  const root=await mkdtemp(join(tmpdir(),'wander-easing-'));const filename=join(root,'test.db');
  const llm=new LLMProviderRegistry();let calls=0;
  llm.register({id:'fixture',kind:'claude',name:'Fixture',terms:{freeTier:'',requiresKey:false,commercialUse:'',privacy:''},
    async healthCheck(){return {ok:true,detail:'ok'};},
    async generateText({prompt}){calls++;assert.match(prompt,/Rig and motion/);return response('unsupported');}});
  llm.setActive('fixture');
  let db=openDb(filename),engine=new Engine(db),app=buildApi(engine,{root},llm);
  const req=(method:'GET'|'POST',url:string,payload?:object)=>app.inject({method,url,payload});
  const ok=async(method:'GET'|'POST',url:string,payload?:object)=>{
    const r=await req(method,url,payload);assert.ok(r.statusCode>=200&&r.statusCode<300,r.body);return r.json();
  };
  const wait=async(id:string)=>{
    for(let n=0;n<150;n++){const job=await ok('GET','/jobs/'+id);if(!['queued','running'].includes(job.state))return job;await delay(15);}
    assert.fail('motion job did not finish');
  };
  try{
    const {id}=await ok('POST','/projects',{name:'Saved easing reply'});
    const board=engine.list(id,{kind:'storyboard'})[0];
    const scenes=['fresh','legacy','corrupt','missing'].map(scene_id=>({scene_id,asset_type:'illustration',target_duration:2,visual_description:'Gesture'}));
    engine.saveVersion(board.id,{scenes});
    const url=`/artifacts/${board.id}/animated-svg`;
    const artworks=[];
    for(let i=0;i<scenes.length;i++){
      const art=await ok('POST',url+'/'+i+'/import',{svg,artworkOnly:true});
      artworks.push(await ok('POST',url+'/'+i+'/approve-artwork',{revision:art.revision}));
    }
    const fresh=await wait((await ok('POST',url+'/0/generate',{revision:artworks[0].revision,operation:'motion',consent:true,expectedProvider:'fixture'})).job.id);
    assert.equal(fresh.state,'succeeded',JSON.stringify(fresh));
    assert.match(fresh.result.warnings[0],/using linear/);
    assert.ok(fresh.log.some((entry:any)=>entry.level==='warn'&&entry.msg.includes('using linear')));
    assert.equal(calls,1);
    // Fixture: the exact shape left by the old compiler after checkpointing the provider response.
    const stage='llm:2:motion', payload=JSON.stringify(response('ease-in-out')), sha=createHash('sha256').update(payload).digest('hex');
    const stamp=new Date().toISOString(), storyboardVersion=engine.get(board.id).current_version_id;
    for(let i=1;i<scenes.length;i++){
      const jobId='legacy-easing-'+i;
      const params={id:board.id,i,sceneId:scenes[i].scene_id,storyboardVersion,revision:artworks[i].revision,operation:'motion',provider:'fixture',referenceBatch:'lost-after-restart'};
      db.prepare(`INSERT INTO jobs(id,project_id,artifact_id,kind,state,params_json,error,created_at,updated_at)
        VALUES(?,?,?,'animated_svg_generate','failed',?,?,?,?)`).run(jobId,id,board.id,JSON.stringify(params),JSON.stringify({code:'VALIDATION',message:'Unknown easing.'}),stamp,stamp);
      if(i!==3)db.prepare(`INSERT INTO job_checkpoints(job_id,stage,ordinal,input_hash,state,output_json,output_hash,attempts,updated_at)
        VALUES(?,?,1,'legacy prompt hash','complete',?,?,1,?)`).run(jobId,stage,payload,i===2?'corrupt':sha,stamp);
    }
    await app.close();db.close();db=openDb(filename);engine=new Engine(db);app=buildApi(engine,{root},new LLMProviderRegistry());
    const mismatch=await req('POST',url+'/2/generate',{revision:artworks[2].revision,recoverMotionJobId:'legacy-easing-1'});
    assert.equal(mismatch.json().error.code,'STALE_CHECKPOINT');
    const missing=await req('POST',url+'/3/generate',{revision:artworks[3].revision,recoverMotionJobId:'legacy-easing-3'});
    assert.equal(missing.json().error.code,'CHECKPOINT_INVALID');
    const corrupt=await wait((await ok('POST',url+'/2/generate',{revision:artworks[2].revision,recoverMotionJobId:'legacy-easing-2'})).job.id);
    assert.equal(corrupt.error.code,'CHECKPOINT_INVALID');
    const recovered=await wait((await ok('POST',url+'/1/generate',{revision:artworks[1].revision,recoverMotionJobId:'legacy-easing-1'})).job.id);
    assert.equal(recovered.state,'succeeded',JSON.stringify(recovered));
    assert.equal(recovered.retry_of,'legacy-easing-1');
    assert.equal(recovered.checkpoints[0].attempts,1,'completed provider checkpoint was not rerun');
    assert.equal(calls,1,'only the fresh mocked job called a provider; local recovery ran with none configured');
    const [newMotion,saved,unchanged]=await ok('GET',url);
    assert.equal(newMotion.animation.tracks[0].keys[1].ease,'linear');
    assert.deepEqual(newMotion.easingWarnings,fresh.result.warnings);
    assert.equal(saved.svg,artworks[1].svg);assert.equal(saved.artworkHash,artworks[1].artworkHash);
    assert.equal(saved.artworkApproved,true);assert.equal(saved.state,'draft');assert.equal(saved.parentRevision,artworks[1].revision);
    assert.equal(saved.animation.tracks[0].keys[1].ease,'smooth');
    assert.notEqual(drawFrame(drawing,readMotion(saved.animation,drawing),0.5,100,100),drawFrame(drawing,readMotion(saved.animation,drawing),0,100,100));
    assert.equal(unchanged.revision,artworks[2].revision);
  }finally{await app.close();db.close();await rm(root,{recursive:true,force:true});}
});
