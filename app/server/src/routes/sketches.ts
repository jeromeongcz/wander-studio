import { EngineError } from '../engine.ts';
import { body } from './common.ts';
import type { FastifyInstance } from 'fastify';
import type { Studio } from '../services.ts';

export interface SketchesContext { studio: Studio; }

/** Storyboard sketch pictures (background job; approval stays with the person). */
export function registerSketchesRoutes(app: FastifyInstance, { studio }: SketchesContext): void {
  // ---- storyboard sketch pictures: drawn as a background job, approved by the person in Visuals ----
  app.get('/artifacts/:id/sketches', async (req) => studio.sketches.list((req.params as { id: string }).id));
  app.post('/artifacts/:id/sketches', async (req, reply) => reply.status(202).send(studio.sketches.start((req.params as { id: string }).id, { indexes: body(req).indexes, workflowOverride: body(req).workflowOverride, reopen: body(req).reopen === true, captionSpace: typeof body(req).captionSpace === 'boolean' ? (body(req).captionSpace as boolean) : undefined })));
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
  app.post('/artifacts/:id/reconcile-language', async (req) => studio.reconcileLanguage((req.params as { id: string }).id));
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

}
