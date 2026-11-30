import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {mkdtemp,rm,mkdir,writeFile,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDb} from '../src/db.ts';
import {Engine,EngineError} from '../src/engine.ts';
import {JobRunner,type JobHandler} from '../src/jobs.ts';
import {CacheService} from '../src/cache.ts';
import {assertJobResources} from '../src/job-resources.ts';

const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(r=>resolve=r);return {promise,resolve};};
async function until(check:()=>boolean){for(let i=0;i<100;i++){if(check())return;await delay(3);}assert.fail('Condition timed out');}
function fixture(handler:JobHandler, options:ConstructorParameters<typeof JobRunner>[3]={}){
 const db=openDb(),engine=new Engine(db),projectId=engine.createProject('Queue fixture',['en']);
 const a=engine.createArtifact({projectId,kind:'composition',label:'A'}),b=engine.createArtifact({projectId,kind:'composition',label:'B'});
 const runner=new JobRunner(engine,{render_composition:handler,other:async()=>{},provider:handler},undefined,options);
 const enqueue=(id=a,priority=0)=>runner.enqueue('render_composition',{projectId,params:{compositionId:id},priority});
 return {db,engine,projectId,a,b,runner,enqueue};
}

test('durable priority, request deduplication and bounded concurrency with exclusive non-render work',async()=>{
 const gate=deferred(),entered:string[]=[];let active=0,peak=0;
 const f=fixture(async c=>{entered.push(c.params.compositionId);peak=Math.max(peak,++active);await gate.promise;active--;});
 try{
  f.runner.configureQueue({concurrency:2});const first=f.enqueue(f.a,-10),same=f.enqueue(f.a,90),second=f.enqueue(f.b,10);
  assert.equal(first.id,same.id);await until(()=>entered.length===2);assert.deepEqual(entered,[f.b,f.a]);assert.equal(peak,2);
  let other=false;f.runner.handlers.other=async()=>{assert.equal(active,0);other=true;};const waiting=f.runner.enqueue('other',{projectId:f.projectId,priority:100});
  assert.equal(f.runner.get(waiting.id).state,'queued');gate.resolve();await f.runner.idle();assert.equal(other,true);
  assert.equal(f.runner.get(second.id).state,'succeeded');assert.throws(()=>f.runner.configureQueue({concurrency:0}),/1–4/);
 }finally{gate.resolve();await f.runner.idle();f.db.close();}
});

test('overlapping targets serialize even when variants differ; queued cancellation releases dedup key',async()=>{
 const gate=deferred();let calls=0;
 const f=fixture(async()=>{calls++;await gate.promise;});
 try{
  f.runner.configureQueue({concurrency:2});const first=f.enqueue();
  const second=f.runner.enqueue('render_composition',{projectId:f.projectId,params:{compositionId:f.a,variants:['clean']}});
  await until(()=>calls===1);assert.equal(f.runner.get(second.id).state,'queued');f.runner.cancel(second.id);
  const replacement=f.runner.enqueue('render_composition',{projectId:f.projectId,params:{compositionId:f.a,variants:['clean']}});assert.notEqual(replacement.id,second.id);
  gate.resolve();await f.runner.idle();assert.equal(calls,2);assert.equal(f.runner.get(first.id).state,'succeeded');
 }finally{gate.resolve();await f.runner.idle();f.db.close();}
});

test('pending pause finishes a checkpoint; resume and retry retain successful stages',async()=>{
 const gate=deferred();let artwork=0,masters=0,entered=false;
 const f=fixture(async c=>{
  await c.checkpoint('scene',{},async()=>{artwork++;entered=true;await gate.promise;return 'verified';});c.pausePoint();
  return c.checkpoint('master',{},async()=>{if(++masters===1)throw new EngineError('TOOL_FAILED','later failure');return 'master';});
 });
 try{
  const job=f.enqueue();await until(()=>entered);assert.equal(f.runner.pause(job.id).queue?.pause_requested,true);assert.equal(f.runner.get(job.id).state,'running');
  assert.throws(()=>f.runner.resume(job.id),/pending pause/);gate.resolve();await f.runner.idle();assert.equal(f.runner.get(job.id).queue?.paused,true);
  assert.equal(f.enqueue().id,job.id);f.runner.resume(job.id);await f.runner.idle();assert.equal(f.runner.get(job.id).state,'failed');
  const retry=f.runner.retry(job.id);await f.runner.idle();assert.equal(f.runner.get(retry.id).state,'succeeded');assert.deepEqual([artwork,masters],[1,2]);
 }finally{gate.resolve();await f.runner.idle();f.db.close();}
});

