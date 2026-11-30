import type { FastifyInstance } from 'fastify';
import type { Studio } from '../services.ts';
import { EngineError } from '../engine.ts';
import { body } from './common.ts';

/** Creative Studio: one connected plan (script, storyboard, animation direction). Planning only; the person approves. */
export function registerCreativeRoutes(app: FastifyInstance, { studio }: { studio: Studio }): void {
  const pid = (req: { params: unknown }) => (req.params as { id: string }).id;
  app.get('/projects/:id/creative/config', async (req) => studio.creativeConfig.config(pid(req)));
  app.put('/projects/:id/creative/config', async (req) => studio.creativeConfig.save(pid(req), body(req)));
  app.get('/projects/:id/creative/status', async (req) => studio.creativeConfig.status(pid(req)));
  app.get('/projects/:id/creative/scenes', async (req) => studio.creative.scenes(pid(req)));
  app.get('/projects/:id/creative/impact', async (req) => {
    const q = req.query as { stages?: string; sceneIds?: string };
    return studio.creative.impact(pid(req), { stages: q.stages ? q.stages.split(',') : undefined, sceneIds: q.sceneIds ? q.sceneIds.split(',') : undefined });
  });
  app.post('/projects/:id/creative/generate', async (req, reply) => {
    const b = body(req);
    return reply.status(202).send(studio.creative.start(pid(req), { stages: b.stages, config: (b.config && typeof b.config === 'object' ? b.config : undefined) as Record<string, unknown> | undefined, seconds: b.seconds, scenes: b.scenes, notes: typeof b.notes === 'string' ? b.notes : undefined, sceneIds: b.sceneIds, replace: b.replace === true, reopen: b.reopen === true, ai: b.ai }));
  });
  app.post('/projects/:id/creative/approve', async (req) => {
    if (body(req).confirm !== true) throw new EngineError('VALIDATION', 'Approving the creative plan needs your explicit confirmation');
    return studio.creative.approve(pid(req));
  });
}
