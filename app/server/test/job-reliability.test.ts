import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openDb } from '../src/db.ts';
import { Engine, EngineError } from '../src/engine.ts';
import { JobRunner, type JobHandler } from '../src/jobs.ts';
import { assertJobResources, parseVmStat } from '../src/job-resources.ts';
import { classifyJobError } from '../src/job-checkpoints.ts';
import { Studio } from '../src/services.ts';
import { LLMProviderRegistry } from '../src/providers/llm/registry.ts';

function fixture(handlers: Record<string, JobHandler>, options: ConstructorParameters<typeof JobRunner>[3] = {}) {
  const db = openDb(); const engine = new Engine(db); const projectId = engine.createProject('Recovery fixture', ['en']);
  const runner = new JobRunner(engine, handlers, undefined, options);
  return { db, engine, projectId, runner };
}
async function until(predicate: () => boolean) {
  for (let i = 0; i < 200; i++) { if (predicate()) return; await delay(5); }
  assert.fail('Condition did not become true');
}

test('failed stage recovery reuses completed output and targeted repair repeats only the chosen suffix', async () => {
  let artwork = 0, motion = 0, encode = 0;
  const ctx = fixture({ work: async c => {
    const svg = await c.checkpoint('artwork', { prompt: 'approved brief' }, async () => { artwork++; return '<svg/>'; });
    const animation = await c.checkpoint('motion', { svg }, async () => { if (++motion === 1) throw new EngineError('PROVIDER_ERROR', 'motion provider failed'); return { duration: 6 }; });
    return c.checkpoint('encode', { animation }, async () => { if (++encode === 1) throw new EngineError('TOOL_FAILED', 'encoder failed'); return 'verified'; });
  } });
  try {
    const first = ctx.runner.enqueue('work', { projectId: ctx.projectId }); await ctx.runner.idle();
    const second = ctx.runner.retry(first.id); await ctx.runner.idle();
    assert.deepEqual([artwork, motion, encode], [1, 2, 1]);
    assert.equal(ctx.runner.get(second.id).state, 'failed');
    const third = ctx.runner.retry(second.id, { fromStage: 'motion' }); await ctx.runner.idle();
    assert.equal(ctx.runner.get(third.id).state, 'succeeded');
    assert.deepEqual([artwork, motion, encode], [1, 3, 2]);
    assert.equal(ctx.runner.get(first.id).state, 'failed', 'original history remains intact');
  } finally { ctx.db.close(); }
});

test('changed inputs and corrupt saved outputs stop before regeneration until explicitly repaired', async () => {
  let input = 'first', calls = 0;
  const ctx = fixture({ work: async c => { await c.checkpoint('art', { input }, async () => { calls++; return 'artwork'; }); throw new EngineError('TOOL_FAILED', 'later failure'); } });
  try {
    const first = ctx.runner.enqueue('work', { projectId: ctx.projectId }); await ctx.runner.idle();
    input = 'changed'; const stale = ctx.runner.retry(first.id); await ctx.runner.idle();
    assert.equal(ctx.runner.get(stale.id).error?.code, 'STALE_CHECKPOINT'); assert.equal(calls, 1);
    input = 'first'; ctx.db.prepare("UPDATE job_checkpoints SET output_json='\"corrupt\"' WHERE job_id=?").run(stale.id);
    const corrupt = ctx.runner.retry(stale.id); await ctx.runner.idle();
    assert.equal(ctx.runner.get(corrupt.id).error?.code, 'CHECKPOINT_INVALID'); assert.equal(calls, 1);
    const repaired = ctx.runner.retry(corrupt.id, { fromStage: 'art' }); await ctx.runner.idle();
    assert.equal(calls, 2); assert.equal(ctx.runner.get(repaired.id).error?.code, 'TOOL_FAILED');
    assert.throws(() => ctx.runner.retry(repaired.id, { fromStage: 'missing' }), /existing stage/);
  } finally { ctx.db.close(); }
});