test('resource admission defers rendering without failing it or blocking unrelated jobs',async()=>{
 let available=false,calls=0,other=false;
 const f=fixture(async()=>{calls++;},{beforeStart:async j=>{if(j.kind==='render_composition'&&!available)throw new EngineError('RESOURCE_LIMIT','fixture');}});
 try{
  f.runner.configureQueue({resourceRetryMs:10});const render=f.enqueue();await until(()=>f.runner.get(render.id).message==='Waiting for render resources');
  f.runner.handlers.other=async()=>{other=true;available=true;};f.runner.enqueue('other',{projectId:f.projectId});await f.runner.idle();
  assert.equal(other,true);assert.equal(calls,1);assert.equal(f.runner.get(render.id).state,'succeeded');
  assert.throws(()=>assertJobResources({freeDiskBytes:1e12,freeMemoryBytes:1e12,cpuLoad:2,processRssBytes:1},{maxCpuLoad:1}),/CPU/);
  assert.throws(()=>assertJobResources({freeDiskBytes:1e12,freeMemoryBytes:1e12,cpuLoad:0,processRssBytes:20},{maxProcessRssBytes:10}),/memory/);
 }finally{available=true;await f.runner.idle();f.db.close();}
});

test('provider cooldown is durable and does not replay failed calls or delay local renders',async()=>{
 let calls=0;const order:string[]=[];
 const f=fixture(async c=>{if(c.job.kind==='provider'){if(++calls===1)throw new EngineError('RATE_LIMITED','wait',{retryAfterMs:35});order.push('provider');}else order.push('render');});
 try{
  const first=f.runner.enqueue('provider',{projectId:f.projectId,params:{provider:'remote'}});await f.runner.idle();
  assert.equal(f.runner.get(first.id).state,'failed');assert.equal(calls,1);
  f.runner.enqueue('provider',{projectId:f.projectId,params:{provider:'remote'}});f.enqueue();await f.runner.idle();
  assert.deepEqual(order,['render','provider']);assert.equal(calls,2);assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM provider_cooldowns').get()?.n,1);
 }finally{await f.runner.idle();f.db.close();}
});

test('SQLite reopen preserves queue policy, priority, paused jobs and successful checkpoints',async()=>{
 const root=await mkdtemp(join(tmpdir(),'render-queue-restart-'));let db=openDb(join(root,'state.db')),engine=new Engine(db);
 const projectId=engine.createProject('Restart',['en']),compositionId=engine.createArtifact({projectId,kind:'composition',label:'Timeline'});let calls=0;
 const handler:JobHandler=async c=>{await c.checkpoint('scene',{},async()=>{calls++;return 'retained';});c.pausePoint();};
 let runner=new JobRunner(engine,{render_composition:handler});
 try{
  runner.configureQueue({concurrency:2,cacheMaxBytes:1234});const job=runner.enqueue('render_composition',{projectId,params:{compositionId},priority:12});runner.pause(job.id);await runner.idle();
  db.close();db=openDb(join(root,'state.db'));engine=new Engine(db);runner=new JobRunner(engine,{render_composition:handler});await runner.idle();
  assert.equal(runner.get(job.id).queue?.priority,12);assert.equal(runner.queue.policy().cacheMaxBytes,1234);assert.equal(calls,0);
  runner.resume(job.id);await runner.idle();assert.equal(calls,1);assert.equal(runner.get(job.id).state,'succeeded');
  db.prepare("UPDATE jobs SET state='running' WHERE id=?").run(job.id);db.close();db=openDb(join(root,'state.db'));engine=new Engine(db);runner=new JobRunner(engine,{render_composition:handler});await runner.idle();
  assert.equal(runner.get(job.id).error?.code,'INTERRUPTED');const retry=runner.retry(job.id);await runner.idle();assert.equal(runner.get(retry.id).state,'succeeded');assert.equal(calls,1);
 }finally{await runner.idle();db.close();await rm(root,{recursive:true,force:true});}
});

test('changed composition snapshots reject resume before executing new work',async()=>{
 let calls=0;const f=fixture(async()=>{calls++;});
 try{const job=f.enqueue();f.runner.pause(job.id);await f.runner.idle();f.engine.saveVersion(f.a,{changed:true});f.runner.resume(job.id);await f.runner.idle();assert.equal(f.runner.get(job.id).error?.code,'STALE_CHECKPOINT');assert.equal(calls,0);}
 finally{await f.runner.idle();f.db.close();}
});

