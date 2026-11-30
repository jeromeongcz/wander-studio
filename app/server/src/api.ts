import { nullLogger, type Logger } from './logger.ts';
import { publicProviderConfig } from './redact.ts';
import Fastify from 'fastify';
import { createReadStream, existsSync } from 'node:fs';
import { isInside } from './platform.ts';
import { execFileSync } from 'node:child_process';
import { ffmpegBinary } from './media.ts';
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
import { ollamaProvider } from './providers/llm/ollama.ts';
import { startOllama, stopOllama, ollamaProcessRunning, ollamaProcPid, isOllamaInstalled, installOllama, resolveOllamaBin } from './providers/llm/ollama-process.ts';
import { openAICompatibleProvider } from './providers/llm/openai-compatible.ts';
import { openRouterProvider } from './providers/llm/openrouter.ts';
import { isProviderEndpoint, writeLLMSettings, checkBudgets, checkReasoning, AI_PROFILES, AI_STAGES } from './llm-settings.ts';
import { PROFILE_INFO, profileRecommendation } from './ai-profiles.ts';
import type { LLMSettings } from './providers/llm/types.ts';
import { inspectTimeline } from './render/inspect.ts';
import { validateDirectionShape, effectiveProfile, sceneSummary, deriveRequirements, planFingerprint, planReviewed } from './studios/animation-direction.ts';
import { assetProgress } from './job-progress.ts';
import { summarizeUsage } from './ai-usage.ts';
import { budgetStatus } from './ai-budget.ts';
import { diffJson } from './json-diff.ts';
import { validateStyleSpec, checkAgainstSpec, svgColours, pixelColours } from './style-spec.ts';
import type { StyleSpec } from './style-spec.ts';
import { benchmarkReport, compareSettings } from './ai-benchmark.ts';
import { artifactImpact, backfillSceneBasis, renderFreshness, sceneStatus } from './scene-status.ts';
import type { Timeline } from './render/timeline.ts';
import { addFormat, addLanguage, createProject, migrateProjectsToDirection, removeFormat, removeLanguage } from './pipeline.ts';
import { estimate, isPreset, PRESETS } from './studios/estimator.ts';
import { newResearchContent } from './studios/research.ts';
import { listCategories, profileFor } from './studios/storyboard.ts';
import { cinematicOptions } from './render/options.ts';
import { cinematicChoices } from './studios/direction.ts';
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

