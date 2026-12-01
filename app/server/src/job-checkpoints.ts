import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { canonical, Engine, EngineError } from './engine.ts';

export type FailureClass = 'cancelled' | 'transient' | 'input' | 'resource' | 'interrupted' | 'permanent';
export function classifyJobError(error: unknown): FailureClass {
  const code = (error as { code?: string })?.code;
  if (code === 'CANCELLED' || (error as Error)?.name === 'AbortError') return 'cancelled';
  if (['INTERRUPTED', 'WATCHDOG'].includes(code ?? '')) return 'interrupted';
  if (['ENOSPC', 'ENOMEM', 'RESOURCE_LIMIT', 'PREFLIGHT'].includes(code ?? '')) return 'resource';
  if (['VALIDATION', 'PROTECTED', 'STALE', 'STALE_DEPENDENCY', 'STALE_CHECKPOINT', 'CHECKPOINT_INVALID', 'RENDER_INPUT', 'NOT_FOUND'].includes(code ?? '')) return 'input';
  // Generic PROVIDER_ERROR is intentionally excluded: it may represent invalid/billed output.
  if (['RATE_LIMITED', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'NETWORK_TIMEOUT'].includes(code ?? '')) return 'transient';
  return 'permanent';
}

export interface CheckpointOptions<T> {
  validate?: (value: unknown) => T;
  /** Only for operations the handler explicitly declares safe to repeat. Off by default. */
  retry?: { maxAttempts: number; delayMs?: number };
}
export interface StageCheckpoint {
  stage: string;
  ordinal: number;
  state: 'running' | 'complete' | 'failed';
  attempts: number;
  updated_at: string;
  error: { code: string; message: string; classification: FailureClass } | null;
}
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const stamp = () => new Date().toISOString();

/** Stage data lives in SQLite, separate from pruneable render caches. Approval is never inferred here. */
export class JobCheckpoints {
  engine: Engine;
  sanitize: (v: unknown) => any;
  private readonly table: 'job_checkpoints' | 'studio_checkpoints';
  private readonly owner: 'job_id' | 'batch_id';

  constructor(engine: Engine, sanitize: (v: unknown) => any, scope: 'job' | 'studio' = 'job') {
    this.engine = engine;
    this.sanitize = sanitize;
    this.table = scope === 'job' ? 'job_checkpoints' : 'studio_checkpoints';
    this.owner = scope === 'job' ? 'job_id' : 'batch_id';
  }

  list(jobId: string): StageCheckpoint[] {
    return (this.engine.db.prepare(`SELECT stage, ordinal, state, attempts, updated_at, error_json FROM ${this.table} WHERE ${this.owner} = ? ORDER BY ordinal`).all(jobId) as any[])
      .map(({ error_json, ...row }) => ({ ...row, error: error_json ? JSON.parse(error_json) : null }));
  }

  inherit(from: string, to: string, fromStage?: string) {
    if (fromStage !== undefined && (typeof fromStage !== 'string' || !this.list(from).some((s) => s.stage === fromStage))) throw new EngineError('VALIDATION', 'Choose an existing stage to repair');
    const stages = this.list(from);
    const cutoff = fromStage === undefined ? Infinity : stages.find((s) => s.stage === fromStage)!.ordinal;
    const scenePrefix = this.table === 'job_checkpoints' && fromStage?.startsWith('sketch:') ? fromStage.split(':').slice(0,2).join(':') + ':' : null;
    this.engine.db.prepare(`INSERT INTO ${this.table}(${this.owner},stage,ordinal,input_hash,state,output_json,output_hash,attempts,error_json,updated_at)
      SELECT ?,stage,ordinal,input_hash,state,output_json,output_hash,attempts,error_json,? FROM ${this.table}
      WHERE ${this.owner} = ? AND (ordinal < ? OR (? IS NOT NULL AND stage NOT LIKE ?))`).run(to, stamp(), from, Number.isFinite(cutoff) ? cutoff : Number.MAX_SAFE_INTEGER, scenePrefix, scenePrefix ? scenePrefix+'%' : null);
  }

  private decodeOutput(stage: string, row: { output_json: unknown; output_hash: unknown }): unknown {
    if (typeof row.output_json !== 'string' || hash(row.output_json) !== row.output_hash)
      throw new EngineError('CHECKPOINT_INVALID', `Saved output for ${stage} failed integrity verification. Explicitly repair that stage.`);
    try { return JSON.parse(row.output_json); } catch {
      throw new EngineError('CHECKPOINT_INVALID', `Saved output for ${stage} is invalid. Explicitly repair that stage.`);
    }
  }

