import { EngineError } from '../engine.ts';
import { createProject } from '../pipeline.ts';
import { newResearchContent } from '../studios/research.ts';
import { body } from './common.ts';
import type { FastifyInstance } from 'fastify';
import type { Studio } from '../services.ts';
import type { Engine } from '../engine.ts';

export interface ProjectsContext { studio: Studio; engine: Engine; }

/** Projects: create, list, settings, languages, formats, delete. */
export function registerProjectsRoutes(app: FastifyInstance, { studio, engine }: ProjectsContext): void {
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
}