const body = (req: { body: unknown }): Record<string, any> => (req.body && typeof req.body === 'object' ? (req.body as Record<string, any>) : {});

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

  // ---- LLM providers (Global AI Switcher) ----
  app.get('/llm/providers', async () => {
    if (!llm) throw new EngineError('NOT_READY', 'LLM provider registry is not configured');
    return llm.list().map((p) => {
      const h = llm.healthStatus(p.id);
      return {
        id: p.id,
        kind: p.kind,
        name: p.name,
        terms: p.terms,
        active: p.id === llm.activeIdOrNull(),
        fallback: p.id === llm.fallbackIdOrNull(),
        canListModels: typeof p.listModels === 'function',
        health: h ? { ok: h.ok, detail: h.detail, latencyMs: h.latencyMs, lastError: h.lastError } : undefined,
      };
    });
  });
  app.post('/llm/providers/:id/health', async (req) => {
    if (!llm) throw new EngineError('NOT_READY', 'LLM provider registry is not configured');
    const h = await llm.get((req.params as { id: string }).id).healthCheck();
    llm.setHealth((req.params as { id: string }).id, h);
    return h;
  });
  app.get('/llm/providers/:id/models', async (req) => {
    if (!llm) throw new EngineError('NOT_READY', 'LLM provider registry is not configured');
    const p = llm.get((req.params as { id: string }).id);
    if (!('listModels' in p)) throw new EngineError('NOT_READY', `Provider "${p.id}" does not list models`);
    return p.listModels!();
  });
  app.get('/llm/providers/:id/image-models', async (req) => {
    if (!llm) throw new EngineError('NOT_READY', 'LLM provider registry is not configured');
    const p = llm.get((req.params as { id: string }).id);
    if (!('listImageModels' in p)) throw new EngineError('NOT_READY', `Provider "${p.id}" does not list image models`);
    return p.listImageModels!();
  });
  app.post('/llm/providers/:id/pull', async (req) => {
    if (!llm) throw new EngineError('NOT_READY', 'LLM provider registry is not configured');
    const p = llm.get((req.params as { id: string }).id);
    if (p.kind !== 'ollama' || typeof p.pullModel !== 'function') throw new EngineError('NOT_READY', `Provider "${p.id}" does not support model pulls`);
    const b = body(req);
    if (typeof b.model !== 'string' || !b.model.trim()) throw new EngineError('VALIDATION', 'model is required');
    await p.pullModel({ model: b.model.trim() });
    return { ok: true, model: b.model.trim() };
  });
  app.post('/llm/providers/:id/pull/stream', async (req, reply) => {
    if (!llm) throw new EngineError('NOT_READY', 'LLM provider registry is not configured');
    const p = llm.get((req.params as { id: string }).id);
    if (p.kind !== 'ollama' || typeof p.pullModel !== 'function') throw new EngineError('NOT_READY', `Provider "${p.id}" does not support model pulls`);
    const b = body(req);
    if (typeof b.model !== 'string' || !b.model.trim()) throw new EngineError('VALIDATION', 'model is required');
    const model = b.model.trim();
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const send = (obj: unknown) => reply.raw.write(`data: ${JSON.stringify(studio.diagnostic(obj))}\n\n`);
    send({ type: 'progress', status: `pulling ${model}`, percent: 0 });
    try {
      await p.pullModel({ model, onProgress: (pr) => send({ type: 'progress', ...pr }) });
      send({ type: 'done', model });
    } catch (e) {
      send({ type: 'error', message: (e as Error).message });
    }
    reply.raw.end();
  });
  app.delete('/llm/providers/:id/delete', async (req) => {
    if (!llm) throw new EngineError('NOT_READY', 'LLM provider registry is not configured');
    const p = llm.get((req.params as { id: string }).id);
    if (p.kind !== 'ollama' || typeof p.deleteModel !== 'function') throw new EngineError('NOT_READY', `Provider "${p.id}" does not support model deletes`);
    const { model } = req.query as { model?: string };
    if (typeof model !== 'string' || !model.trim()) throw new EngineError('VALIDATION', 'model is required');
    await p.deleteModel({ model: model.trim() });
    return { ok: true, model: model.trim() };
  });
  app.get('/llm/active', async () => {
    if (!llm) throw new EngineError('NOT_READY', 'LLM provider registry is not configured');
    return {
      active: llm.activeIdOrNull(),
      fallback: llm.fallbackIdOrNull(),
      defaultToFreeFirst: config.defaultToFreeFirst ?? false,
      selectedModel: config.selectedLLMModel ?? null,
    };
  });
  app.put('/llm/active', async (req) => {
    if (!llm) throw new EngineError('NOT_READY', 'LLM provider registry is not configured');
    const b = body(req);
    if (b.providerId !== undefined && typeof b.providerId !== 'string') throw new EngineError('VALIDATION', 'providerId must be a string');
    if (b.fallbackProviderId !== undefined && typeof b.fallbackProviderId !== 'string') throw new EngineError('VALIDATION', 'fallbackProviderId must be a string');
    if (b.selectedModel !== undefined && typeof b.selectedModel !== 'string' && b.selectedModel !== null) throw new EngineError('VALIDATION', 'selectedModel must be a string or null');
    if (b.defaultToFreeFirst !== undefined && typeof b.defaultToFreeFirst !== 'boolean') throw new EngineError('VALIDATION', 'defaultToFreeFirst must be a boolean');

    // Auto-start Ollama if switching to it
    if (b.providerId === 'ollama') {
      const host = config.ollamaHost ?? 'http://localhost:11434';
      await startOllama(host);
      // Wait briefly for Ollama to become healthy
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 200));
        try {
          const p = llm.get('ollama');
          const h = await p.healthCheck();
          llm.setHealth('ollama', h);
          if (h.ok) break;
        } catch { /* keep waiting */ }
      }
    }

    const settings: Partial<LLMSettings> = {};
    if (b.providerId !== undefined) {
      // Validate provider exists before applying
      try { llm.get(b.providerId); } catch { throw new EngineError('NOT_FOUND', `Unknown LLM provider "${b.providerId}"`); }
      settings.activeProvider = b.providerId;
    }
    if (b.fallbackProviderId !== undefined) {
      // Validate fallback provider exists
      if (b.fallbackProviderId) {
        try { llm.get(b.fallbackProviderId); } catch { throw new EngineError('NOT_FOUND', `Unknown LLM provider "${b.fallbackProviderId}"`); }
      }
      settings.fallbackProvider = b.fallbackProviderId;
    }
    if (b.selectedModel !== undefined) settings.selectedModel = b.selectedModel;
    if (b.defaultToFreeFirst !== undefined) settings.defaultToFreeFirst = b.defaultToFreeFirst;

    if (settings.activeProvider) llm.text(settings.activeProvider);
    if (settings.fallbackProvider) llm.text(settings.fallbackProvider);
    await writeLLMSettings(() => {
      if (settings.activeProvider && settings.activeProvider !== llm.activeIdOrNull() && settings.selectedModel === undefined) {
        settings.selectedModel = null;
      }
      if (config.videoModels && config.videoModelsProvider !== undefined) settings.videoModelsProvider = config.videoModelsProvider;
      return settings;
    }, (saved) => {
      llm.applySettings(saved);
      if (saved.selectedModel !== undefined) {
        config.selectedLLMModel = saved.selectedModel;
        studio.config.selectedLLMModel = saved.selectedModel;
      }
      if (saved.defaultToFreeFirst !== undefined) {
        config.defaultToFreeFirst = saved.defaultToFreeFirst;
        studio.config.defaultToFreeFirst = saved.defaultToFreeFirst;
      }
    });
    return {
      active: llm.activeIdOrNull(),
      fallback: llm.fallbackIdOrNull(),
      defaultToFreeFirst: settings.defaultToFreeFirst ?? config.defaultToFreeFirst ?? false,
      selectedModel: settings.selectedModel ?? config.selectedLLMModel ?? undefined,
    };
  });
  const publicConfig = () => ({
    ollamaHost: config.ollamaHost,
    openaiCompatible: publicProviderConfig(config.openaiCompatible),
    openrouter: publicProviderConfig(config.openrouter),
    videoModels: config.videoModelsProvider === undefined || config.videoModelsProvider === llm?.activeIdOrNull() ? config.videoModels : undefined,
    selectedModel: config.selectedLLMModel ?? null,
    aiBudgets: config.aiBudgets ?? {},
    aiReasoning: config.aiReasoning ?? {},
    aiProfile: config.aiProfile ?? 'balanced',
  });
  app.put('/llm/config', async (req) => {
    if (!llm) throw new EngineError('NOT_READY', 'LLM provider registry is not configured');
    const b = body(req);
    await writeLLMSettings(() => {
      const settings: Partial<LLMSettings> = {};
      const record = (v: unknown, label: string): Record<string, any> => {
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new EngineError('VALIDATION', `${label} must be an object`);
        return v as Record<string, any>;
      };
      const endpoint = (v: unknown): string => {
        if (!isProviderEndpoint(v)) throw new EngineError('VALIDATION', 'Use an HTTP or HTTPS endpoint without credentials, query, or fragment');
        return v.trim();
      };
      if (b.ollamaHost !== undefined) settings.ollamaHost = endpoint(b.ollamaHost);
      if (b.openaiCompatible !== undefined) {
        const oc = record(b.openaiCompatible, 'openaiCompatible');
        if (oc.apiKey !== undefined && typeof oc.apiKey !== 'string') throw new EngineError('VALIDATION', 'apiKey must be a string');
        if (oc.model !== undefined && typeof oc.model !== 'string') throw new EngineError('VALIDATION', 'model must be a string');
        const baseUrl = endpoint(oc.baseUrl);
        const previous = config.openaiCompatible;
        const sameOrigin = previous && URL.canParse(previous.baseUrl) && new URL(previous.baseUrl).origin === new URL(baseUrl).origin;
        settings.openaiCompatible = {
          baseUrl,
          apiKey: oc.apiKey?.trim() || (sameOrigin ? previous.apiKey : undefined),
          model: oc.model ?? previous?.model ?? '',
        };
      }
      if (b.openrouter !== undefined) {
        const or = record(b.openrouter, 'openrouter');
        for (const key of ['apiKey', 'model', 'imageModel']) {
          if (or[key] !== undefined && typeof or[key] !== 'string') throw new EngineError('VALIDATION', `openrouter.${key} must be a string`);
        }
        settings.openrouter = { apiKey: or.apiKey || config.openrouter?.apiKey, model: or.model ?? config.openrouter?.model ?? '', imageModel: or.imageModel ?? config.openrouter?.imageModel ?? '' };
      }
      if (b.videoModels !== undefined) {
        const vm = record(b.videoModels, 'videoModels');
        for (const [key, value] of Object.entries(vm)) {
          if (!AI_STAGES.includes(key) || typeof value !== 'string') throw new EngineError('VALIDATION', 'Invalid video model override');
        }
        const provider = llm.activeIdOrNull();
        const previous = config.videoModelsProvider === undefined || config.videoModelsProvider === provider ? config.videoModels : undefined;
        settings.videoModels = { ...previous, ...vm };
        settings.videoModelsProvider = provider;
      }
      if (b.aiProfile !== undefined) {
        if (typeof b.aiProfile !== 'string' || !(AI_PROFILES as readonly string[]).includes(b.aiProfile)) throw new EngineError('VALIDATION', `A profile is one of: ${AI_PROFILES.join(', ')}.`);
        settings.aiProfile = b.aiProfile;
      }
      // Budgets and reasoning are replaced per stage; null clears a stage.
      for (const key of ['aiBudgets', 'aiReasoning'] as const) {
        if (b[key] === undefined) continue;
        const incoming = record(b[key], key);
        const merged: Record<string, any> = { ...(config[key] ?? {}) };
        for (const [stage, v] of Object.entries(incoming)) { if (v === null) delete merged[stage]; else merged[stage] = v; }
        try { (key === 'aiBudgets' ? checkBudgets : checkReasoning)(merged); } catch (e) { throw new EngineError('VALIDATION', (e as Error).message); }
        (settings as any)[key] = merged;
      }
      return settings;
    }, (settings) => {
      Object.assign(config, settings);
      Object.assign(studio.config, settings);
      if (settings.ollamaHost !== undefined) llm.replace('ollama', ollamaProvider(fetch, settings.ollamaHost));
      if (settings.openaiCompatible) llm.replace('openai-compatible', openAICompatibleProvider({ ...settings.openaiCompatible, fetchFn: fetch }));
      if (settings.openrouter) llm.replace('openrouter', openRouterProvider({ ...settings.openrouter, fetchFn: fetch }));
    });
    return publicConfig();
  });
  app.get('/llm/config', async () => publicConfig());
  app.get('/llm/providers/ollama/status', async () => {
    const running = ollamaProcessRunning();
    const installed = isOllamaInstalled();
    let health;
    if (running && llm) {
      try {
        const p = llm.get('ollama');
        health = await p.healthCheck();
        llm.setHealth('ollama', health);
      } catch { health = { ok: false, detail: 'Ollama process running but not responding' }; }
    }
    return { running, installed, pid: ollamaProcPid(), health };
  });
  app.post('/llm/providers/ollama/start', async (req) => {
    if (!llm) throw new EngineError('NOT_READY', 'LLM provider registry is not configured');
    if (ollamaProcessRunning()) return { running: true, pid: ollamaProcPid() };
    const host = config.ollamaHost ?? 'http://localhost:11434';
    await startOllama(host);
    // wait up to ~10s for ollama to become healthy
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 200));
      try {
        const p = llm.get('ollama');
        const h = await p.healthCheck();
        llm.setHealth('ollama', h);
        if (h.ok) return { running: true, pid: ollamaProcPid() };
      } catch { /* keep waiting */ }
    }
    return { running: ollamaProcessRunning(), pid: ollamaProcPid(), warning: 'Ollama started but not yet responding' };
  });
  app.post('/llm/providers/ollama/install', async () => {
    if (isOllamaInstalled()) return { installed: true };
    await installOllama();
    return { installed: true };
  });
  app.post('/llm/providers/ollama/stop', async () => {
    stopOllama();
    return { running: false };
  });
  app.post('/llm/providers/claude/signin', async (req) => {
    if (!llm) throw new EngineError('NOT_READY', 'LLM provider registry is not configured');
    const p = llm.get('claude');
    if (p.signIn) {
      const h = await p.signIn();
      llm.setHealth('claude', h);
      return { ok: true, detail: h.detail, lastError: h.lastError };
    }
    // Fallback for providers without signIn method
    const h = await p.healthCheck();
    llm.setHealth('claude', h);
    return { ok: true, detail: h.detail, lastError: h.lastError };
  });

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
  // ---- character identity sheets (CON-01) ----
  app.get('/projects/:id/characters', async (req) => studio.characters.list((req.params as { id: string }).id));
  app.post('/projects/:id/characters', async (req, reply) => reply.status(201).send(studio.characters.create((req.params as { id: string }).id, body(req))));
  app.put('/characters/:id', async (req) => studio.characters.update((req.params as { id: string }).id, body(req)));
  app.delete('/characters/:id', async (req) => { studio.characters.delete((req.params as { id: string }).id); return { ok: true }; });
  // do the scenes that name a character still carry that character's colours?
  app.get('/artifacts/:id/character-check', async (req) => {
    const a = studio.engine.get((req.params as { id: string }).id);
    if (a.kind !== 'storyboard') throw new EngineError('VALIDATION', 'Not a storyboard');
    const sheets = studio.characters.list(a.project_id);
    const [dir] = studio.engine.list(a.project_id, { kind: 'animation_direction' });
    const plan = dir?.current_version_id ? (studio.engine.getContent(dir.id) as { scenes?: { scene_id: string; characters?: string[] }[] } | null)?.scenes ?? [] : [];
    const content = studio.engine.getContent(a.id) as { scenes?: { scene_id?: string; title?: string }[] } | null;
    const animated = studio.animation.list(a.id) as ({ svg?: string } | null)[];
    const rows: unknown[] = [];
    for (const [i, sc] of (content?.scenes ?? []).entries()) {
      const names = new Set((plan.find((p) => p.scene_id === sc.scene_id)?.characters ?? []).map((n) => n.toLowerCase()));
      const svg = animated[i]?.svg;
      for (const sheet of sheets.filter((s) => names.has(s.name.toLowerCase()))) {
        const r = svg ? studio.characters.paletteCoverage(sheet, svgColours(svg)) : { coverage: null, missing: [], finding: null };
        rows.push({ index: i, scene_id: sc.scene_id, title: sc.title, character_id: sheet.id, character: sheet.name, has_picture: !!svg, ...r });
      }
    }
    return { characters: sheets.length, checks: rows, note: 'Colours are read from layered animated artwork; a picture drawn as a still is not read here.' };
  });
  // ---- project visual style (CON-02) ----
  app.get('/projects/:id/style-spec', async (req) => ({ style: ((studio.engine.getProject((req.params as { id: string }).id).settings as { styleSpec?: StyleSpec }).styleSpec) ?? null }));
  app.put('/projects/:id/style-spec', async (req) => {
    const id = (req.params as { id: string }).id;
    const p = studio.engine.getProject(id);
    const spec = body(req).style === null ? null : validateStyleSpec(body(req).style);
    const { styleSpec: _old, ...rest } = p.settings as Record<string, unknown>;
    studio.engine.db.prepare('UPDATE projects SET settings_json = ? WHERE id = ?').run(JSON.stringify(spec ? { ...rest, styleSpec: spec } : rest), id);
    return { style: spec, note: 'Applies to drawings made from now on. Existing and approved scenes are not changed.' };
  });
  // how close each scene's colours are to the project palette, before the person approves it
  app.get('/artifacts/:id/style-check', async (req) => {
    const a = studio.engine.get((req.params as { id: string }).id);
    if (a.kind !== 'storyboard') throw new EngineError('VALIDATION', 'Not a storyboard');
    const spec = (studio.engine.getProject(a.project_id).settings as { styleSpec?: StyleSpec }).styleSpec;
    const content = studio.engine.getContent(a.id) as { scenes?: { scene_id?: string; title?: string; visual_style?: string }[] } | null;
    const animated = studio.animation.list(a.id) as ({ svg?: string } | null)[];
    const sketches = studio.sketches.list(a.id) as ({ asset_id?: string } | null)[];
    const scenes = [];
    for (const [i, sc] of (content?.scenes ?? []).entries()) {
      let used: { colour: string; count: number }[] | null = null;
      if (animated[i]?.svg) used = svgColours(animated[i]!.svg!);
      else if (sketches[i]?.asset_id) {
        try {
          const asset = studio.assets.get(sketches[i]!.asset_id!);
          const raw = execFileSync(ffmpegBinary(studio.config.ffprobePath), ['-v', 'error', '-i', join(studio.config.root, asset.rel_path), '-vf', 'scale=24:24:flags=area', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 20 });
          used = pixelColours(raw);
        } catch { used = null; }
      }
      const r = used ? checkAgainstSpec(used, spec, sc.visual_style) : { checked: false, palette_match: null, off_palette: [], findings: [] };
      scenes.push({ index: i, scene_id: sc.scene_id, title: sc.title, has_picture: !!used, ...r });
    }
    return { has_spec: !!spec, locked: !!spec?.locked, scenes };
  });
  app.get('/ai/assignments', async () => ({
    profile: config.aiProfile ?? 'balanced',
    profiles: Object.entries(PROFILE_INFO).map(([id, v]) => ({ id, ...v, stages: AI_STAGES.map((stage) => ({ stage, ...profileRecommendation(id, stage) })) })),
    stages: studio.assignments(),
    discovery: (() => { const p = llm?.active(); return { provider: p?.id ?? null, can_list_models: !!p && 'listModels' in p, note: !p ? 'No provider selected.' : 'listModels' in p ? 'This provider can list its available models: use Refresh available models in Settings.' : `${p.name} does not offer a model list this app can read, so there is no verified catalogue: type the model name the provider accepts, or leave it blank to use the provider's own default. Exact versions are therefore not discovered.` }; })(),
    notes: ['Reasoning effort is sent only to providers that support it (Claude Code does); the others ignore it.', 'Models are never recommended here: the app has no verified cost or quality data for them. Set a model per stage yourself, or leave it to the provider’s own default.'],
  }));
  // Is each explicitly chosen model still offered by the provider? Only providers that can list models can answer; others say so.
  app.get('/ai/assignments/check', async () => {
    const p = llm?.active();
    const listed = p && 'listModels' in p && typeof p.listModels === 'function' ? new Set((await p.listModels().catch(() => [])).map((m: { id: string }) => m.id)) : null;
    return { provider: p?.id ?? null, can_check: !!listed && listed.size > 0, stages: studio.assignments().filter((a) => a.model).map((a) => ({ stage: a.stage, model: a.model, status: !listed || !listed.size ? 'unchecked' : listed.has(a.model!) ? 'available' : 'not offered by the provider now', warning: listed && listed.size && !listed.has(a.model!) ? `"${a.model}" is not in ${p!.id}'s current model list. It may have been renamed, retired or deprecated; nothing will be switched for you.` : null })) };
  });
  app.get('/ai/benchmark', async (req) => benchmarkReport(studio, { project_id: (req.query as { project_id?: string }).project_id || undefined }));
  app.post('/ai/compare', async (req) => {
    const b = body(req);
    return compareSettings(studio, { candidates: (b.candidates as never) ?? [], confirm: b.confirm, project_id: typeof b.project_id === 'string' ? b.project_id : undefined });
  });
  app.get('/ai/usage', async (req) => summarizeUsage(studio.engine, { project_id: (req.query as { project_id?: string }).project_id || undefined, stage: (req.query as { stage?: string }).stage || undefined }));
  app.get('/artifacts/:id/impact', async (req) => ({ dependents: artifactImpact(studio.engine, (req.params as { id: string }).id) }));
  app.get('/artifacts/:id/timeline-findings', async (req) => {
    const a = studio.engine.get((req.params as { id: string }).id);
    if (a.kind !== 'composition') throw new EngineError('VALIDATION', 'Not a composition');
    const content = studio.engine.getContent(a.id) as Timeline | null;
    if (!content || content.version !== 1) return { has_timeline: false, findings: [] };
    return { has_timeline: true, findings: inspectTimeline(content) };
  });
  app.post('/artifacts/:id/build-timeline', async (req) => studio.buildComposition((req.params as { id: string }).id, { reopen: body(req).reopen === true, effects: typeof body(req).effects === 'string' ? (body(req).effects as string) : undefined, look: body(req).look }));
  app.put('/artifacts/:id/scenes/:sceneId/override', async (req) => {
    const { id, sceneId } = req.params as { id: string; sceneId: string };
    const b = body(req);
    return studio.setSceneOverride(id, sceneId, { crop: b.crop, caption_y_pct: b.caption_y_pct, camera: b.camera, transition: b.transition, look: b.look }, { reopen: b.reopen === true });
  });
  app.get('/cinematic/options', async () => ({ ...cinematicOptions(), direction: cinematicChoices() }));
  app.put('/projects/:id/cinematic', async (req) => studio.setCinematic((req.params as { id: string }).id, body(req)));
  app.post('/artifacts/:id/apply-directions', async (req) => studio.applyDirections((req.params as { id: string }).id, { reopen: body(req).reopen === true }));
  app.get('/artifacts/:id/directions', async (req) => studio.render.directions((req.params as { id: string }).id));
  app.get('/artifacts/:id/scenes/:sceneId/preview', async (req, reply) => {
    const { id, sceneId } = req.params as { id: string; sceneId: string };
    return reply.type('video/mp4').send(await studio.render.previewScene(id, sceneId, (req.query as { captions?: string }).captions !== 'false'));
  });
  app.post('/artifacts/:id/copy-direction', async (req) => studio.copyDirection((req.params as { id: string }).id, { reopen: body(req).reopen === true }));
  app.put('/artifacts/:id/override-all', async (req) => {
    const b = body(req);
    return studio.setCompositionOverride((req.params as { id: string }).id, { camera: b.camera, transition: b.transition, look: b.look }, { reopen: b.reopen === true });
  });
  app.get('/artifacts/:id/preview-frame', async (req, reply) => {
    const q = req.query as { t?: string; captions?: string; quality?: string };
    return reply.type('image/png').send(await studio.render.previewFrame((req.params as { id: string }).id, Number(q.t ?? 0), q.captions !== 'false', q.quality === 'proxy'));
  });
  app.post('/artifacts/:id/render', async (req, reply) => {
    const b = body(req);
    const variants = Array.isArray(b.variants) && b.variants.length ? b.variants : ['captioned', 'clean'];
    return reply.status(201).send(await studio.renderComposition((req.params as { id: string }).id, variants, { reopen: b.reopen === true }));
  });
  app.get('/projects/:id/renders', async (req) => studio.render.listRenders((req.params as { id: string }).id, req.query as { lang?: string; format?: string }));
  // every finished video across all projects, newest first, for the Asset Library
  app.get('/renders', async () => {
    const names = new Map(engine.listProjects().map((p) => [p.id, p.name]));
    return engine.listProjects().flatMap((p) => studio.render.listRenders(p.id)).map((r) => ({ ...r, project_name: names.get(r.project_id) ?? null })).sort((a, b) => (a.id < b.id ? 1 : -1));
  });
  // Quality check as a background job (cancellable, one at a time per render); the result is stored with the render.
  app.post('/renders/:id/qc', async (req, reply) => {
    const r = studio.render.getRender((req.params as { id: string }).id);
    if (!existsSync(join(studio.config.root, r.rel_path))) throw new EngineError('NOT_FOUND', 'The rendered file is missing from disk. Render it again.');
    const active = studio.engine.db.prepare("SELECT id FROM jobs WHERE kind = 'qc_render' AND state IN ('queued','running') AND params_json LIKE ?").get(`%"renderId":"${r.id}"%`) as { id: string } | undefined;
    if (active) return reply.status(202).send(studio.jobs.get(active.id));
    return reply.status(202).send(studio.jobs.enqueue('qc_render', { projectId: r.project_id, params: { renderId: r.id } }));
  });
  app.get('/renders/:id/qc', async (req) => ({ report: studio.render.getQc((req.params as { id: string }).id) }));
  app.get('/renders/:id/file', async (req, reply) => {
    const r = studio.render.getRender((req.params as { id: string }).id);
    return reply.type('video/mp4').send(createReadStream(join(studio.config.root, r.rel_path)));
  });

  // ---- publishing ----
  app.get('/projects/:id/license-manifest', async (req) => {
    const m = studio.publish.licenseManifest((req.params as { id: string }).id);
    return { ...m, credits_text: studio.publish.creditsText(m) };
  });
  app.get('/projects/:id/kit/:lang', async (req) => {
    const { id, lang } = req.params as { id: string; lang: string };
    const k = studio.publish.getKit(id, lang);
    if (!k) throw new EngineError('NOT_FOUND', 'No kit yet; generate one first');
    return k;
  });
  app.post('/projects/:id/kit/:lang/generate', async (req, reply) => {
    const { id, lang } = req.params as { id: string; lang: string };
    return reply.status(201).send(await studio.publish.generateKit(id, lang));
  });
  app.put('/projects/:id/kit/:lang', async (req) => {
    const { id, lang } = req.params as { id: string; lang: string };
    return studio.publish.saveKit(id, lang, body(req).content);
  });
  app.get('/projects/:id/kit/:lang/prompt', async (req) => {
    const { id, lang } = req.params as { id: string; lang: string };
    return { prompt: studio.publish.kitPrompt(id, lang) };
  });
  app.post('/projects/:id/thumbnails', async (req, reply) => {
    const b = body(req);
    return reply.status(201).send(await studio.publish.createThumbnail((req.params as { id: string }).id, { lang: String(b.lang ?? ''), sceneId: b.scene_id, assetId: b.asset_id, text: b.text, size: b.size }));
  });
  app.get('/projects/:id/thumbnails', async (req) => studio.publish.listThumbnails((req.params as { id: string }).id, (req.query as { lang?: string }).lang));
  app.get('/thumbnails/:id/file', async (req, reply) => {
    const t = studio.engine.db.prepare('SELECT rel_path FROM thumbnails WHERE id = ?').get((req.params as { id: string }).id) as { rel_path: string } | undefined;
    if (!t) throw new EngineError('NOT_FOUND', 'Thumbnail not found');
    return reply.type('image/jpeg').send(createReadStream(join(studio.config.root, t.rel_path)));
  });
  app.post('/projects/:id/export', async (req, reply) => {
    const b = body(req);
    return reply.status(201).send(await studio.publish.exportPackage((req.params as { id: string }).id, { langs: b.langs, variants: b.variants, archive: b.archive === true }));
  });
  app.post('/projects/:id/archive', async (req, reply) => reply.status(201).send(await studio.archive.create((req.params as { id: string }).id, typeof body(req).path === 'string' ? body(req).path : undefined)));
  app.post('/archive/restore', async (req, reply) => {
    const b = body(req);
    if (typeof b.path !== 'string') throw new EngineError('VALIDATION', 'path is required');
    const restored = await studio.archive.restore(b.path, { asCopy: b.as_copy === true });
    // archives from before these records existed: add the direction and record what approved visuals were built against
    migrateProjectsToDirection(studio.engine);
    backfillSceneBasis(studio.engine);
    return reply.status(201).send(restored);
  });

  // ---- operations: preflight, jobs, cache ----
  app.get('/preflight', async () => studio.preflight());
  app.get('/jobs', async (req) => {
    const q = req.query as { project_id?: string; state?: string };
    return studio.jobs.list(q.project_id, q.state);
  });
  app.post('/jobs', async (req, reply) => {
    const b = body(req);
    if (typeof b.project_id !== 'string' || typeof b.kind !== 'string') throw new EngineError('VALIDATION', 'project_id and kind are required');
    if (b.kind === 'animated_svg_generate' || b.kind === 'animated_svg_render') throw new EngineError('VALIDATION','Use the scene animation action.');
    return reply.status(202).send(studio.jobs.enqueue(b.kind, { projectId: b.project_id, artifactId: b.artifact_id, params: b.params }));
  });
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
    if (mb === null) { studio.engine.db.prepare("DELETE FROM app_settings WHERE key = 'cache_max_bytes'").run(); return { limit_bytes: null }; }
    if (typeof mb !== 'number' || !Number.isFinite(mb) || mb < 50 || mb > 1_000_000) throw new EngineError('VALIDATION', 'Choose a limit from 50 MB to 1,000,000 MB, or null for none.');
    const bytes = Math.round(mb * 1024 * 1024);
    studio.engine.db.prepare("INSERT INTO app_settings (key, value) VALUES ('cache_max_bytes', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(bytes));
    return { limit_bytes: bytes, ...(await studio.cache.enforceLimit()) };
  });
  app.post('/cache/prune', async (req) => {
    const b = body(req);
    return studio.cache.prune({ olderThanDays: b.older_than_days, maxBytes: b.max_bytes });
  });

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
