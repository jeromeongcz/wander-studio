import { createHash } from 'node:crypto';
import { canonical, Engine, EngineError } from '../engine.ts';
import type { JobResourceLimits } from '../job-resources.ts';

export interface RenderQueuePolicy extends JobResourceLimits {
  concurrency: number;
  resourceRetryMs: number;
  providerCooldownMs: number;
  cacheMaxBytes: number | null;
  cacheTtlDays: number | null;
}
export const renderJob = (kind: string) => kind === 'render_composition' || kind === 'batch_render';
export class RenderQueueStore {
  readonly engine:Engine;
  constructor(engine: Engine) {
    this.engine=engine;
    // Additive sidecars avoid altering the existing durable jobs/checkpoints schema.
    engine.db.exec(`CREATE TABLE IF NOT EXISTS render_queue_settings (id INTEGER PRIMARY KEY CHECK(id=1), policy_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS job_queue (job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE, priority INTEGER NOT NULL DEFAULT 0,
      paused INTEGER NOT NULL DEFAULT 0, pause_requested INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0,
      provider_id TEXT, active_key TEXT UNIQUE, targets_json TEXT NOT NULL DEFAULT '[]');
      CREATE TABLE IF NOT EXISTS provider_cooldowns (provider_id TEXT PRIMARY KEY, not_before INTEGER NOT NULL);
      `);
    const legacy=engine.db.prepare('SELECT j.* FROM jobs j LEFT JOIN job_queue q ON q.job_id=j.id WHERE q.job_id IS NULL').all() as any[];
    for(const job of legacy){
      const params=JSON.parse(job.params_json);let targets:unknown[]=[];
      try{targets=this.targets(job.kind,job.project_id,params);}catch{}
      const provider=params.ai?.provider??params.provider;
      const key=['queued','running'].includes(job.state)?this.key(job.kind,job.project_id,params,targets):null;
      const unique=key&&!engine.db.prepare('SELECT 1 FROM job_queue WHERE active_key=?').get(key)?key:null;
      engine.db.prepare('INSERT INTO job_queue(job_id,provider_id,targets_json,priority,paused,active_key) VALUES(?,?,?,?,?,?)').run(job.id,typeof provider==='string'?provider:null,JSON.stringify(targets),job.priority??0,job.paused??0,unique);
    }
  }
  policy(): RenderQueuePolicy {
    const row = this.engine.db.prepare('SELECT policy_json FROM render_queue_settings WHERE id=1').get() as {policy_json:string}|undefined;
    return { concurrency: 1, resourceRetryMs: 1000, providerCooldownMs: 30_000, cacheMaxBytes: null, cacheTtlDays: null, ...(row ? JSON.parse(row.policy_json) : {}) };
  }
  configure(patch: Partial<RenderQueuePolicy>) {
    const allowed = ['concurrency','resourceRetryMs','providerCooldownMs','cacheMaxBytes','cacheTtlDays','minFreeDiskBytes','minFreeMemoryBytes','maxCpuLoad','maxProcessRssBytes'];
    if (!patch || typeof patch !== 'object' || Object.keys(patch).some(k => !allowed.includes(k))) throw new EngineError('VALIDATION','Unknown render queue setting');
    const next = {...this.policy(),...patch};
    for (const [key,value] of Object.entries(next)) {
      if ((key==='cacheMaxBytes'||key==='cacheTtlDays'||key==='maxCpuLoad'||key==='maxProcessRssBytes') && value===null) continue;
      if (typeof value!=='number'||!Number.isFinite(value)||value<0) throw new EngineError('VALIDATION',`${key} must be a finite non-negative number`);
      if (key==='concurrency'&&(!Number.isInteger(value)||value<1||value>4)) throw new EngineError('VALIDATION','Render concurrency must be 1–4');
      if (key==='resourceRetryMs'&&(value<10||value>60_000)) throw new EngineError('VALIDATION','Resource retry must be 10–60000 ms');
      if (key==='providerCooldownMs'&&(value<10||value>3600_000)) throw new EngineError('VALIDATION','Provider cooldown must be 10–3600000 ms');
      if (['cacheMaxBytes','minFreeDiskBytes','minFreeMemoryBytes','maxProcessRssBytes'].includes(key)&&!Number.isSafeInteger(value)) throw new EngineError('VALIDATION',`${key} must be integer bytes`);
    }
    this.engine.db.prepare('INSERT INTO render_queue_settings VALUES(1,?) ON CONFLICT(id) DO UPDATE SET policy_json=excluded.policy_json').run(JSON.stringify(next));return next;
  }
  get(id:string) { return this.engine.db.prepare('SELECT * FROM job_queue WHERE job_id=?').get(id) as {priority:number;paused:number;pause_requested:number;next_at:number;provider_id:string|null;active_key:string|null;targets_json:string}; }
  targets(kind:string,projectId:string,params:Record<string,any>) {
    if (!renderJob(kind)) return [];
    const artifacts = kind==='render_composition' ? [this.engine.get(params.compositionId)] : this.engine.list(projectId,{kind:'composition',state:'approved'}).filter(c=>(!params.langs||params.langs.includes(c.lang_code))&&(!params.formats||params.formats.includes(c.format)));
    if (artifacts.some(a=>a.project_id!==projectId||a.kind!=='composition')) throw new EngineError('VALIDATION','Composition must belong to this project');
    return artifacts.map(a=>({id:a.id,version:a.current_version_id})).sort((a,b)=>a.id.localeCompare(b.id));
  }
  key(kind:string,projectId:string,params:Record<string,any>,targets:unknown) {
    if(!renderJob(kind))return null;
    return createHash('sha256').update(canonical({kind,projectId,params:{...params,reopen:params.reopen===true,variants:[...new Set(params.variants??['captioned','clean'])].sort(),langs:params.langs?[...params.langs].sort():undefined,formats:params.formats?[...params.formats].sort():undefined},targets})).digest('hex');
  }
}
