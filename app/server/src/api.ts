import { body } from './routes/common.ts';
import { registerOperationsRoutes } from './routes/operations.ts';
import { registerCharactersRoutes } from './routes/characters.ts';
import { registerPublishingRoutes } from './routes/publishing.ts';
import { registerStyleRoutes } from './routes/style.ts';
import { registerProjectsRoutes } from './routes/projects.ts';
import { registerNotificationsRoutes } from './routes/notifications.ts';
import { registerResearchRoutes } from './routes/research.ts';
import { registerArtifactsRoutes } from './routes/artifacts.ts';
import { registerScriptingRoutes } from './routes/scripting.ts';
import { registerSketchesRoutes } from './routes/sketches.ts';
import { registerStoryboardRoutes } from './routes/storyboard.ts';
import { registerAssetsRoutes } from './routes/assets.ts';
import { registerAudioRoutes } from './routes/audio.ts';
import { registerRenderingRoutes } from './routes/rendering.ts';
import { registerTemplatesRoutes } from './routes/templates.ts';
import { registerCreativeRoutes } from './routes/creative.ts';
import { registerLlmRoutes } from './routes/llm.ts';
import { attachLogger, nullLogger, type Logger } from './logger.ts';
import Fastify from 'fastify';
import { isInside } from './platform.ts';
import { join, basename, extname } from 'node:path';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { ulid } from '../../shared/src/index.ts';
import { AUDIO_EXT, IMAGE_EXT, VIDEO_EXT } from './media.ts';
import type { AppConfig } from './config.ts';
import type { FastifyInstance } from 'fastify';
import { Engine, EngineError } from './engine.ts';
import { Studio } from './services.ts';
import { LLMProviderRegistry } from './providers/llm/registry.ts';
import { LLMProviderError } from './providers/llm/types.ts';
import { claudeProvider } from './providers/llm/claude.ts';

const STATUS: Record<string, number> = {
  AI_BUDGET: 429,
  RATE_LIMITED: 429,
  FREE_ONLY: 422,
  MODEL_UNAVAILABLE: 422,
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
  STALE_DEPENDENCY: 409,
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
  attachLogger(engine, logger);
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
    if (!(err instanceof EngineError || err instanceof LLMProviderError)) logger.error('http.error', { method: req.method, route: req.routeOptions.url, error: err });
    if (err instanceof EngineError || err instanceof LLMProviderError) {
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

  registerProjectsRoutes(app, { studio, engine });

  registerNotificationsRoutes(app, { engine });

  registerResearchRoutes(app, { studio, engine });

  registerArtifactsRoutes(app, { studio, engine });

  registerScriptingRoutes(app, { studio, engine });

  registerSketchesRoutes(app, { studio });

  registerStoryboardRoutes(app, { studio, engine });

  // ---- providers ----
  app.get('/providers', async () => assets.providers.list().map((p) => ({ id: p.id, kind: p.kind, name: p.name, terms: p.terms })));
  app.post('/providers/:id/health', async (req) => assets.providers.get((req.params as { id: string }).id).healthCheck());
  app.get('/providers/:id/search', async (req) => {
    const q = req.query as { q?: string; page?: string; restricted?: string };
    return assets.providers.stock((req.params as { id: string }).id).search({ query: q.q ?? '', page: Number(q.page ?? 1), includeRestricted: q.restricted === 'true' });
  });

  registerLlmRoutes(app, { studio, registry, llm, config });

  registerAssetsRoutes(app, { studio, engine, assets, withUpload });

  registerAudioRoutes(app, { studio, withUpload });

  registerRenderingRoutes(app, { studio, config, engine });

  registerCharactersRoutes(app, { studio, engine });

  registerStyleRoutes(app, { studio, llm, config, engine, assets });

  registerPublishingRoutes(app, { studio, config, engine });

  registerCreativeRoutes(app, { studio });
  registerOperationsRoutes(app, { studio, engine });

  registerTemplatesRoutes(app, { studio, assets });

  return app;
}
