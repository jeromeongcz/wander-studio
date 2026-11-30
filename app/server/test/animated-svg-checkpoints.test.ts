import { defaultPolicy } from '../src/workflow.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildApi } from '../src/api.ts';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { LLMProviderRegistry } from '../src/providers/llm/registry.ts';

// Real API, queue, DB reopen, generation and safety parsers; the model alone is deterministic.
test('confirmed generation resumes saved artwork after restart and a failed motion request without redrawing or auto-approving', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wander-generation-checkpoints-')); const filename = join(root, 'app.db');
  let artworkCalls = 0, motionCalls = 0;const models:string[]=[];
  const firstPolicy=defaultPolicy();firstPolicy.global={model:'exact-a'};
  const firstWorkflow={version:1 as const,providers:{fixture:{active:'balanced' as const,profiles:{balanced:firstPolicy}}}};
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1080 1920"><g id="actor"><rect x="400" y="700" width="150" height="300" fill="#876543"/></g></svg>';
  const llm = new LLMProviderRegistry();
  llm.register({ id:'fixture',kind:'claude',name:'Fixture',terms:{freeTier:'',requiresKey:false,commercialUse:'',privacy:''},async healthCheck(){return {ok:true,detail:'ok'};},async listModels(){return [{id:'exact-a',name:'A'},{id:'exact-b',name:'B'}];},async generateText({prompt,model}){models.push(model??'missing');
    if (prompt.startsWith('Wander Studio • Layered vector artwork')) { artworkCalls++; return svg; }
    if (prompt.startsWith('Wander Studio • Rig and motion')) {
      motionCalls++; if (motionCalls === 1) throw new Error('motion connection failed');
      return JSON.stringify({animation:{duration:2,tracks:[{target:'actor',property:'translate',keys:[{time:0,value:[0,0]},{time:2,value:[70,0]}]}]}});
    }
    throw new Error('unexpected stage: '+prompt.slice(0,80));
  }}); llm.setActive('fixture');
  let db = openDb(filename), engine = new Engine(db), app = buildApi(engine,{root,workflow:firstWorkflow},llm);
  const call = (method:'GET'|'POST'|'PUT',url:string,payload?:object)=>app.inject({method,url,payload});
  const json = async (method:'GET'|'POST'|'PUT',url:string,payload?:object) => {const r=await call(method,url,payload);assert.ok(r.statusCode>=200&&r.statusCode<300,r.body);return r.json();};
  const wait = async (id:string) => {for(let i=0;i<200;i++){const job=await json('GET','/jobs/'+id);if(!['queued','running'].includes(job.state))return job;await delay(10);}assert.fail('job did not finish');};
  try {
    const project = await json('POST','/projects',{name:'Persistent animated response'});
    const board = engine.list(project.id,{kind:'storyboard'})[0];
    engine.saveVersion(board.id,{scenes:[{scene_id:'durable',target_duration:2,visual_description:'A moving actor',asset_type:'illustration'}]});
    await json('PUT',`/projects/${project.id}/animated-svg-settings`,{mode:'animated',strategy:'single-pass',quality:'draft',visualReview:false,stages:{animationPreparation:false,artDirection:false,composition:false,anatomy:false,environmentMaterials:false,lighting:false,texture:false,renderedReview:false,targetedCorrections:false}});
    const path=`/artifacts/${board.id}/animated-svg/0`;
    const request={consent:true,expectedProvider:'fixture',operation:'scene',brief:'A moving actor'};
    const first=await wait((await json('POST',path+'/generate',request)).job.id);
    assert.equal(first.state,'failed',JSON.stringify(first));
    assert.deepEqual([artworkCalls,motionCalls],[1,1]);
    assert.equal(first.checkpoints.filter((s:any)=>s.state==='complete').length,2);
    assert.ok(first.checkpoints.some((s:any)=>s.stage==='asset:artwork'&&s.state==='complete'));
    assert.deepEqual(first.asset_progress,{completed:1,total:1,unit:'monolithic layered artwork'});
    assert.equal((await call('POST',`/jobs/${first.id}/retry`)).statusCode,422,'generic retry cannot bypass renewed consent');
    await app.close(); db.close(); db=openDb(filename); engine=new Engine(db); const changedWorkflow=structuredClone(firstWorkflow);changedWorkflow.providers.fixture.profiles.balanced.global={model:'exact-b'};app=buildApi(engine,{root,workflow:changedWorkflow},llm);
    assert.deepEqual([artworkCalls,motionCalls],[1,1],'restart never calls a provider');
    const changed=await call('POST',path+'/generate',{...request,brief:'Changed scene',resumeJobId:first.id});
    assert.equal(changed.statusCode,409,changed.body);
    assert.deepEqual([artworkCalls,motionCalls],[1,1]);
    await json('GET','/llm/providers/fixture/models');
    const conflictingOverride=await call('POST',path+'/generate',{...request,resumeJobId:first.id,workflowOverride:{model:'exact-b'}});
    assert.equal(conflictingOverride.json().error.code,'STALE_CHECKPOINT','recovery must not silently ignore a conflicting temporary override');
    const resumed=await wait((await json('POST',path+'/generate',{...request,resumeJobId:first.id})).job.id);
    assert.equal(resumed.state,'succeeded',JSON.stringify(resumed));
    assert.deepEqual([artworkCalls,motionCalls],[1,2],'artwork response was reused; only motion repeated');
    assert.deepEqual(models,['exact-a','exact-a','exact-a'],'resumed work uses original workflow model despite new defaults');
    const record=(await json('GET',`/artifacts/${board.id}/animated-svg`))[0];
    assert.equal(record.state,'draft'); assert.equal(record.artworkApproved,false);
    assert.match(record.svg,/<g id="actor">/);
    assert.equal(resumed.retry_of,first.id);
    assert.equal((await json('GET','/jobs/'+first.id)).state,'failed','original failure remains reviewable');
  } finally {await app.close();db.close();await rm(root,{recursive:true,force:true});}
});