test('checkpoints survive a fresh database connection and interrupted work never replays automatically', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wander-durable-jobs-')); const filename = join(root, 'jobs.db');
  let db = openDb(filename); let engine = new Engine(db); const projectId = engine.createProject('Restart', ['en']);
  let calls = 0;
  const handler: JobHandler = async c => { await c.checkpoint('art', { version: 1 }, async () => { calls++; return { svg: '<svg/>' }; }); throw new Error('stop before motion'); };
  let runner = new JobRunner(engine, { work: handler });
  try {
    const first = runner.enqueue('work', { projectId }); await runner.idle();
    db.prepare("UPDATE jobs SET state='running' WHERE id=?").run(first.id);
    db.close(); db = openDb(filename); engine = new Engine(db); runner = new JobRunner(engine, { work: handler });
    await runner.idle(); assert.equal(calls, 1); assert.equal(runner.get(first.id).error?.code, 'INTERRUPTED');
    const resumed = runner.retry(first.id); await runner.idle();
    assert.equal(calls, 1); assert.equal(runner.get(resumed.id).checkpoints?.[0].state, 'complete');
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test('only explicitly safe transient stages retry, with bounded attempts; provider errors never auto-repeat', async () => {
  let network = 0, provider = 0;
  const ctx = fixture({ work: async c => {
    await c.checkpoint('network', {}, async () => { if (++network < 3) throw new EngineError('ECONNRESET', 'connection reset'); return 'ok'; }, { retry: { maxAttempts: 3, delayMs: 1 } });
    return c.checkpoint('provider', {}, async () => { provider++; throw new EngineError('PROVIDER_ERROR', 'unusable output'); }, { retry: { maxAttempts: 3, delayMs: 1 } });
  } });
  try {
    const job = ctx.runner.enqueue('work', { projectId: ctx.projectId }); await ctx.runner.idle();
    assert.deepEqual([network, provider], [3, 1]);
    assert.equal(ctx.runner.get(job.id).error?.classification, 'permanent');
    assert.equal(ctx.runner.get(job.id).checkpoints?.[0].attempts, 3);
  } finally { ctx.db.close(); }
});

test('cancelled stage cannot publish a late output; watchdog holds the queue until noncooperative work exits', async () => {
  let release!: () => void, entered = false, next = false;
  const gate = new Promise<void>(r => { release = r; });
  const ctx = fixture({ slow: async c => c.checkpoint('pending', {}, async () => { entered = true; await gate; return 'late result'; }), next: async () => { next = true; return true; } }, { stallTimeoutMs: 35 });
  try {
    const slow = ctx.runner.enqueue('slow', { projectId: ctx.projectId }); const queued = ctx.runner.enqueue('next', { projectId: ctx.projectId });
    await until(() => entered && ctx.runner.get(slow.id).state === 'failed');
    assert.equal(ctx.runner.get(slow.id).error?.code, 'WATCHDOG');
    assert.equal(ctx.runner.get(slow.id).waiting_for_exit, true); assert.equal(next, false);
    assert.throws(() => ctx.runner.retry(slow.id), /previous operation to exit/);
    assert.throws(() => ctx.runner.delete(slow.id), /operation to exit/);
    release(); await ctx.runner.idle();
    assert.equal(ctx.runner.get(slow.id).checkpoints?.[0].state, 'failed');
    assert.equal(ctx.runner.get(slow.id).waiting_for_exit, false);
    assert.equal(ctx.runner.get(queued.id).state, 'succeeded'); assert.equal(next, true);
  } finally { release(); await ctx.runner.idle(); ctx.db.close(); }
});

test('user cancellation preserves prior checkpoints and discards the current stage output', async () => {
  let release!: () => void, entered = false;
  const gate = new Promise<void>(r => { release = r; });
  const ctx = fixture({ work: async c => { await c.checkpoint('kept', {}, async () => 'keep'); return c.checkpoint('pending', {}, async () => { entered = true; await gate; return 'discard'; }); } });
  try {
    const job = ctx.runner.enqueue('work', { projectId: ctx.projectId }); await until(() => entered);
    ctx.runner.cancel(job.id); release(); await ctx.runner.idle();
    const result = ctx.runner.get(job.id); assert.equal(result.state, 'cancelled');
    assert.deepEqual(result.checkpoints?.map(s => s.state), ['complete', 'failed']);
    assert.equal(ctx.db.prepare('SELECT output_json FROM job_checkpoints WHERE job_id=? AND stage=?').get(job.id, 'pending')?.output_json, null);
  } finally { release(); await ctx.runner.idle(); ctx.db.close(); }
});

test('resource failures stop before handler execution and return actionable classification', async () => {
  let calls = 0;
  const ctx = fixture({ work: async () => { calls++; } }, { beforeStart: async () => assertJobResources({ freeDiskBytes: 0, freeMemoryBytes: 0 }) });
  try {
    const job = ctx.runner.enqueue('work', { projectId: ctx.projectId }); await ctx.runner.idle();
    assert.equal(calls, 0); assert.equal(ctx.runner.get(job.id).error?.classification, 'resource');
    assert.match(ctx.runner.get(job.id).error?.recovery ?? '', /Free disk/);
    assert.equal(classifyJobError(new EngineError('VALIDATION', 'bad')), 'input');
  } finally { ctx.db.close(); }
});

test('cross-project artifact targets and retry sources are rejected before queue insertion', async () => {
  const ctx = fixture({ work: async () => {}, render_composition: async () => {} });
  try {
    const other = ctx.engine.createProject('Other', ['en']);
    const artifact = ctx.engine.createArtifact({ projectId: other, kind: 'composition', label: 'foreign' });
    assert.throws(() => ctx.runner.enqueue('work', { projectId: ctx.projectId, artifactId: artifact }), /different project/);
    assert.throws(() => ctx.runner.enqueue('render_composition', { projectId: ctx.projectId, params: {compositionId:artifact} }), /does not match/);
    assert.equal(ctx.runner.list().length, 0);
  } finally { ctx.db.close(); }
});

test('queued sketch work never switches provider after admission', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wander-pinned-jobs-')); const db = openDb(); const engine = new Engine(db);
  const llm = new LLMProviderRegistry(); let calls = 0;
  for (const id of ['one', 'two']) llm.register({ id, kind: 'claude', name: id, terms: { freeTier:'',requiresKey:false,commercialUse:'',privacy:'' }, async healthCheck(){return {ok:true,detail:'ok'};},async generateText(){calls++;return '<svg/>';} });
  llm.setActive('one'); const studio = new Studio(engine,{root},llm);
  try {
    const { createProject } = await import('../src/pipeline.ts'); const projectId = createProject(engine,{name:'Pin fixture',languages:['en'],formats:['vertical_9x16']});
    const board = engine.list(projectId,{kind:'storyboard'})[0];
    engine.saveVersion(board.id,{scenes:[{scene_id:'pin',target_duration:2,visual_description:'A tree'}]});
    const queued = studio.sketches.start(board.id,{}); llm.setActive('two'); await studio.jobs.idle();
    assert.equal(studio.jobs.get(queued.job.id).error?.code,'STALE'); assert.equal(calls,0);
  } finally { await studio.jobs.idle(); db.close(); await rm(root,{recursive:true,force:true}); }
});

test('sketch batch retry keeps the completed scene asset and repeats only the failed scene request', async () => {
  const root=await mkdtemp(join(tmpdir(),'wander-sketch-checkpoints-')); const db=openDb(); const engine=new Engine(db);
  const llm=new LLMProviderRegistry(); const calls=[0,0];
  llm.register({id:'fixture',kind:'claude',name:'Fixture',terms:{freeTier:'',requiresKey:false,commercialUse:'',privacy:''},async healthCheck(){return {ok:true,detail:'ok'};},async generateText({prompt}){
    const index=prompt.includes('scene 1 of 2')?0:1;calls[index]++;
    if(index===1&&calls[index]===1)throw new Error('second scene failed');
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1080 1920"><rect width="1080" height="1920" fill="${index?'#116633':'#334499'}"/></svg>`;
  }});llm.setActive('fixture');const studio=new Studio(engine,{root},llm);
  try {
    const {createProject}=await import('../src/pipeline.ts');const projectId=createProject(engine,{name:'Retain sketches',languages:['en'],formats:['vertical_9x16']});
    const board=engine.list(projectId,{kind:'storyboard'})[0];
    engine.saveVersion(board.id,{scenes:[{scene_id:'first',target_duration:2,visual_description:'Blue room'},{scene_id:'second',target_duration:2,visual_description:'Green room'}]});
    // Scene assets normally follow storyboard approval; create the corresponding targets for this fixture.
    for(const sceneId of ['first','second'])engine.createArtifact({projectId,kind:'scene_asset',sceneId,label:sceneId});
    const first=studio.sketches.start(board.id,{}).job;await studio.jobs.idle();
    assert.equal(studio.jobs.get(first.id).state,'failed');
    assert.deepEqual(calls,[1,1]);const saved=studio.sketches.list(board.id)[0].asset_id;
    assert.ok(saved);
    const second=studio.jobs.retry(first.id);await studio.jobs.idle();
    assert.equal(studio.jobs.get(second.id).state,'succeeded',JSON.stringify(studio.jobs.get(second.id).error));
    assert.deepEqual(calls,[1,2]);assert.equal(studio.sketches.list(board.id)[0].asset_id,saved);
  }finally{await studio.jobs.idle();db.close();await rm(root,{recursive:true,force:true});}
});


test('superseded attempts cannot replay paid stages even after deleting the later history', async () => {
  let calls = 0;
  const ctx = fixture({ work: async c => c.checkpoint('generate', {}, async () => {
    if (++calls === 1) throw new Error('first attempt failed');
    return 'complete';
  }) });
  try {
    const first = ctx.runner.enqueue('work', { projectId: ctx.projectId });
    await ctx.runner.idle();
    const second = ctx.runner.retry(first.id);
    await ctx.runner.idle();
    assert.equal(ctx.runner.get(second.id).state, 'succeeded');
    assert.throws(() => ctx.runner.retry(first.id), /later attempt/);
    ctx.runner.delete(second.id);
    assert.throws(() => ctx.runner.retry(first.id), /later attempt/);
    assert.equal(calls, 2);
  } finally { ctx.db.close(); }
});

test('research batches follow rejection, retry and cancellation before execution', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wander-research-admission-'));
  const db = openDb();
  const engine = new Engine(db);
  const llm = new LLMProviderRegistry();
  llm.register({ id: 'fixture', kind: 'claude', name: 'Fixture', terms: { freeTier: '', requiresKey: false, commercialUse: '', privacy: '' }, async healthCheck() { return { ok: true, detail: '' }; }, async generateText() { assert.fail('Unexpected generation'); } });
  llm.setActive('fixture');
  const studio = new Studio(engine, { root, jobResources: { minFreeMemoryBytes: Number.MAX_SAFE_INTEGER } }, llm);
  try {
    const projectId = engine.createProject('Admission failure', ['en']);
    const { job, batch } = studio.research.startBatch(projectId, { count: 1 });
    await studio.jobs.idle();
    assert.equal(studio.jobs.get(job.id).error?.code, 'RESOURCE_LIMIT');
    assert.equal(studio.research.batch(batch.id).state, 'failed');
    const retry = studio.jobs.retry(job.id);
    assert.equal(studio.research.batch(batch.id).state, 'queued');
    assert.equal(studio.research.batch(batch.id).job_id, retry.id);
    studio.jobs.cancel(retry.id);
    assert.equal(studio.research.batch(batch.id).state, 'cancelled');
  } finally { await studio.jobs.idle(); db.close(); await rm(root, { recursive: true, force: true }); }
});

