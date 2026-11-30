import { body } from './routes/common.ts';
import { registerOperationsRoutes } from './routes/operations.ts';
import { registerCharactersRoutes } from './routes/characters.ts';
import { registerPublishingRoutes } from './routes/publishing.ts';
import { registerStyleRoutes } from './routes/style.ts';
import { registerLlmRoutes } from './routes/llm.ts';
import { nullLogger, type Logger } from './logger.ts';
import Fastify from 'fastify';
import { createReadStream } from 'node:fs';
import { isInside } from './platform.ts';
import { join, basename, extname } from 'node:path';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { ulid } from '../../shared/src/index.ts';
import { AUDIO_EXT, IMAGE_EXT, VIDEO_EXT } from './media.ts';
import { MIME } from './media.ts';
import type { AppConfig } from './config.ts';
import type { FastifyInstance } from 'fastify';
import { Engine, EngineError } from './engine.ts';
import { Studio } from './services.ts';
import { LLMProviderRegistry } from './providers/llm/registry.ts';
import { claudeProvider } from './providers/llm/claude.ts';
import { AI_STAGES } from './llm-settings.ts';
import { validateDirectionShape, effectiveProfile, sceneSummary, deriveRequirements, planFingerprint, planReviewed } from './studios/animation-direction.ts';
import { budgetStatus } from './ai-budget.ts';
import { diffJson } from './json-diff.ts';
import { renderFreshness, sceneStatus } from './scene-status.ts';
import { addFormat, addLanguage, createProject, removeFormat, removeLanguage } from './pipeline.ts';
import { estimate, isPreset, PRESETS } from './studios/estimator.ts';
import { newResearchContent } from './studios/research.ts';
import { listCategories, profileFor } from './studios/storyboard.ts';
import { I2V_PROVIDERS } from './providers/i2v.ts';

const STATUS: Record<string, number> = {
  NOT_FOUND: 404,
  VALIDATION: 422,
  NOT_READY: 422,
  AI_CANNOT_VERIFY: 403,
  USER_ONLY: 403,
  PROTECTED: 409,
  UNMET_DEPENDENCY: 409,
  BAD_TRANSITION: 409,
  CYCLE: 409,
  NO_VERSION: 409,
  MEDIA_INVALID: 422,
  LICENSE: 422,
  DUPLICATE_ASSET: 409,
  PROVIDER_ERROR: 502,
  TOOL_FAILED: 500,
  RENDER_INPUT: 422,
  RENDER_VERIFY: 500,
  DUPLICATE_PROJECT: 409,
  DUPLICATE: 409,
  PREFLIGHT: 503,
  RESOURCE_LIMIT: 503,
  STALE_CHECKPOINT: 409,
  EDIT_CONFLICT: 409,
  CHECKPOINT_INVALID: 409,
  CANCELLED: 409,
  BUSY: 409,
  BATCH_PARTIAL: 500,
  BUDGET_EXCEEDED: 429,
};


/**
 * HTTP API. Every request here is a user action by definition: AI-originated content is
 * created by internal provider code calling the service layer with actor 'ai', never via
 * these routes, so approval can never be performed by a provider.
 */
