import { JobCheckpoints, classifyJobError, type CheckpointOptions, type StageCheckpoint } from './job-checkpoints.ts';
import { RenderQueueStore, renderJob, type RenderQueuePolicy } from './render/queue-policy.ts';
import { nullLogger, type Logger } from './logger.ts';
import { redact } from './redact.ts';
import { Engine, EngineError } from './engine.ts';
import { ulid } from '../../shared/src/index.ts';

export type JobState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export interface Job {
  id: string;
  project_id: string;
  artifact_id: string | null;
  kind: string;
  state: JobState;
  progress: number;
  message: string | null;
  error: { code: string; message: string; recovery?: string; classification?: string; details?: unknown } | null;
  params: Record<string, unknown>;
  result: unknown;
  log: { t: string; level: string; msg: string }[];
  attempts: number;
  retry_of: string | null;
  superseded_by: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  checkpoints?: StageCheckpoint[];
  waiting_for_exit?: boolean;
  paused: boolean;
  priority: number;
  queue?: {priority:number;paused:boolean;pause_requested:boolean;next_at:number;provider_id:string|null};
  asset_progress?: {completed:number;total:number;unit:string};
}
export interface JobCtx {
  job: Job;
  params: Record<string, any>;
  signal: AbortSignal;
  progress(pct: number, message?: string): void;
  heartbeat(): void;
  pausePoint(): void;
  checkpoint<T>(stage: string, input: unknown, operation: () => Promise<T>, options?: CheckpointOptions<T>): Promise<T>;
  log(msg: string, level?: 'info' | 'warn' | 'error'): void;
}
export type JobHandler = (ctx: JobCtx) => Promise<unknown>;

const RECOVERY: Record<string, string> = {
  WATCHDOG: 'The job stopped reporting progress. Inspect the stage, then explicitly retry; completed checkpoints are kept.',
  INTERRUPTED: 'The app restarted. Explicitly retry to reuse completed stage outputs.',
  STALE_CHECKPOINT: 'Inputs changed. Restore the original inputs or start a new confirmed job.',
  CHECKPOINT_INVALID: 'A saved output failed integrity checks. Repair that stage explicitly.',
  RESOURCE_LIMIT: 'Free disk space or memory, then explicitly retry. Saved checkpoints are retained.',
  PREFLIGHT: 'Fix the failing environment check (see details), then retry the job.',
  TOOL_FAILED: 'An external tool failed. Run the preflight check and confirm FFmpeg is installed, then retry.',
  RENDER_INPUT: 'An asset or audio file is missing. Restore it or relink the scene, rebuild the timeline, then retry.',
  RENDER_VERIFY: 'The output did not pass verification and was discarded. Retry; if it repeats, check disk space and FFmpeg.',
  PROVIDER_ERROR: 'The provider could not be reached or refused the request. Check your network or choose another provider, then retry.',
  ANIMATION_MISSING_LAYERS: 'The model left out required artwork layers twice. Try a simpler scene description or fewer separate layers, then retry.',
  PROTECTED: 'Approved work is protected. Retry with reopen enabled if you intend to replace it.',
  VALIDATION: 'Fix the input described in the message and retry.',
};

const now = () => new Date().toISOString();

function rowToJob(r: any, sanitize: (value: unknown) => any): Job {
  return {
    id: r.id, project_id: r.project_id, artifact_id: r.artifact_id, kind: r.kind, state: r.state, progress: r.progress, message: sanitize(r.message),
    error: r.error ? sanitize(JSON.parse(r.error)) : null, params: JSON.parse(r.params_json), result: r.result_json ? JSON.parse(r.result_json) : null, log: sanitize(JSON.parse(r.log_json)),
    paused: !!r.paused, priority: r.priority ?? 0,
    attempts: r.attempts, retry_of: r.retry_of, superseded_by: r.superseded_by, created_at: r.created_at, started_at: r.started_at, finished_at: r.finished_at,
  };
}

/** SQLite-backed, in-process job queue. One heavy job at a time; progress, cancel, retry and structured failure logs. */
export class JobRunner {
  engine: Engine;
  handlers: Record<string, JobHandler>;
  checkpoints: JobCheckpoints;
  private stallTimeoutMs: number;
  private beforeStart?: (job: Job) => Promise<void>;
  private controllers = new Map<string, AbortController>();
  private pumping = false;
  logger: Logger = nullLogger;
  private parallel: () => number;
  private heavy: (kind: string) => boolean;
  private cooldownMs?: number;
  readonly queue: RenderQueueStore;
  private wakeTimer?: ReturnType<typeof setTimeout>;
  onPolicy?: (policy:RenderQueuePolicy)=>void;
  private sanitize: (value: unknown) => any;
  private waiters: (() => void)[] = [];

