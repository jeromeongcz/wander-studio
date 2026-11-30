import { listCategories, profileFor } from '../studios/storyboard.ts';
import { body } from './common.ts';
import type { FastifyInstance } from 'fastify';
import type { Studio } from '../services.ts';
import type { Engine } from '../engine.ts';

export interface StoryboardContext { studio: Studio; engine: Engine; }

/** Storyboard. */
export function registerStoryboardRoutes(app: FastifyInstance, { studio, engine }: StoryboardContext): void {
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
  app.put('/projects/:id/scenes/:sceneId/visual-mode', async (req) => {
    const { id, sceneId } = req.params as { id: string; sceneId: string };
    return { sceneVisual: studio.setSceneVisualMode(id, sceneId, body(req).mode) };
  });
  app.post('/artifacts/:id/seed-storyboard', async (req, reply) => {
    const s = body(req).scene_seconds;
    return reply.status(201).send(studio.seedStoryboard((req.params as { id: string }).id, typeof s === 'number' ? s : undefined));
  });
  app.post('/artifacts/:id/reconcile-storyboard', async (req) => {
    const s = body(req).scene_seconds;
    return studio.reconcileStoryboard((req.params as { id: string }).id, typeof s === 'number' ? s : undefined);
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

}
