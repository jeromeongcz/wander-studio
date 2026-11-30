import { nullLogger, type Logger } from './logger.ts';
import { JobCheckpoints, classifyJobError, type CheckpointOptions, type StageCheckpoint } from './job-checkpoints.ts';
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
  /** a queued job the person has paused: it stays queued (so nothing else starts a duplicate) but is not picked up until resumed */
  paused: boolean;
  /** higher runs first among queued jobs; 0 is the normal order (oldest first) */
  priority: number;
}
export interface JobCtx {
  job: Job;
  params: Record<string, any>;
  signal: AbortSignal;
  progress(pct: number, message?: string): void;
  heartbeat(): void;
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
    attempts: r.attempts, retry_of: r.retry_of, superseded_by: r.superseded_by, created_at: r.created_at, started_at: r.started_at, finished_at: r.finished_at, paused: !!r.paused, priority: r.priority ?? 0,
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
  private parallel: () => number;
  private heavy: (kind: string) => boolean;
  private cooldownMs: number;
  private running = new Set<string>();
  private heavyRunning = 0;
  /** AI jobs are not started until this time after a provider rate limit; nothing is dropped or switched */
  private coolingUntil = 0;
  private coolTimer: ReturnType<typeof setTimeout> | null = null;
  private sanitize: (value: unknown) => any;
  /** Structured log of job state changes (ids, kind, state, error code only; no params or results). */
  logger: Logger = nullLogger;
  private waiters: (() => void)[] = [];