  constructor(engine: Engine, handlers: Record<string, JobHandler>, sanitize: (value: unknown) => any = redact, options: { stallTimeoutMs?: number; beforeStart?: (job: Job) => Promise<void>; parallel?: () => number; heavy?: (kind: string) => boolean; cooldownMs?: number } = {}) {
    this.engine = engine;
    this.queue = new RenderQueueStore(engine);
    this.parallel = options.parallel ?? (() => 1);
    this.heavy = options.heavy ?? (() => true);
    this.cooldownMs = options.cooldownMs;
    this.sanitize = sanitize;
    this.handlers = handlers;
    this.checkpoints = new JobCheckpoints(engine, sanitize);
    this.beforeStart = options.beforeStart;
    this.stallTimeoutMs = options.stallTimeoutMs ?? 15 * 60_000;
    if (!Number.isFinite(this.stallTimeoutMs) || this.stallTimeoutMs < 10) throw new EngineError('VALIDATION', 'Watchdog deadline must be at least 10 ms');
    // Never automatically replay a running job (it may have consumed a paid provider request).
    this.engine.db.prepare("UPDATE job_checkpoints SET state='failed',error_json=?,updated_at=? WHERE state='running'").run(JSON.stringify({code:'INTERRUPTED',message:'Stage interrupted by app restart',classification:'interrupted'}), now());
    this.engine.tx(() => {
      const interrupted = this.engine.db.prepare("SELECT id FROM jobs WHERE state = 'running'").all() as { id: string }[];
      for (const { id } of interrupted) {
        const message = 'The app stopped while this job was running';
        this.patch(id, { state: 'failed', message, finished_at: now(), error: JSON.stringify({ code: 'INTERRUPTED', message, recovery: RECOVERY.INTERRUPTED, classification: 'interrupted' }) });
      }
    });
    this.engine.db.prepare("UPDATE job_queue SET active_key=NULL WHERE job_id IN (SELECT id FROM jobs WHERE state NOT IN ('queued','running'))").run();
    if ((this.engine.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state = 'queued'").get() as { n: number }).n) queueMicrotask(() => void this.pump());
  }

  get(id: string): Job {
    const r = this.engine.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as any;
    if (!r) throw new EngineError('NOT_FOUND', `Job ${id} not found`);
    return { ...rowToJob(r, this.sanitize), ...this.queueFlags(id), queue: this.queueInfo(id), checkpoints: this.checkpoints.list(id), asset_progress: this.assetProgress(id, r.kind, JSON.parse(r.params_json)), waiting_for_exit: this.controllers.has(id) && !['queued', 'running'].includes(r.state) };
  }

  list(projectId?: string, state?: string): Job[] {
    const where: string[] = [];
    const args: string[] = [];
    if (projectId) (where.push('project_id = ?'), args.push(projectId));
    if (state) (where.push('state = ?'), args.push(state));
    return (this.engine.db.prepare(`SELECT * FROM jobs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT 200`).all(...args) as any[]).map((row) => ({ ...rowToJob(row, this.sanitize), ...this.queueFlags(row.id), queue: this.queueInfo(row.id), checkpoints: this.checkpoints.list(row.id), asset_progress: this.assetProgress(row.id, row.kind, JSON.parse(row.params_json)), waiting_for_exit: this.controllers.has(row.id) && !['queued', 'running'].includes(row.state) }));
  }

  private assetProgress(id:string, kind:string, params:Record<string,any>) {
    if (kind === 'animated_svg_generate') return {completed:this.checkpoints.list(id).some(cp=>cp.stage==='asset:artwork'&&cp.state==='complete')?1:0,total:1,unit:'monolithic layered artwork'};
    if (kind !== 'sketch_scenes' || !Array.isArray(params.sceneIds)) return undefined;
    const completed = this.checkpoints.list(id).filter(cp=>cp.state==='complete' && params.sceneIds.some((scene:string)=>cp.stage===`sketch:${scene}:attached`)).length;
    return {completed,total:params.sceneIds.length,unit:'scene artwork'};
  }

  enqueue(kind: string, opts: { projectId: string; artifactId?: string; params?: Record<string, unknown>; retryOf?: string; fromStage?: string; priority?:number }): Job {
    if (!this.handlers[kind]) throw new EngineError('VALIDATION', `Unknown job kind "${kind}"`);
    this.engine.getProject(opts.projectId);
    if (opts.artifactId && this.engine.get(opts.artifactId).project_id !== opts.projectId) throw new EngineError('VALIDATION', 'Artifact belongs to a different project');
    const target = ({ render_composition: ['compositionId', 'composition'], align_captions: ['captionId', 'caption'], synthesize_narration: ['audioId', 'audio'], sketch_scenes: ['storyboardId', 'storyboard'], animated_svg_generate: ['id', 'storyboard'], animated_svg_render: ['id', 'storyboard'] } as Record<string, string[]>)[kind];
    if (target) {
      const value = opts.params?.[target[0]];
      if (typeof value !== 'string') throw new EngineError('VALIDATION', `${target[0]} is required`);
      const artifact = this.engine.get(value);
      if (artifact.project_id !== opts.projectId || artifact.kind !== target[1] || opts.artifactId && artifact.id !== opts.artifactId) throw new EngineError('VALIDATION', 'Job target does not match its project, artifact or kind');
    }
    if (kind === 'research_topics') {
      const batch = this.engine.db.prepare('SELECT project_id FROM topic_batches WHERE id=?').get(String(opts.params?.batchId ?? '')) as { project_id: string } | undefined;
      if (!batch || batch.project_id !== opts.projectId) throw new EngineError('VALIDATION', 'Research batch belongs to a different project');
    }
    if (opts.retryOf) {
      const source = this.get(opts.retryOf);
      if (this.controllers.has(source.id)) throw new EngineError('BUSY', 'Wait for the previous operation to exit before retrying');
      if (source.project_id !== opts.projectId || source.kind !== kind || source.artifact_id !== (opts.artifactId ?? null) || !['failed', 'cancelled'].includes(source.state)) throw new EngineError('VALIDATION', 'Retry source does not match this failed job');
      if (source.superseded_by) throw new EngineError('BAD_TRANSITION', 'A later attempt already exists. Open that attempt to continue recovery.');
      if (opts.fromStage !== undefined && !this.checkpoints.list(source.id).some((s) => s.stage === opts.fromStage)) throw new EngineError('VALIDATION', 'Choose an existing stage to repair');
    }
    const priority = opts.priority ?? (opts.retryOf ? this.queue.get(opts.retryOf).priority : 0);
    if (opts.priority !== undefined) this.validatePriority(priority);
    const targets = opts.retryOf ? JSON.parse(this.queue.get(opts.retryOf).targets_json) : this.queue.targets(kind,opts.projectId,opts.params??{});
    const key = this.queue.key(kind,opts.projectId,opts.params??{},targets);
    if(key){const duplicate=this.engine.db.prepare('SELECT job_id FROM job_queue WHERE active_key=?').get(key) as {job_id:string}|undefined;if(duplicate)return this.get(duplicate.job_id);}
    const id = ulid();
    const t = now();
    this.engine.tx(() => {
      this.engine.db
        .prepare('INSERT INTO jobs (id, project_id, artifact_id, kind, state, params_json, retry_of, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(id, opts.projectId, opts.artifactId ?? null, kind, 'queued', JSON.stringify(opts.params ?? {}), opts.retryOf ?? null, t, t);
      const provider = (opts.params?.ai as any)?.provider ?? opts.params?.provider;
      this.engine.db.prepare('INSERT INTO job_queue(job_id,priority,provider_id,active_key,targets_json) VALUES(?,?,?,?,?)').run(id,priority,typeof provider==='string'?provider:null,key,JSON.stringify(targets));
      if (opts.retryOf) {
        this.checkpoints.inherit(opts.retryOf, id, opts.fromStage);
        this.engine.db.prepare('UPDATE jobs SET superseded_by=? WHERE id=?').run(id, opts.retryOf);
      }
      if (kind === 'research_topics') {
        this.engine.db.prepare("UPDATE topic_batches SET job_id=?, state='queued', message=NULL, finished_at=NULL WHERE id=?").run(id, String(opts.params?.batchId));
      }
    });
    queueMicrotask(() => void this.pump());
    return this.get(id);
  }

  cancel(id: string): Job {
    const j = this.get(id);
    if (j.state === 'queued') {
      this.patch(id, { state: 'cancelled', finished_at: now(), message: 'Cancelled before it started' });
      this.engine.db.prepare('UPDATE job_queue SET active_key=NULL WHERE job_id=?').run(id);
      queueMicrotask(()=>void this.pump());
    } else if (j.state === 'running') {
      this.controllers.get(id)?.abort(new EngineError('CANCELLED', 'Cancelled by user'));
      this.patch(id, { message: 'Cancellation requested; waiting for the active operation to stop' });
    } else throw new EngineError('BAD_TRANSITION', `Job is already ${j.state}`);
    return this.get(id);
  }

  retry(id: string, options: { fromStage?: string } = {}): Job {
    const j = this.get(id);
    if (j.state !== 'failed' && j.state !== 'cancelled') throw new EngineError('BAD_TRANSITION', `Only failed or cancelled jobs can be retried (this one is ${j.state})`);
    if(j.kind==='animated_svg_generate')
      throw new EngineError('VALIDATION','Start generation again from Storyboard to confirm the provider and references.');
    return this.enqueue(j.kind, { projectId: j.project_id, artifactId: j.artifact_id ?? undefined, params: j.params, retryOf: j.id, fromStage: options.fromStage });
  }

  /** Remove a job's history. Running or queued jobs must be cancelled first. */
  delete(id: string): { deleted: true } {
    const j = this.get(id);
    if (this.controllers.has(id) || j.state === 'queued' || j.state === 'running') throw new EngineError('BAD_TRANSITION', `Wait for the operation to exit before deleting it (it is ${j.state})`);
    this.engine.db.prepare('DELETE FROM jobs WHERE id = ?').run(id);
    return { deleted: true };
  }

  private queueFlags(id: string) { const q = this.queue.get(id); return { paused: !!q.paused, priority: q.priority }; }
  cooldownSeconds(): number {
    const row = this.engine.db.prepare("SELECT MAX(not_before) AS until FROM provider_cooldowns").get() as {until: number|null};
    return Math.max(0, Math.ceil(((row.until ?? 0) - Date.now()) / 1000));
  }
  schedule() { void this.pump(); }
  private queueInfo(id:string) { const q=this.queue.get(id);return {priority:q.priority,paused:!!q.paused,pause_requested:!!q.pause_requested,next_at:q.next_at,provider_id:q.provider_id}; }
  private validatePriority(priority:number){if(!Number.isInteger(priority)||priority < -100||priority>100)throw new EngineError('VALIDATION','Priority must be an integer from -100 to 100');}
  prioritize(id:string,priority?:number){const bump = priority === undefined; if (priority !== undefined) this.validatePriority(priority);const j=this.get(id);if(j.state!=='queued')throw new EngineError('BAD_TRANSITION',j.state==='running'?'This job is already running.':'Only queued jobs can be prioritized');const top=(this.engine.db.prepare("SELECT COALESCE(MAX(q.priority),0) AS p FROM job_queue q JOIN jobs j ON j.id=q.job_id WHERE j.state='queued'").get() as {p:number}).p; this.engine.db.prepare('UPDATE job_queue SET priority=?, paused=CASE WHEN ? THEN 0 ELSE paused END, pause_requested=CASE WHEN ? THEN 0 ELSE pause_requested END WHERE job_id=?').run(priority??(j.priority>0&&j.priority>=top?j.priority:top+1),+bump,+bump,id);queueMicrotask(()=>void this.pump());return this.get(id);}
  pause(id:string){const j=this.get(id);if(j.state==='running'&&!renderJob(j.kind))throw new EngineError('BAD_TRANSITION','A running job cannot be paused; cancel it to stop.');if(!['queued','running'].includes(j.state))throw new EngineError('BAD_TRANSITION',`Job is already ${j.state}`);this.engine.db.prepare('UPDATE job_queue SET paused=?,pause_requested=1 WHERE job_id=?').run(j.state==='queued'?1:0,id);queueMicrotask(()=>void this.pump());return this.get(id);}
  resume(id:string){const j=this.get(id);if(j.state!=='queued'||!j.queue?.paused)throw new EngineError('BAD_TRANSITION',j.queue?.pause_requested?'Wait for the pending pause to reach a checkpoint':'Only a paused job can be resumed');this.engine.db.prepare('UPDATE job_queue SET paused=0,pause_requested=0,next_at=0 WHERE job_id=?').run(id);queueMicrotask(()=>void this.pump());return this.get(id);}
  configureQueue(patch:Partial<RenderQueuePolicy>){const policy=this.queue.configure(patch);this.onPolicy?.(policy);queueMicrotask(()=>void this.pump());return policy;}
  /** Paused jobs do not prevent a graceful drain. Deferred runnable jobs do. */
  idle(): Promise<void> {
    return this.controllers.size || this.pumping || this.pending().length ? new Promise(res=>this.waiters.push(res)) : Promise.resolve();
  }
  private pending(){return this.engine.db.prepare("SELECT j.id FROM jobs j JOIN job_queue q ON q.job_id=j.id WHERE j.state='queued' AND q.paused=0 ORDER BY q.priority DESC,j.id").all() as {id:string}[];}

  private patch(id: string, p: Record<string, unknown>) {
    const keys = Object.keys(p);
    if (typeof p.state === 'string') {
      const row = this.engine.db.prepare('SELECT kind, project_id FROM jobs WHERE id = ?').get(id) as { kind: string; project_id: string | null } | undefined;
      let code: string | undefined;
      try { code = typeof p.error === 'string' ? JSON.parse(p.error).code : undefined; } catch { /* not JSON */ }
      this.logger[p.state === 'failed' ? 'warn' : 'info']('job.state', { job: id, kind: row?.kind, project: row?.project_id ?? undefined, state: p.state, code });
    }
    const update = () => {
      this.engine.db.prepare(`UPDATE jobs SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...(keys.map((k) => p[k]) as never[]), now(), id);
    };
    if (p.state === 'failed' || p.state === 'cancelled') {
      const finish = () => {
        update();
        const diagnostic = typeof p.error === 'string' ? JSON.parse(p.error).message : p.message;
        this.engine.db.prepare("UPDATE topic_batches SET state=?, message=?, finished_at=? WHERE job_id=? AND state IN ('queued','running')").run(p.state as string, String(diagnostic ?? ''), String(p.finished_at), id);
      };
      if (this.engine.db.isTransaction) finish(); else this.engine.tx(finish);
    } else update();
  }

  private async pump() {
    if(this.pumping)return;
    this.pumping=true;clearTimeout(this.wakeTimer);
    let wakeAt=Infinity;
    try {
      const policy=this.queue.policy();
      for(const row of this.pending()){
        const job=this.get(row.id), q=this.queue.get(row.id);
        const cooldown=q.provider_id ? this.engine.db.prepare('SELECT not_before FROM provider_cooldowns WHERE provider_id=?').get(q.provider_id) as {not_before:number}|undefined : undefined;
        const unspecified = !q.provider_id && job.params.ai ? this.engine.db.prepare("SELECT not_before FROM provider_cooldowns WHERE provider_id='__unassigned__'").get() as {not_before:number}|undefined : undefined;
        const ready=Math.max(q.next_at,cooldown?.not_before??0,unspecified?.not_before??0);
        if(ready>Date.now()){wakeAt=Math.min(wakeAt,ready);continue;}
        const active=[...this.controllers.keys()].map(id=>this.get(id));
        if (renderJob(job.kind)) {
          if (active.some(j => !renderJob(j.kind)) || active.length >= policy.concurrency) break;
        } else {
          if (active.some(j => renderJob(j.kind)) || active.length >= Math.max(1, Math.min(4, this.parallel()))) break;
          if (this.heavy(job.kind) && active.some(j => this.heavy(j.kind))) continue;
        }
        const targets=JSON.parse(q.targets_json) as {id:string}[];
        if(active.some(j=>(JSON.parse(this.queue.get(j.id).targets_json) as {id:string}[]).some(t=>targets.some(x=>x.id===t.id))))continue;
        void this.execute(row.id).finally(()=>void this.pump());

      }
    } finally {
      this.pumping=false;
      if(Number.isFinite(wakeAt))this.wakeTimer=setTimeout(()=>void this.pump(),Math.max(1,wakeAt-Date.now()));
      if(!this.controllers.size&&!this.pending().length)this.waiters.splice(0).forEach(w=>w());
    }
  }

  private async execute(id: string) {
    const job = this.get(id);
    const ac = new AbortController();
    this.controllers.set(id, ac);
    const log: Job['log'] = [...job.log];
    let admitted=false;
    let timer: ReturnType<typeof setTimeout>;
    const heartbeat = () => {
      ac.signal.throwIfAborted();
      clearTimeout(timer);
      timer = setTimeout(() => {
        const error = new EngineError('WATCHDOG', 'Job stopped reporting progress');
        ac.abort(error);
        this.patch(id, { state: 'failed', message: 'Watchdog stopped the job; waiting for its operation to exit', finished_at: now(), error: JSON.stringify({ code: error.code, message: error.message, classification: 'interrupted', recovery: RECOVERY.WATCHDOG }) });
      }, this.stallTimeoutMs);
    };
    heartbeat();
    const flush = () => this.patch(id, { log_json: JSON.stringify(log.slice(-200)) });
    this.patch(id, { state: 'running', started_at: now(), attempts: job.attempts + 1, error: null, finished_at:null });
    const ctx: JobCtx = {
      job,
      params: job.params,
      signal: ac.signal,
      heartbeat,
      pausePoint: () => {ac.signal.throwIfAborted();if(this.queue.get(id).pause_requested)throw new EngineError('PAUSED','Paused at a completed render checkpoint');},
      checkpoint: (stage, input, operation, options) => this.checkpoints.run(id, stage, input, ac.signal, heartbeat, operation, options),
      progress: (pct, message) => { heartbeat(); this.patch(id, { progress: Number.isFinite(pct) ? Math.max(0, Math.min(1, pct)) : 0, ...(message !== undefined ? { message: this.sanitize(message) } : {}) }); },
      log: (msg, level = 'info') => {
        heartbeat();
        log.push({ t: now(), level, msg: this.sanitize(msg) });
        flush();
      },
    };
    try {
      const targets=JSON.parse(this.queue.get(id).targets_json) as {id:string;version:string|null}[];
      for(const target of targets)if(this.engine.get(target.id).current_version_id!==target.version)throw new EngineError('STALE_CHECKPOINT','Composition changed since this render was queued; start a new confirmed render');
      ctx.pausePoint();
      await this.beforeStart?.(job);
      admitted=true;
      ac.signal.throwIfAborted();
      const result = await this.handlers[job.kind](ctx);
      ac.signal.throwIfAborted();
      this.patch(id, { state: 'succeeded', progress: 1, result_json: JSON.stringify(result ?? null), finished_at: now(), message: 'Done' });
    } catch (e) {
      const reason = ac.signal.aborted ? ac.signal.reason : e;
      const err = reason instanceof EngineError ? reason : new EngineError((reason as {code?:string})?.code ?? 'INTERNAL', (reason as Error)?.message ?? 'Job failed',(reason as {details?:unknown})?.details);
      if(err.code==='PAUSED'){
        this.engine.db.prepare('UPDATE job_queue SET paused=1 WHERE job_id=?').run(id);
        this.patch(id,{state:'queued',message:'Paused at a completed render checkpoint'});
      } else if(err.code==='RESOURCE_LIMIT' && renderJob(job.kind) && !admitted){
        this.engine.db.prepare('UPDATE job_queue SET next_at=? WHERE job_id=?').run(Date.now()+this.queue.policy().resourceRetryMs,id);
        this.patch(id,{state:'queued',message:'Waiting for render resources'});
      } else if (err.code === 'CANCELLED') {
        log.push({ t: now(), level: 'warn', msg: 'Cancelled by user' });
        this.patch(id, { state: 'cancelled', finished_at: now(), message: 'Cancelled', log_json: JSON.stringify(log) });
      } else {
        if(err.code==='RATE_LIMITED'){
          const provider=this.queue.get(id).provider_id ?? (job.params.ai ? '__unassigned__' : null);
          const retry=Number((err.details as any)?.retryAfterMs);
          if(provider)this.engine.db.prepare('INSERT INTO provider_cooldowns VALUES(?,?) ON CONFLICT(provider_id) DO UPDATE SET not_before=MAX(not_before,excluded.not_before)').run(provider,Date.now()+(Number.isFinite(retry)&&retry>0?Math.min(retry,3600_000):(this.cooldownMs??this.queue.policy().providerCooldownMs)));
        }
        log.push({ t: now(), level: 'error' , msg: this.sanitize(`${err.code}: ${err.message}`) });
        this.patch(id, { state: 'failed', finished_at: now(), message: 'Failed', log_json: JSON.stringify(log), error: JSON.stringify(this.sanitize({ code: err.code, message: err.message, recovery: RECOVERY[err.code], classification: classifyJobError(err), details: err.details })) });
      }
    } finally {
      clearTimeout(timer!);
      this.controllers.delete(id);
      if(!['queued','running'].includes(this.get(id).state))this.engine.db.prepare('UPDATE job_queue SET active_key=NULL WHERE job_id=?').run(id);
    }
  }
}
