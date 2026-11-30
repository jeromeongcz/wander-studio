import { createReadStream } from 'node:fs';
import { EngineError } from '../engine.ts';
import { body } from './common.ts';
import type { FastifyInstance } from 'fastify';
import type { Studio } from '../services.ts';

export interface AudioContext { studio: Studio; withUpload: any; }

/** Audio: voices, narration, mix, and captions. */
export function registerAudioRoutes(app: FastifyInstance, { studio, withUpload }: AudioContext): void {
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

}