  /** For local correction of an inherited reply, never for issuing or replaying a provider call. */
  readCompleted(jobId: string, stage: string): unknown {
    const row = this.engine.db.prepare(`SELECT output_json,output_hash FROM ${this.table} WHERE ${this.owner}=? AND stage=? AND state='complete'`)
      .get(jobId, stage) as { output_json: unknown; output_hash: unknown } | undefined;
    if (!row) throw new EngineError('CHECKPOINT_INVALID', `No completed response for ${stage} was saved.`);
    return this.decodeOutput(stage, row);
  }

  async run<T>(jobId: string, stage: string, input: unknown, signal: AbortSignal, heartbeat: () => void, operation: () => Promise<T>, opts: CheckpointOptions<T> = {}): Promise<T> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_:.-]{0,159}$/.test(stage)) throw new EngineError('VALIDATION', 'Invalid checkpoint stage name');
    signal.throwIfAborted();
    const fingerprint = hash(canonical(input));
    const db = this.engine.db;
    const previous = db.prepare(`SELECT * FROM ${this.table} WHERE ${this.owner} = ? AND stage = ?`).get(jobId, stage) as any;
    if (previous?.state === 'running') throw new EngineError('BUSY', `Stage ${stage} is already running`);
    if (previous && previous.input_hash !== fingerprint) throw new EngineError('STALE_CHECKPOINT', `Inputs changed for ${stage}. Start a new confirmed job or explicitly repair this stage.`);
    if (previous?.state === 'complete') {
      const value = this.decodeOutput(stage, previous);
      heartbeat();
      return opts.validate ? opts.validate(value) : value as T;
    }
    const limit = opts.retry?.maxAttempts ?? 1;
    const pause = opts.retry?.delayMs ?? 250;
    if (!Number.isInteger(limit) || limit < 1 || limit > 3 || !Number.isFinite(pause) || pause < 0 || pause > 5000) throw new EngineError('VALIDATION', 'Stage retry requires 1–3 attempts and a delay from 0–5000 ms');
    const ordinal = previous?.ordinal ?? Number((db.prepare(`SELECT COALESCE(MAX(ordinal), -1) + 1 AS n FROM ${this.table} WHERE ${this.owner} = ?`).get(jobId) as { n: number }).n);
    for (let attempt = 1; attempt <= limit; attempt++) {
      signal.throwIfAborted(); heartbeat();
      db.prepare(`INSERT INTO ${this.table}(${this.owner},stage,ordinal,input_hash,state,attempts,updated_at) VALUES (?,?,?,?,'running',1,?)
        ON CONFLICT(${this.owner},stage) DO UPDATE SET state='running', attempts=attempts+1,error_json=NULL,updated_at=excluded.updated_at`).run(jobId, stage, ordinal, fingerprint, stamp());
      try {
        const result = await operation();
        signal.throwIfAborted();
        const value = opts.validate ? opts.validate(result) : result;
        const output = JSON.stringify(value);
        if (typeof output !== 'string' || Buffer.byteLength(output) > 2 * 1024 * 1024) throw new EngineError('VALIDATION', 'Checkpoint output must be JSON and at most 2 MiB');
        db.prepare(`UPDATE ${this.table} SET state='complete',output_json=?,output_hash=?,error_json=NULL,updated_at=? WHERE ${this.owner}=? AND stage=?`)
          .run(output, hash(output), stamp(), jobId, stage);
        heartbeat(); return value;
      } catch (error) {
        const classification = signal.aborted ? classifyJobError(signal.reason) : classifyJobError(error);
        const diagnostic = this.sanitize({ code: (error as {code?: string})?.code ?? 'INTERNAL', message: (error as Error)?.message ?? 'Stage failed', classification });
        db.prepare(`UPDATE ${this.table} SET state='failed',error_json=?,updated_at=? WHERE ${this.owner}=? AND stage=?`).run(JSON.stringify(diagnostic), stamp(), jobId, stage);
        if (signal.aborted || classification !== 'transient' || attempt === limit) throw error;
        await delay(pause * attempt, undefined, { signal });
      }
    }
    throw new Error('Unreachable stage retry state');
  }
}