test('project research sends its explicitly configured stage model', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wander-research-model-'));
  const db = openDb();
  const engine = new Engine(db);
  const llm = new LLMProviderRegistry();
  const calls: (string | undefined)[] = [];
  llm.register({
    id: 'fixture', kind: 'claude', name: 'Fixture', terms: { freeTier: '', requiresKey: false, commercialUse: '', privacy: '' },
    async healthCheck() { return { ok: true, detail: '' }; },
    async generateText({ model }) { calls.push(model); throw new Error('fixture ends the request'); },
  });
  llm.setActive('fixture');
  const studio = new Studio(engine, { root, selectedLLMModel: 'global', videoModelsProvider: 'fixture', videoModels: { research: 'research-model' } }, llm);
  try {
    const projectId = engine.createProject('Research model', ['en']);
    studio.research.startBatch(projectId, { count: 1 });
    await studio.jobs.idle();
    assert.deepEqual(calls, ['research-model']);
  } finally { await studio.jobs.idle(); db.close(); await rm(root, { recursive: true, force: true }); }
});

test('macOS available memory includes the cached pages the system gives up on demand', () => {
  const sample = 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:   4236.\nPages active:   332796.\nPages inactive:   331616.\nPages speculative:   432.\nPages purgeable:   2295.\n';
  assert.equal(parseVmStat(sample), (4236 + 331616 + 432 + 2295) * 16384);
  assert.equal(parseVmStat('unexpected output'), null);
});

