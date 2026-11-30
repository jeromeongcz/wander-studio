import { I2V_PROVIDERS } from '../providers/i2v.ts';
import { body } from './common.ts';
import type { FastifyInstance } from 'fastify';
import type { Studio } from '../services.ts';

export interface TemplatesContext { studio: Studio; assets: Studio['assets']; }

/** Templates and motion clips. */
export function registerTemplatesRoutes(app: FastifyInstance, { studio, assets }: TemplatesContext): void {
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

}
