import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { EngineError } from '../engine.ts';
import { backfillSceneBasis } from '../scene-status.ts';
import { migrateProjectsToDirection } from '../pipeline.ts';
import { body } from './common.ts';
import type { FastifyInstance } from 'fastify';
import type { Studio } from '../services.ts';
import type { AppConfig } from '../config.ts';
import type { Engine } from '../engine.ts';

export interface PublishingContext { studio: Studio; config: Partial<AppConfig>; engine: Engine; }

/** Publishing preparation and exports. */
export function registerPublishingRoutes(app: FastifyInstance, { studio, config, engine }: PublishingContext): void {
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

}
