import { createReadStream } from 'node:fs';
import { MIME } from '../media.ts';
import { EngineError } from '../engine.ts';
import { body } from './common.ts';
import type { FastifyInstance } from 'fastify';
import type { Studio } from '../services.ts';
import type { Engine } from '../engine.ts';

export interface AssetsContext { studio: Studio; engine: Engine; assets: Studio['assets']; withUpload: any; }

/** Assets: import, license, approve, library. */
export function registerAssetsRoutes(app: FastifyInstance, { studio, engine, assets, withUpload }: AssetsContext): void {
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

}