export function buildApi(engine: Engine, config: Partial<AppConfig> = {}, llm?: LLMProviderRegistry, allowedHost?: string, logger: Logger = nullLogger): FastifyInstance {
  // Backward compatibility: when no registry is supplied (e.g. tests), default to Claude
  // so research/script/storyboard keep working through your own sign-in.
  const registry = llm ?? (() => {
    const r = new LLMProviderRegistry();
    r.register(claudeProvider(config.llm?.claudeBin));
    r.setActive('claude');
    return r;
  })();
  const studio = new Studio(engine, config, registry);
  const assets = studio.assets;
  studio.jobs.logger = logger;
  // The UI calls /api/...; strip the prefix so every route works with or without it.
  const app = Fastify({ logger: false, rewriteUrl: (req) => (req.url?.startsWith('/api/') ? req.url.slice(4) : (req.url ?? '/')) });

  // Only accept loopback hosts and the explicitly configured proxy hostname. This blocks DNS-rebinding
  // and other websites making your browser call it (cross-origin Origin on state-changing requests).
  const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
  app.addHook('onRequest', async (req, reply) => {
    const requestHost = req.headers.host ?? '';
    if (!LOCAL.test(requestHost) && requestHost.toLowerCase() !== allowedHost?.toLowerCase()) return reply.status(403).send({ error: { code: 'FORBIDDEN_HOST', message: 'This host is not allowed' } });
    const origin = req.headers.origin;
    if (origin && req.method !== 'GET' && req.method !== 'HEAD') {
      let host = '';
      try {
        host = new URL(String(origin)).host;
      } catch {
        /* invalid origin */
      }
      if (host !== req.headers.host) return reply.status(403).send({ error: { code: 'FORBIDDEN_ORIGIN', message: 'Cross-origin requests are not allowed' } });
    }
  });
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: 512 * 1024 * 1024 }, (_req, body, done) => done(null, body));

  // Scrub only diagnostic/configuration responses. Authored text and revision JSON must round-trip exactly.
  app.addHook('preSerialization', async (req, reply, payload) => {
    const route = req.routeOptions.url ?? '';
    if (reply.statusCode >= 400 || route === '/preflight' || route === '/providers/:id/health' ||
        route.startsWith('/llm/') || route === '/research/status') return studio.diagnostic(payload);
    return payload;
  });

  // One line per request: method, route pattern, status, duration. Never the body, query string or headers.
  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions.url ?? 'unmatched';
    if (route === '/health') return;
    logger[reply.statusCode >= 500 ? 'error' : reply.statusCode >= 400 ? 'warn' : 'debug']('http', { method: req.method, route, status: reply.statusCode, ms: Math.round(reply.elapsedTime) });
  });

  app.setErrorHandler((err, req, reply) => {
    if (!(err instanceof EngineError)) logger.error('http.error', { method: req.method, route: req.routeOptions.url, error: err });
    if (err instanceof EngineError) {
      return reply.status(STATUS[err.code] ?? 400).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    return reply.status(status).send({ error: { code: status === 500 ? 'INTERNAL' : 'BAD_REQUEST', message: status === 500 && !process.env.WANDER_DEBUG ? 'Internal error' : (err as Error).message } });
  });

  app.get('/health', async () => ({ ok: true }));

  // ---- uploads (the browser cannot give the server a local path) ----
  const uploadsDir = () => join(studio.config.root, 'cache', 'uploads');
  const isUpload = (p: unknown) => typeof p === 'string' && isInside(uploadsDir(), p);
  /** Imports accept an uploaded temp file; it is always removed afterwards, success or failure. */
  const withUpload = async <T>(path: unknown, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } finally {
      if (isUpload(path)) await unlink(path as string).catch(() => {});
    }
  };
  app.post('/uploads', async (req, reply) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new EngineError('VALIDATION', 'Send the file bytes as application/octet-stream');
    const name = basename(decodeURIComponent(String(req.headers['x-filename'] ?? 'upload.bin'))).replace(/[^\w.-]+/g, '_').slice(-80) || 'upload.bin';
    const ext = extname(name).toLowerCase();
    if (![...IMAGE_EXT, ...VIDEO_EXT, ...AUDIO_EXT].includes(ext)) throw new EngineError('VALIDATION', `Unsupported file type "${ext || 'none'}"`);
    await mkdir(uploadsDir(), { recursive: true });
    const path = join(uploadsDir(), `${ulid()}_${name}`);
    await writeFile(path, req.body);
    return reply.status(201).send({ path, bytes: req.body.length, name });
  });

  // ---- projects ----
  app.get('/projects', async () => engine.listProjects());
  app.post('/projects', async (req, reply) => {
    const b = body(req);
    if (typeof b.name !== 'string' || !b.name.trim()) throw new EngineError('VALIDATION', 'name is required');
    const languages = Array.isArray(b.languages) && b.languages.length ? (b.languages as string[]) : ['en'];
    const formats = Array.isArray(b.formats) && b.formats.length ? (b.formats as string[]) : ['vertical_9x16'];
    studio.assertLocales(languages);
    const id = createProject(engine, { name: b.name.trim(), category: b.category, languages, formats });
    // Seed research with the fact-verification checklist (still not_started until the user saves).
    const [research] = engine.list(id, { kind: 'research' });
    return reply.status(201).send({ id, researchArtifactId: research.id, researchTemplate: newResearchContent(b.topic ?? b.name, b.category) });
  });
  // ---- notifications: derived from current state, nothing is stored or sent anywhere ----
  app.get('/notifications', async () => {
    const day = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const out: { id: string; kind: 'review' | 'revision' | 'job_failed' | 'research'; tone: 'warn' | 'bad' | 'good'; title: string; detail: string; at: string; project_id?: string; artifact_kind?: string }[] = [];
    const db = engine.db;
    const arts = db.prepare("SELECT a.id, a.project_id, a.kind, a.label, a.state, a.updated_at, p.name AS project FROM artifacts a JOIN projects p ON p.id = a.project_id WHERE a.state IN ('awaiting_review','needs_revision','rejected','failed') ORDER BY a.updated_at DESC LIMIT 40").all() as any[];
    for (const a of arts) {
      const review = a.state === 'awaiting_review';
      out.push({ id: `${review ? 'review' : 'revision'}:${a.id}:${a.state}`, kind: review ? 'review' : 'revision', tone: review ? 'warn' : 'bad', title: review ? `${a.label} is waiting for your approval` : `${a.label} needs attention`, detail: a.project, at: a.updated_at, project_id: a.project_id, artifact_kind: a.kind });
    }
    const jobs = db.prepare("SELECT j.id, j.kind, j.updated_at, p.name AS project, j.project_id FROM jobs j JOIN projects p ON p.id = j.project_id WHERE j.state = 'failed' AND j.updated_at > ? ORDER BY j.updated_at DESC LIMIT 10").all(day) as any[];
    for (const j of jobs) out.push({ id: `job:${j.id}`, kind: 'job_failed', tone: 'bad', title: `${String(j.kind).replace(/_/g, ' ')} failed`, detail: j.project, at: j.updated_at, project_id: j.project_id });
    const batches = db.prepare("SELECT id, state, message, requested_count, focus, category, COALESCE(finished_at, created_at) AS at FROM topic_batches WHERE project_id IS NULL AND state IN ('done','partial','failed') AND COALESCE(finished_at, created_at) > ? ORDER BY id DESC LIMIT 10").all(day) as any[];
    for (const b of batches) out.push({ id: `research:${b.id}`, kind: 'research', tone: b.state === 'failed' ? 'bad' : 'good', title: b.state === 'failed' ? 'Topic research failed' : b.state === 'partial' ? 'Topic research finished with fewer topics' : 'Topic research is ready to review', detail: b.focus || b.category || 'Research Studio', at: b.at });
    return out.sort((x, y) => (x.at < y.at ? 1 : -1)).slice(0, 30);
  });

  // ---- topic research ----
  app.get('/research/status', async () => studio.research.status());
  app.get('/projects/:id/research/topics', async (req) => studio.research.list((req.params as { id: string }).id));
  app.post('/projects/:id/research/prompt', async (req) => ({ prompt: studio.research.prompt((req.params as { id: string }).id, { count: body(req).count, focus: body(req).focus, notes: body(req).notes }) }));
  app.post('/projects/:id/research/batches', async (req, reply) => reply.status(202).send(studio.research.startBatch((req.params as { id: string }).id, { count: body(req).count, focus: body(req).focus, notes: body(req).notes })));
  app.post('/projects/:id/research/import', async (req, reply) => reply.status(201).send(await studio.research.importText((req.params as { id: string }).id, body(req).text, { focus: body(req).focus })));
  // Research Studio: research without a project
  app.get('/studio/research', async () => studio.research.list(null));
  app.post('/studio/research/prompt', async (req) => ({ prompt: studio.research.prompt(null, { count: body(req).count, focus: body(req).focus, notes: body(req).notes, category: body(req).category }) }));
  app.post('/studio/research/batches', async (req, reply) => reply.status(202).send(studio.research.startStudioBatch({ count: body(req).count, focus: body(req).focus, notes: body(req).notes, category: body(req).category })));
  app.post('/studio/research/batches/:id/resume', async (req, reply) =>
    reply.status(202).send(studio.research.resumeStudioBatch((req.params as { id: string }).id)));
  app.post('/studio/research/batches/:id/cancel', async (req) => studio.research.cancelStudioBatch((req.params as { id: string }).id));
  app.post('/studio/research/import', async (req, reply) => reply.status(201).send(await studio.research.importText(null, body(req).text, { focus: body(req).focus, category: body(req).category })));
  app.post('/topic-ideas/:id/approve', async (req) => studio.research.approveIdea((req.params as { id: string }).id));
  app.post('/topic-ideas/:id/dismiss', async (req) => studio.research.setStatus((req.params as { id: string }).id, 'dismissed'));
  app.post('/topic-ideas/:id/restore', async (req) => studio.research.setStatus((req.params as { id: string }).id, 'new'));
  app.post('/topic-ideas/:id/use', async (req) => studio.research.useIdea((req.params as { id: string }).id, { reopen: body(req).reopen === true }));
  app.post('/topic-ideas/:id/new-project', async (req, reply) => reply.status(201).send(studio.research.projectFromIdea((req.params as { id: string }).id, { languages: Array.isArray(body(req).languages) ? (body(req).languages as string[]) : undefined, formats: Array.isArray(body(req).formats) ? (body(req).formats as string[]) : undefined })));
  app.get('/projects/:id/deletion-preview', async (req) => studio.deletionPreview((req.params as { id: string }).id));
  app.post('/projects/:id/delete', async (req) => studio.deleteProject((req.params as { id: string }).id, body(req).confirm_name));
  app.patch('/projects/:id', async (req) => {
    const b = body(req);
    return engine.updateProject((req.params as { id: string }).id, { name: b.name, category: b.category });
  });
  app.get('/projects/:id', async (req) => {
    const { id } = req.params as { id: string };
    return { ...engine.getProject(id), artifacts: engine.list(id) };
  });

  // ---- artifacts ----
  app.get('/artifacts/:id', async (req) => {
    const { id } = req.params as { id: string };
    const a = engine.get(id);
    return { ...a, content: engine.getContent(id), upstream: engine.upstreamDirect(id).map((u) => ({ id: u.id, label: u.label, state: u.state })) };
  });
  app.put('/artifacts/:id/content', async (req) => {
    const { id } = req.params as { id: string };
    const b = body(req);
    return studio.save(id, b.content, { actor: 'user', reopen: b.reopen === true, baseVersionId: typeof b.base_version_id === 'string' ? b.base_version_id : undefined });
  });
  app.post('/artifacts/:id/direction-impact', async (req) => ({ scenes: studio.directionImpact((req.params as { id: string }).id, body(req).content) }));
  // Requirements derived from the plan, with fixed rules (no AI); the person decides what to keep.
  // Ask the selected AI provider to draft plans for some scenes. A background job: cancellable, bounded, validated, never approves.
  app.post('/artifacts/:id/direction/draft', async (req, reply) => {
    const b = body(req);
    return reply.status(202).send(studio.directionWriter.start((req.params as { id: string }).id, { sceneIds: b.scene_ids, overwrite: b.overwrite === true, reopen: b.reopen === true, fresh: b.fresh === true, ai: b.ai }));
  });
  app.post('/artifacts/:id/direction-requirements', async (req) => {
    const a = studio.engine.get((req.params as { id: string }).id);
    if (a.kind !== 'animation_direction') throw new EngineError('VALIDATION', 'Not an animation direction');
    const dir = validateDirectionShape(body(req).content);
    return { scenes: dir.scenes.map((s) => ({ scene_id: s.scene_id, profile: effectiveProfile(s, dir), summary: sceneSummary(s, dir), requirements: deriveRequirements(s, effectiveProfile(s, dir)) })) };
  });
  // Per-scene review of the plan (V3-ADIR-03). A user action; the mark counts only while the plan is unchanged.
  const savedDirection = (id: string) => {
    const a = studio.engine.get(id);
    if (a.kind !== 'animation_direction') throw new EngineError('VALIDATION', 'Not an animation direction');
    return { a, dir: a.current_version_id ? validateDirectionShape(studio.engine.getContent(id)) : null };
  };
  app.get('/artifacts/:id/direction/review', async (req) => {
    const { a, dir } = savedDirection((req.params as { id: string }).id);
    return { artifact_state: a.state, scenes: (dir?.scenes ?? []).map((s) => ({ scene_id: s.scene_id, reviewed: a.state === 'approved' || planReviewed(s), summary: sceneSummary(s, dir!) })) };
  });
  app.post('/artifacts/:id/direction/scenes/:sceneId/review', async (req) => {
    const { id, sceneId } = req.params as { id: string; sceneId: string };
    const { a, dir } = savedDirection(id);
    if (a.state === 'approved') throw new EngineError('PROTECTED', `${a.label} is approved, so every scene plan in it is approved already. Reopen it to change a plan.`);
    const scene = dir?.scenes.find((s) => s.scene_id === sceneId);
    if (!dir || !scene) throw new EngineError('NOT_FOUND', 'That scene has no saved plan. Save the direction first.');
    const approved = body(req).approved !== false;
    const next = { ...dir, scenes: dir.scenes.map((s) => (s.scene_id !== sceneId ? s : approved ? { ...s, plan_review: { fp: planFingerprint(s), at: new Date().toISOString() } } : (({ plan_review: _r, ...rest }) => rest)(s))) };
    const r = studio.save(id, next, { actor: 'user' });
    return { reviewed: approved, changed: (r as { changed?: boolean }).changed ?? true };
  });
  app.post('/artifacts/:id/submit', async (req) => studio.submit((req.params as { id: string }).id, 'user'));
  app.post('/artifacts/:id/approve', async (req) => {
    studio.approve((req.params as { id: string }).id, body(req).note);
    return { ok: true };
  });
  app.post('/artifacts/:id/reject', async (req) => {
    engine.reject((req.params as { id: string }).id, { actor: 'user', note: body(req).note });
    return { ok: true };
  });
  app.post('/artifacts/:id/request-revision', async (req) => {
    engine.requestRevision((req.params as { id: string }).id, body(req).note);
    return { ok: true };
  });
  app.get('/artifacts/:id/history', async (req) => {
    const { id } = req.params as { id: string };
    return { versions: engine.versions(id), events: engine.events(id), notes: engine.versionNotes(id) };
  });
  app.put('/versions/:id/label', async (req) => {
    const label = body(req).label;
    if (label !== null && (typeof label !== 'string' || label.length > 80)) throw new EngineError('VALIDATION', 'A label is up to 80 characters, or null to clear it.');
    engine.noteVersion((req.params as { id: string }).id, { label: label === null ? '' : label.trim() });
    return { ok: true };
  });
  // two versions side by side: the paths that differ, with before and after (long values are shortened)
  app.get('/artifacts/:id/versions/compare', async (req) => {
    const { id } = req.params as { id: string };
    const q = req.query as { a?: string; b?: string };
    const find = (v?: string) => { const r = engine.db.prepare('SELECT id, seq, content_json, created_at, created_by FROM versions WHERE id = ? AND artifact_id = ?').get(v ?? '', id) as { id: string; seq: number; content_json: string; created_at: string; created_by: string } | undefined; if (!r) throw new EngineError('NOT_FOUND', 'Choose two versions of this artifact.'); return r; };
    const A = find(q.a), B = find(q.b);
    return { a: { id: A.id, seq: A.seq, created_at: A.created_at, created_by: A.created_by }, b: { id: B.id, seq: B.seq, created_at: B.created_at, created_by: B.created_by }, ...diffJson(JSON.parse(A.content_json), JSON.parse(B.content_json)) };
  });
  app.get('/projects/:id/versions/retention', async (req) => {
    const keep = Number((req.query as { keep?: string }).keep ?? 20);
    if (!Number.isInteger(keep) || keep < 5 || keep > 1000) throw new EngineError('VALIDATION', 'Keep between 5 and 1000 versions per item.');
    return { keep, artifacts: engine.versionRetention((req.params as { id: string }).id, keep, false), protected: 'The current version, approved versions, versions with a review event, labelled versions and versions a scene was approved against are never removed.' };
  });
  app.post('/projects/:id/versions/prune', async (req) => {
    const keep = body(req).keep;
    if (typeof keep !== 'number' || !Number.isInteger(keep) || keep < 5 || keep > 1000 || body(req).confirm !== true) throw new EngineError('VALIDATION', 'Choose how many versions to keep (5 to 1000) and confirm.');
    return { keep, artifacts: engine.versionRetention((req.params as { id: string }).id, keep, true) };
  });
  app.post('/artifacts/:id/restore', async (req) => {
    const b = body(req);
    if (typeof b.versionId !== 'string') throw new EngineError('VALIDATION', 'versionId is required');
    return studio.restoreVersion((req.params as { id: string }).id, b.versionId);
  });

  // ---- scripting helpers ----
  app.get('/script-presets', async () => Object.entries(PRESETS).map(([id, p]) => ({ id, label: p.label, min: p.min, max: Number.isFinite(p.max) ? p.max : null })));
  app.post('/estimate', async (req) => {
    const b = body(req);
    if (typeof b.lang !== 'string') throw new EngineError('VALIDATION', 'lang is required');
    const sections = Array.isArray(b.sections) ? b.sections : typeof b.text === 'string' ? [{ text: b.text }] : null;
    if (!sections) throw new EngineError('VALIDATION', 'Provide sections[] or text');
    if (b.preset !== undefined && !isPreset(b.preset)) throw new EngineError('VALIDATION', 'Unknown preset');
    return estimate({ sections, lang: b.lang, preset: b.preset, targetSeconds: b.target_seconds, samples: studio.samples(b.lang), defaultWpm: studio.defaultWpm(b.lang) });
  });
  app.get('/calibration/:lang', async (req) => {
    const { lang } = req.params as { lang: string };
    return studio.wpm(lang);
  });
  app.post('/calibration/:lang', async (req, reply) => {
    const { lang } = req.params as { lang: string };
    const b = body(req);
    return reply.status(201).send(studio.addCalibration(lang, Number(b.words), Number(b.seconds)));
  });

  // ---- localization ----
  app.get('/locales', async () => studio.listLocales());
  app.post('/locales', async (req, reply) => {
    const b = body(req);
    return reply.status(201).send(studio.upsertLocale(String(b.code ?? ''), String(b.name ?? ''), String(b.bcp47 ?? ''), Number(b.default_wpm)));
  });
  app.post('/projects/:id/languages', async (req, reply) => {
    const { id } = req.params as { id: string };
    const lang = String(body(req).lang ?? '');
    studio.assertLocales([lang]);
    addLanguage(engine, id, lang);
    return reply.status(201).send(engine.getProject(id));
  });
  app.delete('/projects/:id/languages/:lang', async (req) => {
    const { id, lang } = req.params as { id: string; lang: string };
    return { removedArtifacts: removeLanguage(engine, id, lang) };
  });
  app.post('/projects/:id/formats', async (req, reply) => {
    const { id } = req.params as { id: string };
    addFormat(engine, id, String(body(req).format ?? ''));
    return reply.status(201).send(engine.getProject(id));
  });
  app.delete('/projects/:id/formats/:format', async (req) => {
    const { id, format } = req.params as { id: string; format: string };
    removeFormat(engine, id, format);
    return engine.getProject(id);
  });
  // ---- script writing: draft only; the person reviews and approves ----
  app.post('/artifacts/:id/script/generate', async (req) => studio.writer.generate((req.params as { id: string }).id, { seconds: body(req).seconds, scenes: body(req).scenes, notes: body(req).notes as string | undefined, reopen: body(req).reopen === true }));
  app.post('/artifacts/:id/script/prompt', async (req) => ({ prompt: studio.writer.prompt((req.params as { id: string }).id, { seconds: body(req).seconds, scenes: body(req).scenes, notes: body(req).notes as string | undefined }) }));
  app.post('/artifacts/:id/script/import', async (req) => studio.writer.importText((req.params as { id: string }).id, { text: body(req).text, seconds: body(req).seconds, scenes: body(req).scenes, reopen: body(req).reopen === true }));

  // Animated SVG is an opt-in companion to the existing static sketch pipeline.
  app.put('/projects/:id/animated-svg-settings', async (req) => studio.animation.settings((req.params as { id: string }).id, body(req)));
  app.get('/animated-motion-library',async()=>studio.animation.motionLibrary());
  app.get('/animated-motion-library/:id',async(req,reply)=>reply.header('Cache-Control','no-store').send(studio.animation.motionLibraryClip((req.params as {id:string}).id)));
  app.get('/animated-svg-library', async () => studio.animation.library());
  app.get('/artifacts/:id/animated-svg', async (req) => studio.animation.list((req.params as { id: string }).id));
  const sceneAnimation = (req: {params?:unknown}) => {
    const { id, index }=req.params as { id: string; index: string };
    if (!/^\d+$/.test(index)) throw new EngineError('VALIDATION','Unknown scene index.');
    return {id,i:Number(index)};
  };
  app.get('/artifacts/:id/animated-svg/:index/action-rig-map',async (req)=>{const {id,i}=sceneAnimation(req);return studio.animation.actionRigMap(id,i);});
  app.get('/artifacts/:id/animated-svg/:index/secondary-motion',async (req)=>{const {id,i}=sceneAnimation(req);return studio.animation.secondaryMotion(id,i);});
  app.get('/artifacts/:id/animated-svg/:index/plan-motion',async (req)=>{const {id,i}=sceneAnimation(req);return studio.animation.planMotion(id,i);});
  app.get('/artifacts/:id/animated-svg/:index/rig-coverage', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.rigCoverage(id,i);});
  app.get('/artifacts/:id/animated-svg/:index/camera-framing', async (req) => {
    const {id,i}=sceneAnimation(req);
    const q=req.query as {joint?:string;zoom?:string;margin?:string};
    return studio.animation.cameraFraming(id,i,{joint:q.joint||undefined,zoom:q.zoom===undefined?undefined:Number(q.zoom),margin:q.margin===undefined?undefined:Number(q.margin)});
  });
  app.get('/artifacts/:id/timing-reconciliation', async (req) => studio.animation.timingReconciliation((req.params as { id: string }).id));
  app.get('/artifacts/:id/animated-svg/:index/motion-timing', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.motionTiming(id,i);});
  app.get('/artifacts/:id/animated-svg/:index/motion-timeline', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.motionTimeline(id,i);});
  app.get('/artifacts/:id/animated-svg/:index/inspect-motion', async (req) => {
    const {id,i}=sceneAnimation(req);
    const q=req.query as {fps?:string;feet?:string;hip?:string};
    return studio.animation.inspectMotion(id,i,{fps:q.fps===undefined?undefined:Number(q.fps),feet:q.feet?q.feet.split(',').filter(Boolean):undefined,hip:q.hip||undefined});
  });
  app.get('/artifacts/:id/animated-svg/:index/prompt/:stage', async (req,reply) => {
    const {id,i}=sceneAnimation(req);
    const {stage}=req.params as {stage:string};
    if(stage!=='artwork'&&stage!=='motion')throw new EngineError('VALIDATION','Choose the artwork or motion prompt.');
    reply.header('Cache-Control','no-store');
    return studio.animation.capturedPrompt(id,i,(req.query as {revision?:string}).revision,stage==='artwork'?'baseArtwork':'motion');
  });
  app.post('/artifacts/:id/animated-svg/:index/dialogue-cues', {bodyLimit:12*1024*1024}, async (req,reply) => {
    const {id,i}=sceneAnimation(req), {recognizer}=req.query as {recognizer?:string};
    reply.header('Cache-Control','no-store');
    return studio.animation.dialogueTiming(id,i,req.body,recognizer);
  });
  app.get('/artifacts/:id/animated-svg/:index/history', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.history(id,i);});
  app.post('/artifacts/:id/animated-svg/:index/restore', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.restoreRevision(id,i,body(req));});
  app.post('/artifacts/:id/animated-svg/:index/from-still', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.copyApprovedStill(id,i,body(req).revision);});
  app.post('/artifacts/:id/animated-svg/:index/artwork/edit', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.editArtwork(id,i,body(req));});
  app.post('/artifacts/:id/animated-svg/:index/approve-artwork', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.approveArtwork(id,i,body(req).revision);});
  app.post('/artifacts/:id/animated-svg/:index/motion/edit', async (req) => {
    const {id,i}=sceneAnimation(req);
    return studio.animation.editMotion(id,i,body(req));
  });
  // Motion preset library: saved local edits to reuse on other scenes. The edit is validated again by the motion editor when applied.
  const PRESET_OPS = ['procedural', 'physics', 'interactions', 'characters'];
  app.get('/motion-presets', async () => studio.engine.db.prepare('SELECT id, name, kind, edit_json, created_at FROM motion_presets ORDER BY created_at DESC').all().map((r) => ({ id: r.id, name: r.name, kind: r.kind, edit: JSON.parse(String(r.edit_json)), created_at: r.created_at })));
  app.post('/motion-presets', async (req, reply) => {
    const b = body(req);
    const name = typeof b.name === 'string' ? b.name.trim() : '';
    if (name.length < 1 || name.length > 60) throw new EngineError('VALIDATION', 'Name the preset in 1 to 60 characters.');
    const edit = b.edit && typeof b.edit === 'object' && !Array.isArray(b.edit) ? (b.edit as Record<string, unknown>) : null;
    if (!edit || !PRESET_OPS.includes(String(edit.operation))) throw new EngineError('VALIDATION', `A preset is one of these edits: ${PRESET_OPS.join(', ')}.`);
    const { revision: _r, ...clean } = edit; // a preset never carries the revision it was made on
    const json = JSON.stringify(clean);
    if (json.length > 20_000) throw new EngineError('VALIDATION', 'That preset is too large.');
    if ((studio.engine.db.prepare('SELECT COUNT(*) AS n FROM motion_presets').get() as { n: number }).n >= 200) throw new EngineError('VALIDATION', 'The preset library holds at most 200 presets. Delete some first.');
    const id = ulid();
    studio.engine.db.prepare('INSERT INTO motion_presets (id, name, kind, edit_json, created_at) VALUES (?,?,?,?,?)').run(id, name, String(clean.operation), json, new Date().toISOString());
    return reply.status(201).send({ id, name, kind: clean.operation, edit: clean });
  });
  app.delete('/motion-presets/:id', async (req) => {
    const r = studio.engine.db.prepare('DELETE FROM motion_presets WHERE id = ?').run((req.params as { id: string }).id);
    if (!r.changes) throw new EngineError('NOT_FOUND', 'Preset not found.');
    return { ok: true };
  });
  app.post('/artifacts/:id/animated-svg/:index/motion/ai-correct', async (req, reply) => {
    const {id,i}=sceneAnimation(req);
    return reply.status(202).send(studio.animation.startAiCorrection(id,i,body(req)));
  });
  app.post('/artifacts/:id/animated-svg/:index/motion-clip/export', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.exportClip(id,i,body(req));});
  app.post('/artifacts/:id/animated-svg/:index/motion-clip/save', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.saveMotionClip(id,i,body(req));});
  app.post('/artifacts/:id/animated-svg/:index/motion-clip/bind', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.bindClip(id,i,body(req));});
  app.post('/artifacts/:id/animated-svg/:index/import', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.import(id,i,body(req));});
  app.post('/artifacts/:id/animated-svg/:index/library/place-character', async (req) => {
    const {id,i}=sceneAnimation(req);return studio.animation.placeLibraryCharacter(id,i,body(req));
  });
  app.post('/artifacts/:id/animated-svg/:index/library', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.promote(id,i,body(req));});
  app.post('/artifacts/:id/animated-svg/:index/reuse', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.reuse(id,i,body(req));});
  app.post('/artifacts/:id/animated-svg/:index/approve', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.approve(id,i,body(req).revision);});
  app.post('/artifacts/:id/animated-svg/:index/generate', async (req,reply) => {const {id,i}=sceneAnimation(req);return reply.status(202).send(studio.animation.start(id,i,body(req),'animated_svg_generate'));});
  app.post('/artifacts/:id/animated-svg/:index/render', async (req,reply) => {const {id,i}=sceneAnimation(req);return reply.status(202).send(studio.animation.start(id,i,body(req),'animated_svg_render'));});
  app.post('/artifacts/:id/animated-svg/:index/attach', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.attach(id,i,body(req));});
  app.get('/artifacts/:id/animated-svg/:index/preview', async (req,reply) => {
    const {id,i}=sceneAnimation(req);const {time,revision,artwork}=req.query as {time?:string;revision?:string;artwork?:string};
    return reply.header('Cache-Control','no-store').type('image/png').send(await studio.animation.preview(id,i,Number(time??0),revision,artwork==='1'));
  });
  app.get('/artifacts/:id/animated-svg/:index/package/:file',async(req,reply)=>{
    const {id,i}=sceneAnimation(req),{file} = req.params as {file:string};
    const revision=(req.query as {revision?:string}).revision;
    if(file==='preview.png')return reply.header('Content-Disposition','attachment; filename="preview.png"').type('image/png').send(await studio.animation.preview(id,i,0,revision,false,true));
    if(file==='scene.mp4'){const {path,bytes}=await studio.animation.video(id,i,revision,true);return reply.header('Content-Disposition','attachment; filename="scene.mp4"').header('Content-Length',bytes).type('video/mp4').send(createReadStream(path));}
    const {mime,bytes}=studio.animation.part(id,i,file,revision);
    return reply.header('Content-Disposition',`attachment; filename="${file}"`).header('X-Content-Type-Options','nosniff').type(mime).send(bytes);
  });
  app.get('/artifacts/:id/animated-svg/:index/video', async (req,reply) => {
    const {id,i}=sceneAnimation(req),{path,bytes}=await studio.animation.video(id,i,(req.query as {revision?:string}).revision);
    const range=req.headers.range;
    reply.header('Accept-Ranges','bytes').header('Cache-Control','no-store').type('video/mp4');
    if (!range) return reply.header('Content-Length',bytes).send(createReadStream(path));
    const match=/^bytes=(\d*)-(\d*)$/.exec(range);
    const start=match ? match[1]?Number(match[1]):Math.max(0,bytes-Number(match[2])) : -1;
    const end=match&&match[1]&&match[2]?Math.min(bytes-1,Number(match[2])):bytes-1;
    if(!match || (!match[1]&&!match[2]) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start<0 || end<start || start>=bytes)
      return reply.status(416).header('Content-Range',`bytes */${bytes}`).send();
    return reply.status(206).header('Content-Length',end-start+1).header('Content-Range',`bytes ${start}-${end}/${bytes}`).send(createReadStream(path,{start,end}));
  });

  // ---- storyboard sketch pictures: drawn as a background job, approved by the person in Visuals ----
  app.get('/artifacts/:id/sketches', async (req) => studio.sketches.list((req.params as { id: string }).id));
  app.post('/artifacts/:id/sketches', async (req, reply) => reply.status(202).send(studio.sketches.start((req.params as { id: string }).id, { indexes: body(req).indexes, reopen: body(req).reopen === true, captionSpace: typeof body(req).captionSpace === 'boolean' ? (body(req).captionSpace as boolean) : undefined })));
  app.get('/artifacts/:id/sketches/:index/prompt', async (req) => {
    const p = req.params as { id: string; index: string };
    const index = Number(p.index);
    if (!Number.isInteger(index) || index < 0) throw new EngineError('VALIDATION', 'Unknown scene');
    return { prompt: studio.sketches.promptFor(p.id, index) };
  });
  app.post('/artifacts/:id/sketches/:index/custom-svg', async (req) => {
    const p = req.params as { id: string; index: string };
    const index = Number(p.index);
    if (!Number.isInteger(index) || index < 0) throw new EngineError('VALIDATION', 'Unknown scene');
    return studio.sketches.importSvg(p.id, index, body(req).svg, { reopen: body(req).reopen === true });
  });
  app.post('/artifacts/:id/seed-from-base', async (req, reply) => reply.status(201).send(studio.seedFromBase((req.params as { id: string }).id)));
  app.get('/artifacts/:id/adaptation-prompt', async (req) => {
    const q = req.query as { notes?: string };
    return { prompt: studio.adaptationPrompt((req.params as { id: string }).id, q.notes) };
  });
  app.get('/artifacts/:id/compare', async (req) => studio.compare((req.params as { id: string }).id));
  app.get('/artifacts/:id/language-mix', async (req) => studio.languageMix((req.params as { id: string }).id));
  app.get('/artifacts/:id/tts-preview', async (req) => studio.ttsPreview((req.params as { id: string }).id));
  app.get('/projects/:id/lexicon/:lang', async (req) => {
    const { id, lang } = req.params as { id: string; lang: string };
    return studio.listLexicon(id, lang);
  });
  app.put('/projects/:id/lexicon/:lang', async (req) => {
    const { id, lang } = req.params as { id: string; lang: string };
    const b = body(req);
    return studio.setLexicon(id, lang, String(b.term ?? ''), String(b.respelling ?? ''));
  });
  app.delete('/lexicon/:entryId', async (req) => studio.deleteLexicon((req.params as { entryId: string }).entryId));

  // ---- storyboard ----
  app.get('/categories', async () => {
    // the six built-in topics, then any custom category already used by a project, so a custom one is not lost after it is typed once
    const base = listCategories();
    const known = new Set(base.map((c) => c.name.toLowerCase()));
    const rows = studio.engine.db.prepare("SELECT DISTINCT category FROM projects WHERE category IS NOT NULL AND TRIM(category) != '' ORDER BY category").all() as { category: string }[];
    const custom = rows.filter((r) => !known.has(r.category.toLowerCase())).map((r) => ({ name: r.category, profile: profileFor(r.category), custom: true }));
    return [...base, ...custom];
  });
  app.get('/categories/:name/recommendations', async (req) => studio.recommendations((req.params as { name: string }).name));
  app.post('/artifacts/:id/seed-storyboard', async (req, reply) => {
    const s = body(req).scene_seconds;
    return reply.status(201).send(studio.seedStoryboard((req.params as { id: string }).id, typeof s === 'number' ? s : undefined));
  });
  app.get('/artifacts/:id/storyboard-prompt', async (req) => ({ prompt: studio.storyboardPrompt((req.params as { id: string }).id, (req.query as { notes?: string }).notes) }));
  app.get('/artifacts/:id/timeline/:lang', async (req) => {
    const { id, lang } = req.params as { id: string; lang: string };
    return studio.timeline(id, lang);
  });
  app.put('/scenes/:sceneId/timing/:lang', async (req) => {
    const { sceneId, lang } = req.params as { sceneId: string; lang: string };
    return studio.setSceneTiming(sceneId, lang, Number(body(req).audio_seconds));
  });

  // ---- providers ----
  app.get('/providers', async () => assets.providers.list().map((p) => ({ id: p.id, kind: p.kind, name: p.name, terms: p.terms })));
  app.post('/providers/:id/health', async (req) => assets.providers.get((req.params as { id: string }).id).healthCheck());
  app.get('/providers/:id/search', async (req) => {
    const q = req.query as { q?: string; page?: string; restricted?: string };
    return assets.providers.stock((req.params as { id: string }).id).search({ query: q.q ?? '', page: Number(q.page ?? 1), includeRestricted: q.restricted === 'true' });
  });

  registerLlmRoutes(app, { studio, registry, llm, config });

  // ---- assets ----
  app.post('/projects/:id/assets/import', async (req, reply) => {
    const b = body(req);
    if (typeof b.path !== 'string') throw new EngineError('VALIDATION', 'path is required');
    const a = await withUpload(b.path, () => assets.importLocal((req.params as { id: string }).id, b.path, { type: b.type, name: b.name, license: b.license, prompt: b.prompt, provider: typeof b.provider === 'string' ? b.provider : undefined, params: b.params, tags: b.tags }));
    return reply.status(201).send(a);
  });
  app.post('/projects/:id/assets/import-remote', async (req, reply) => {
    const b = body(req);
    return reply.status(201).send(await assets.importRemote((req.params as { id: string }).id, String(b.provider ?? ''), String(b.result_id ?? ''), b.type));
  });
  app.post('/projects/:id/assets/reuse', async (req, reply) => reply.status(201).send(await assets.reuse(String(body(req).asset_id ?? ''), (req.params as { id: string }).id)));
  app.get('/projects/:id/assets', async (req) => {
    const q = req.query as { type?: string; status?: string };
    return assets.list({ projectId: (req.params as { id: string }).id, type: q.type, status: q.status });
  });
  // every asset across all projects and the shared library, for the Asset Library page
  app.get('/assets', async (req) => {
    const q = req.query as { type?: string; status?: string };
    const names = new Map(engine.listProjects().map((p) => [p.id, p.name]));
    return assets.list({ type: q.type, status: q.status }).map((a) => ({ ...a, project_name: a.project_id ? (names.get(a.project_id) ?? null) : null }));
  });
  app.get('/library', async (req) => assets.list({ shared: true, type: (req.query as { type?: string }).type }));
  app.get('/assets/:id', async (req) => {
    const a = assets.get((req.params as { id: string }).id);
    return { ...a, used_by: assets.usage(a).map((u) => ({ id: u.id, label: u.label, state: u.state })) };
  });
  app.patch('/assets/:id', async (req) => {
    const b = body(req);
    return assets.update((req.params as { id: string }).id, { name: b.name, type: b.type, focal: b.focal, license: b.license, tags: b.tags, prompt: b.prompt }, { reopen: b.reopen === true });
  });
  app.post('/assets/:id/approve', async (req) => assets.approve((req.params as { id: string }).id));
  app.post('/assets/:id/reject', async (req) => assets.reject((req.params as { id: string }).id));
  app.post('/assets/:id/promote', async (req, reply) => reply.status(201).send(await assets.promote((req.params as { id: string }).id)));
  app.delete('/assets/:id', async (req) => {
    await assets.remove((req.params as { id: string }).id);
    return { ok: true };
  });
  app.get('/assets/:id/file', async (req, reply) => {
    const a = assets.get((req.params as { id: string }).id);
    return reply.type(MIME[a.rel_path.slice(a.rel_path.lastIndexOf('.')).toLowerCase()] ?? 'application/octet-stream').send(createReadStream(assets.absPath(a)));
  });
  app.put('/scenes/:sceneId/assets', async (req) => {
    const b = body(req);
    return studio.setSceneAssets((req.params as { sceneId: string }).sceneId, b.assets, String(b.primary_asset_id ?? ''), { reopen: b.reopen === true, baseVersionId: typeof b.base_version_id === 'string' ? b.base_version_id : undefined });
  });
  app.get('/scenes/:sceneId/image-prompt', async (req) => studio.sceneImagePrompt((req.params as { sceneId: string }).sceneId, (req.query as { provider?: string }).provider));

  // ---- audio: voices, narration, mix ----
  app.get('/tts/providers', async () =>
    Promise.all(studio.audio.tts.list().map(async (p) => ({ id: p.id, name: p.name, languages: p.languages, terms: p.terms, status: await p.available() }))),
  );
  app.get('/tts/providers/:id/voices', async (req) => studio.audio.tts.get((req.params as { id: string }).id).voices());
  app.post('/artifacts/:id/narration/synthesize', async (req) => {
    const b = body(req);
    return studio.synthesizeNarration((req.params as { id: string }).id, { voice: b.voice, sectionIds: b.section_ids, reopen: b.reopen === true });
  });
  app.post('/artifacts/:id/narration/import', async (req) => {
    const b = body(req);
    if (typeof b.path !== 'string') throw new EngineError('VALIDATION', 'path is required');
    return withUpload(b.path, () => studio.importNarration((req.params as { id: string }).id, { path: b.path, sectionIds: b.section_ids, name: b.name, license: b.license, reopen: b.reopen === true }));
  });
  app.put('/artifacts/:id/mix', async (req) => studio.setMix((req.params as { id: string }).id, body(req).mix, { reopen: body(req).reopen === true, baseVersionId: typeof body(req).base_version_id === 'string' ? body(req).base_version_id : undefined }));
  app.post('/projects/:id/audio/import', async (req, reply) => {
    const b = body(req);
    if (typeof b.path !== 'string') throw new EngineError('VALIDATION', 'path is required');
    return reply.status(201).send(await withUpload(b.path, () => studio.audio.importClip((req.params as { id: string }).id, b.path, { kind: b.kind, lang: b.lang, name: b.name, license: b.license, provider: typeof b.provider === 'string' ? b.provider : undefined })));
  });
  app.get('/projects/:id/audio', async (req) => {
    const q = req.query as { kind?: string; lang?: string };
    return studio.audio.list((req.params as { id: string }).id, q);
  });
  app.get('/audio/:id/peaks', async (req) => studio.audio.peaks((req.params as { id: string }).id, Number((req.query as { buckets?: string }).buckets ?? 200)));
  app.get('/audio/:id/file', async (req, reply) => {
    const c = studio.audio.get((req.params as { id: string }).id);
    const ext = c.rel_path.slice(c.rel_path.lastIndexOf('.')).toLowerCase();
    return reply.type({ '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.flac': 'audio/flac', '.ogg': 'audio/ogg' }[ext] ?? 'application/octet-stream').send(createReadStream(studio.audio.absPath(c)));
  });
  app.delete('/audio/:id', async (req) => {
    await studio.audio.remove((req.params as { id: string }).id);
    return { ok: true };
  });

  // ---- captions ----
  app.get('/alignment/whisper', async () => studio.whisperStatus());
  app.post('/artifacts/:id/captions/align', async (req) => {
    const b = body(req);
    return studio.alignCaptions((req.params as { id: string }).id, { method: b.method, reopen: b.reopen === true });
  });
  app.post('/artifacts/:id/captions/export', async (req) => studio.exportSubtitles((req.params as { id: string }).id));
  app.get('/fonts', async () => studio.render.listFonts());

  // ---- composition and rendering ----
  app.get('/artifacts/:id/timeline-status', async (req) => {
    const id = (req.params as { id: string }).id;
    const content = studio.engine.getContent(id) as { version?: number; duration?: number; scenes?: unknown[]; captions?: { enabled?: boolean }; format?: unknown } | null;
    const has = !!content && content.version === 1;
    return { has_timeline: has, stale: has ? studio.render.isStale(id) : true, duration: has ? content!.duration : null, scenes: has ? content!.scenes?.length : 0, captions: has ? !!content!.captions?.enabled : false };
  });
  app.get('/projects/:id/render-freshness', async (req) => ({ renders: renderFreshness(studio.engine, (req.params as { id: string }).id) }));
  app.get('/projects/:id/scene-status', async (req) => ({ scenes: sceneStatus(studio.engine, (req.params as { id: string }).id, studio.animation) }));
  // what the AI has been asked to do and what it cost in tokens, where the provider says; unreported figures are not zero
  app.get('/ai/budget', async (req) => {
    const project = String((req.query as { project_id?: string }).project_id ?? '');
    if (!project) throw new EngineError('VALIDATION', 'project_id is required');
    studio.engine.getProject(project);
    return { stages: AI_STAGES.map((st) => ({ ...budgetStatus(studio.engine, st, project, config.aiBudgets?.[st]), reasoning: config.aiReasoning?.[st] ?? null })) };
  });
  // What every stage will use right now, where each setting comes from, and what each profile would recommend (AI-DEF-03/04/05).
  registerCharactersRoutes(app, { studio, engine });

  registerStyleRoutes(app, { studio, llm, config, engine, assets });

  registerPublishingRoutes(app, { studio, config, engine });

  registerOperationsRoutes(app, { studio, engine });

  // ---- templates and motion clips ----
  app.get('/templates', async (req) => studio.templates.list((req.query as { kind?: string }).kind));
  app.post('/templates', async (req, reply) => {
    const b = body(req);
    return reply.status(201).send(studio.templates.create(String(b.kind ?? ''), String(b.name ?? ''), b.content));
  });
  app.delete('/templates/:id', async (req) => {
    studio.templates.remove((req.params as { id: string }).id);
    return { ok: true };
  });
  app.post('/artifacts/:id/apply-caption-style', async (req) => studio.applyCaptionStyle((req.params as { id: string }).id, String(body(req).template_id ?? ''), { reopen: body(req).reopen === true }));
  app.post('/artifacts/:id/apply-script-outline', async (req) => {
    const b = body(req);
    return studio.applyScriptOutline((req.params as { id: string }).id, String(b.template_id ?? ''), { title: String(b.title ?? 'Untitled'), lang: String(b.lang ?? 'en'), preset: String(b.preset ?? 'short_lt30') });
  });
  app.get('/providers/image-to-video', async () =>
    Promise.all(I2V_PROVIDERS.map(async (p) => ({ id: p.id, name: p.name, requirements: p.requirements, terms: p.terms, status: await p.available() }))),
  );
  app.post('/projects/:id/assets/motion-clip', async (req, reply) => {
    const b = body(req);
    return reply.status(201).send(await studio.assets.makeMotionClip((req.params as { id: string }).id, String(b.asset_id ?? ''), { motionPrompt: String(b.motion_prompt ?? ''), seconds: Number(b.seconds), width: b.width, height: b.height, fps: b.fps, name: b.name, provider: b.provider }));
  });

  return app;
}
