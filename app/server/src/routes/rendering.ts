import { EngineError } from '../engine.ts';
import { AI_STAGES } from '../llm-settings.ts';
import { budgetStatus } from '../ai-budget.ts';
import { renderFreshness, sceneStatus } from '../scene-status.ts';
import type { FastifyInstance } from 'fastify';
import type { Studio } from '../services.ts';
import type { AppConfig } from '../config.ts';
import type { Engine } from '../engine.ts';

export interface RenderingContext { studio: Studio; config: Partial<AppConfig>; engine: Engine; }

/** Composition and rendering. */
export function registerRenderingRoutes(app: FastifyInstance, { studio, config, engine }: RenderingContext): void {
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
}