  constructor(engine: Engine, handlers: Record<string, JobHandler>, sanitize: (value: unknown) => any = redact, options: { stallTimeoutMs?: number; beforeStart?: (job: Job) => Promise<void>; /** how many jobs may run at once (1 = strictly one at a time, the default) */ parallel?: () => number; /** kinds that use the CPU hard (renders, encodes): at most one of these runs at a time */ heavy?: (kind: string) => boolean; /** how long AI jobs wait after a provider rate limit */ cooldownMs?: number } = {}) {
    this.engine = engine;
    this.sanitize = sanitize;
    this.handlers = handlers;
    this.checkpoints = new JobCheckpoints(engine, sanitize);
    this.beforeStart = options.beforeStart;
    this.parallel = options.parallel ?? (() => 1);
    this.heavy = options.heavy ?? (() => true);
    this.cooldownMs = options.cooldownMs ?? 60_000;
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
    if ((this.engine.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state = 'queued' AND paused = 0").get() as { n: number }).n) queueMicrotask(() => void this.pump());
  }

  get(id: string): Job {
    const r = this.engine.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as any;
    if (!r) throw new EngineError('NOT_FOUND', `Job ${id} not found`);
    return { ...rowToJob(r, this.sanitize), checkpoints: this.checkpoints.list(id), waiting_for_exit: this.controllers.has(id) && !['queued', 'running'].includes(r.state) };
  }

  list(projectId?: string, state?: string): Job[] {
    const where: string[] = [];
    const args: string[] = [];
    if (projectId) (where.push('project_id = ?'), args.push(projectId));
    if (state) (where.push('state = ?'), args.push(state));
    return (this.engine.db.prepare(`SELECT * FROM jobs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT 200`).all(...args) as any[]).map((row) => ({ ...rowToJob(row, this.sanitize), checkpoints: this.checkpoints.list(row.id), waiting_for_exit: this.controllers.has(row.id) && !['queued', 'running'].includes(row.state) }));
  }

  enqueue(kind: string, opts: { projectId: string; artifactId?: string; params?: Record<string, unknown>; retryOf?: string; fromStage?: string }): Job {
    if (!this.handlers[kind]) throw new EngineError('VALIDATION', `Unknown job kind "${kind}"`);
    this.engine.getProject(opts.projectId);
    if (opts.artifactId && this.engine.get(opts.artifactId).project_id !== opts.projectId) throw new EngineError('VALIDATION', 'Artifact belongs to a different project');
    const target = ({ render_composition: ['compositionId', 'composition'], align_captions: ['captionId', 'caption'], synthesize_narration: ['audioId', 'audio'], sketch_scenes: ['storyboardId', 'storyboard'], draft_direction: ['directionId', 'animation_direction'], animated_svg_generate: ['id', 'storyboard'], animated_svg_render: ['id', 'storyboard'] } as Record<string, string[]>)[kind];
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
    const id = ulid();
    const t = now();
    this.engine.tx(() => {
      this.engine.db
        .prepare('INSERT INTO jobs (id, project_id, artifact_id, kind, state, params_json, retry_of, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(id, opts.projectId, opts.artifactId ?? null, kind, 'queued', JSON.stringify(opts.params ?? {}), opts.retryOf ?? null, t, t);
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

  /** Pause a job that has not started. A running job cannot be paused (its provider call or render cannot be frozen): cancel it instead, finished stages are kept and Retry resumes from them. */
  pause(id: string): Job {
    const j = this.get(id);
    if (j.state === 'running') throw new EngineError('BAD_TRANSITION', 'A running job cannot be paused. Cancel it to stop; stages it already finished are kept and Retry continues from them.');
    if (j.state !== 'queued') throw new EngineError('BAD_TRANSITION', `Job is already ${j.state}`);
    this.engine.db.prepare('UPDATE jobs SET paused = 1, updated_at = ? WHERE id = ?').run(now(), id);
    return this.get(id);
  }
  resume(id: string): Job {
    const j = this.get(id);
    if (j.state !== 'queued' || !j.paused) throw new EngineError('BAD_TRANSITION', 'Only a paused job can be resumed');
    this.engine.db.prepare('UPDATE jobs SET paused = 0, updated_at = ? WHERE id = ?').run(now(), id);
    queueMicrotask(() => void this.pump());
    return this.get(id);
  }
  /** Move a waiting job ahead of the other waiting jobs. It does not interrupt the job that is running now. */
  prioritize(id: string): Job {
    const j = this.get(id);
    if (j.state !== 'queued') throw new EngineError('BAD_TRANSITION', j.state === 'running' ? 'This job is already running.' : `Job is already ${j.state}`);
    const top = (this.engine.db.prepare("SELECT COALESCE(MAX(priority), 0) AS p FROM jobs WHERE state = 'queued'").get() as { p: number }).p;
    this.engine.db.prepare('UPDATE jobs SET priority = ?, paused = 0, updated_at = ? WHERE id = ?').run((j.priority > 0 && j.priority >= top ? j.priority : top + 1), now(), id);
    queueMicrotask(() => void this.pump());
    return this.get(id);
  }

  cancel(id: string): Job {
    const j = this.get(id);
    if (j.state === 'queued') {
      this.patch(id, { state: 'cancelled', finished_at: now(), message: 'Cancelled before it started' });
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

  /** Resolves when nothing is queued or running (used by tests and graceful shutdown). */
  idle(): Promise<void> {
    const busy = this.running.size > 0 || this.nextEligible() !== undefined;
    return busy ? new Promise((res) => this.waiters.push(res)) : Promise.resolve();
  }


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

  /** The next waiting job that may start now: not paused, not held back by the heavy lane or a rate-limit cooldown. */
  private nextEligible(): { id: string; kind: string } | undefined {
    const rows = this.engine.db.prepare("SELECT id, kind, params_json FROM jobs WHERE state = 'queued' AND paused = 0 ORDER BY priority DESC, id").all() as { id: string; kind: string; params_json: string }[];
    for (const r of rows) {
      if (this.running.has(r.id)) continue;
      if (this.heavy(r.kind) && this.heavyRunning > 0) continue;
      if (Date.now() < this.coolingUntil && r.params_json.includes('"ai"')) continue;
      return r;
    }
    return undefined;
  }

  private pump() { this.schedule(); }

  private schedule() {
    for (;;) {
      if (this.running.size >= Math.max(1, Math.min(4, Math.floor(this.parallel())))) break;
      const next = this.nextEligible();
      if (!next) break;
      const heavy = this.heavy(next.kind);
      this.running.add(next.id);
      if (heavy) this.heavyRunning++;
      this.pumping = true;
      void this.execute(next.id).finally(() => {
        this.running.delete(next.id);
        if (heavy) this.heavyRunning--;
        this.pumping = this.running.size > 0;
        queueMicrotask(() => this.schedule());
      });
    }
    if (this.running.size === 0 && !this.nextEligible()) this.waiters.splice(0).forEach((w) => w());
  }

  /** A provider said it is rate limiting: hold waiting AI jobs for a short while (other work continues), then start them again. */
  private coolDown() {
    this.coolingUntil = Date.now() + this.cooldownMs;
    if (this.coolTimer) clearTimeout(this.coolTimer);
    this.coolTimer = setTimeout(() => { this.coolTimer = null; this.schedule(); }, this.cooldownMs + 5);
    this.coolTimer.unref?.();
  }
  /** Seconds left of the current rate-limit cooldown (0 when none). */
  cooldownSeconds(): number { return Math.max(0, Math.ceil((this.coolingUntil - Date.now()) / 1000)); }

  private async execute(id: string) {
    const job = this.get(id);
    const ac = new AbortController();
    this.controllers.set(id, ac);
    const log: Job['log'] = [];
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
    this.patch(id, { state: 'running', started_at: now(), attempts: job.attempts + 1, progress: 0 });
    const ctx: JobCtx = {
      job,
      params: job.params,
      signal: ac.signal,
      heartbeat,
      checkpoint: (stage, input, operation, options) => this.checkpoints.run(id, stage, input, ac.signal, heartbeat, operation, options),
      progress: (pct, message) => { heartbeat(); this.patch(id, { progress: Number.isFinite(pct) ? Math.max(0, Math.min(1, pct)) : 0, ...(message !== undefined ? { message: this.sanitize(message) } : {}) }); },
      log: (msg, level = 'info') => {
        heartbeat();
        log.push({ t: now(), level, msg: this.sanitize(msg) });
        flush();
      },
    };
    try {
      await this.beforeStart?.(job);
      ac.signal.throwIfAborted();
      const result = await this.handlers[job.kind](ctx);
      ac.signal.throwIfAborted();
      this.patch(id, { state: 'succeeded', progress: 1, result_json: JSON.stringify(result ?? null), finished_at: now(), message: 'Done' });
    } catch (e) {
      const reason = ac.signal.aborted ? ac.signal.reason : e;
      const err = reason instanceof EngineError ? reason : new EngineError((reason as {code?:string})?.code ?? 'INTERNAL', (reason as Error)?.message ?? 'Job failed');
      if (err.code === 'CANCELLED') {
        log.push({ t: now(), level: 'warn', msg: 'Cancelled by user' });
        this.patch(id, { state: 'cancelled', finished_at: now(), message: 'Cancelled', log_json: JSON.stringify(log) });
      } else {
        log.push({ t: now(), level: 'error', msg: this.sanitize(`${err.code}: ${err.message}`) });
        if (err.code === 'RATE_LIMITED') this.coolDown();
        this.patch(id, { state: 'failed', finished_at: now(), message: 'Failed', log_json: JSON.stringify(log), error: JSON.stringify(this.sanitize({ code: err.code, message: err.message, recovery: RECOVERY[err.code], classification: classifyJobError(err), details: err.details })) });
      }
    } finally {
      clearTimeout(timer!);
      this.controllers.delete(id);
    }
  }
}
