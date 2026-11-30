import { EngineError } from '../engine.ts';
import { assetProgress } from '../job-progress.ts';
import { body } from './common.ts';
import type { FastifyInstance } from 'fastify';
import type { Studio } from '../services.ts';
import type { Engine } from '../engine.ts';

export interface OperationsContext { studio: Studio; engine: Engine; }

/** Operations: preflight, jobs, cache. */
export function registerOperationsRoutes(app: FastifyInstance, { studio, engine }: OperationsContext): void {
  // ---- operations: preflight, jobs, cache ----
  app.get('/preflight', async () => studio.preflight());
  app.get('/jobs', async (req) => {
    const q = req.query as { project_id?: string; state?: string };
    return studio.jobs.list(q.project_id, q.state);
  });
  app.post('/jobs', async (req, reply) => {
    const b = body(req);
    if (typeof b.project_id !== 'string' || typeof b.kind !== 'string') throw new EngineError('VALIDATION', 'project_id and kind are required');
    if (b.kind === 'creative_plan') throw new EngineError('VALIDATION', 'Use Generate Creative Plan in Creative Studio.');
    if (b.kind === 'animated_svg_generate' || b.kind === 'animated_svg_render') throw new EngineError('VALIDATION','Use the scene animation action.');
    return reply.status(202).send(studio.jobs.enqueue(b.kind, { projectId: b.project_id, artifactId: b.artifact_id, params: b.params, priority: b.priority }));
  });
  app.get('/render/queue/settings', async()=>studio.jobs.queue.policy());
  app.put('/render/queue/settings', async(req)=>studio.jobs.configureQueue(body(req)));
  app.post('/jobs/:id/priority',async(req)=>studio.jobs.prioritize((req.params as {id:string}).id,body(req).priority));
  app.get('/jobs/:id', async (req) => studio.jobs.get((req.params as { id: string }).id));
  app.post('/jobs/:id/cancel', async (req) => studio.jobs.cancel((req.params as { id: string }).id));
  // how many jobs may run at once (default 1 = strictly one at a time); heavy render jobs still take one lane at a time
  app.get('/jobs-settings', async () => ({ parallel: Number((studio.engine.db.prepare("SELECT value FROM app_settings WHERE key = 'jobs_parallel'").get() as { value: string } | undefined)?.value ?? 1), cooldown_seconds: studio.jobs.cooldownSeconds(), note: 'Renders and encodes always run one at a time. Waiting AI jobs pause for a minute after a provider rate limit; nothing is dropped or switched.' }));
  app.put('/jobs-settings', async (req) => {
    const n = body(req).parallel;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 4) throw new EngineError('VALIDATION', 'Run 1 to 4 jobs at once.');
    studio.engine.db.prepare("INSERT INTO app_settings (key, value) VALUES ('jobs_parallel', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(n));
    queueMicrotask(() => (studio.jobs as unknown as { schedule(): void }).schedule());
    return { parallel: n };
  });
  app.post('/jobs/:id/pause', async (req) => studio.jobs.pause((req.params as { id: string }).id));
  app.post('/jobs/:id/resume', async (req) => studio.jobs.resume((req.params as { id: string }).id));
  app.post('/jobs/:id/prioritize', async (req) => studio.jobs.prioritize((req.params as { id: string }).id));
  app.get('/jobs/:id/asset-progress', async (req) => {
    const j = studio.jobs.get((req.params as { id: string }).id);
    return { progress: assetProgress(j.kind, j.params as Record<string, unknown>, j.checkpoints ?? []) };
  });
  app.get('/jobs/:id/checkpoints', async (req) => studio.jobs.get((req.params as { id: string }).id).checkpoints);
  app.post('/jobs/:id/retry', async (req, reply) => {
    if (body(req).fromStage !== undefined && typeof body(req).fromStage !== 'string') throw new EngineError('VALIDATION', 'fromStage must be a saved stage name');
    return reply.status(202).send(studio.jobs.retry((req.params as { id: string }).id, {fromStage:body(req).fromStage}));
  });
  app.delete('/jobs/:id', async (req) => studio.jobs.delete((req.params as { id: string }).id));
  app.get('/cache', async () => ({ ...(await studio.cache.stats()), limit_bytes: studio.cache.limit(), busy: studio.cache.isBusy() }));
  app.put('/cache/limit', async (req) => {
    const mb = body(req).max_mb;
    if (mb === null) { studio.engine.db.prepare("DELETE FROM app_settings WHERE key = 'cache_max_bytes'").run(); studio.jobs.configureQueue({cacheMaxBytes:null}); return { limit_bytes: null }; }
    if (typeof mb !== 'number' || !Number.isFinite(mb) || mb < 50 || mb > 1_000_000) throw new EngineError('VALIDATION', 'Choose a limit from 50 MB to 1,000,000 MB, or null for none.');
    const bytes = Math.round(mb * 1024 * 1024);
    studio.engine.db.prepare("INSERT INTO app_settings (key, value) VALUES ('cache_max_bytes', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(bytes));
    studio.jobs.configureQueue({cacheMaxBytes:bytes});
    return { limit_bytes: bytes, ...(await studio.cache.enforceLimit()) };
  });
  app.post('/cache/prune', async (req) => {
    const b = body(req);
    return studio.cache.prune({ olderThanDays: b.older_than_days, maxBytes: b.max_bytes });
  });

}