test('cleanup preserves successful cache checkpoints for failed and paused recovery',async()=>{
 const root=await mkdtemp(join(tmpdir(),'render-cache-recovery-')),path=join(root,'cache','mix','retained.wav');await mkdir(join(root,'cache','mix'),{recursive:true});await writeFile(path,'keep');
 const f=fixture(async c=>{await c.checkpoint('mix',{},async()=>({cacheFiles:[path]}));throw new EngineError('TOOL_FAILED','later failure');});
 try{f.enqueue();await f.runner.idle();const cache=new CacheService({root} as any,f.engine);await cache.prune({maxBytes:0});assert.equal(await readFile(path,'utf8'),'keep');}
 finally{await f.runner.idle();f.db.close();await rm(root,{recursive:true,force:true});}
});

test('HTTP 429 Retry-After is preserved through the existing provider and job runner',async()=>{
 const {openRouterProvider}=await import('../src/providers/llm/openrouter.ts');let requests=0;
 const provider=openRouterProvider({model:'fixture',fetchFn:async req=>{if(String(req).endsWith('/models'))return Response.json({data:[{id:'fixture',pricing:{prompt:0,completion:0},architecture:{input_modalities:['text'],output_modalities:['text']}}]});if(String(req).endsWith('/endpoints'))return Response.json({data:{endpoints:[{provider_name:'fixture',pricing:{prompt:0,completion:0}}]}});requests++;return new Response(JSON.stringify({error:{message:'fixture limit'}}),{status:429,headers:{'content-type':'application/json','retry-after':'0.02'}});}});
 const f=fixture(async()=>provider.generateText({prompt:'fixture'}));
 try{const job=f.runner.enqueue('provider',{projectId:f.projectId,params:{provider:'openrouter'}});const start=Date.now();await f.runner.idle();assert.equal(requests,3);assert.equal(f.runner.get(job.id).error?.code,'RATE_LIMITED');const cooldown=f.db.prepare('SELECT not_before FROM provider_cooldowns WHERE provider_id=?').get('openrouter') as {not_before:number};assert.ok(cooldown.not_before>=start+20);}
 finally{await f.runner.idle();f.db.close();}
});

test('queue backend settings and pause/resume routes expose durable state without production UI',async()=>{
 const {buildApi}=await import('../src/api.ts');const root=await mkdtemp(join(tmpdir(),'queue-api-')),db=openDb(),engine=new Engine(db),app=buildApi(engine,{root});
 try{
  const configured=await app.inject({method:'PUT',url:'/render/queue/settings',payload:{concurrency:2,cacheMaxBytes:4096,minFreeDiskBytes:0}});assert.equal(configured.statusCode,200,configured.body);
  assert.equal((await app.inject({method:'GET',url:'/render/queue/settings'})).json().cacheMaxBytes,4096);
  assert.equal((await app.inject({method:'PUT',url:'/render/queue/settings',payload:{concurrency:9}})).statusCode,422);
  assert.equal((await app.inject({method:'PUT',url:'/render/queue/settings',payload:{unknown:1}})).statusCode,422);
  assert.equal((await app.inject({method:'POST',url:'/jobs/missing/pause'})).statusCode,404);
 }finally{await app.close();db.close();await rm(root,{recursive:true,force:true});}
});

test('integrating the queue preserves V3 paused jobs, priorities, and approved project history', async () => {
  const db = openDb(), engine = new Engine(db);
  const projectId = engine.createProject('Before queue upgrade', ['en']);
  const comp = engine.createArtifact({ projectId, kind: 'composition', label: 'Timeline' });
  const { versionId } = engine.saveVersion(comp, { legacy_content: true });
  const insert = db.prepare("INSERT INTO jobs(id,project_id,kind,state,params_json,created_at,updated_at,priority,paused) VALUES(?,?,'work','queued',?,'before','before',?,?)");
  insert.run('before-a', projectId, '{"name":"paused"}', 17, 1);
  insert.run('before-b', projectId, '{"name":"normal"}', 0, 0);
  insert.run('before-c', projectId, '{"name":"higher"}', 12, 0);
  const ran: string[] = [];
  const runner = new JobRunner(engine, { work: async ({ params }) => { ran.push(params.name); } });
  await runner.idle();
  assert.deepEqual(ran, ['higher', 'normal']);
  assert.equal(runner.get('before-a').paused, true);
  assert.equal(runner.get('before-a').priority, 17);
  assert.equal(engine.get(comp).current_version_id, versionId);
  assert.deepEqual(engine.getContent(comp), { legacy_content: true });
  runner.resume('before-a');
  await runner.idle();
  assert.deepEqual(ran, ['higher', 'normal', 'paused']);
  db.close();
});
