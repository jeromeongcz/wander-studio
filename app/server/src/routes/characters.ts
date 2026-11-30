import { EngineError } from '../engine.ts';
import { svgColours } from '../style-spec.ts';
import { body } from './common.ts';
import type { FastifyInstance } from 'fastify';
import type { Studio } from '../services.ts';
import type { Engine } from '../engine.ts';

export interface CharactersContext { studio: Studio; engine: Engine; }

/** Character identity sheets and the project visual style. */
export function registerCharactersRoutes(app: FastifyInstance, { studio, engine }: CharactersContext): void {
  // ---- character identity sheets (CON-01) ----
  app.get('/projects/:id/characters', async (req) => studio.characters.list((req.params as { id: string }).id));
  app.post('/projects/:id/characters', async (req, reply) => reply.status(201).send(studio.characters.create((req.params as { id: string }).id, body(req))));
  app.put('/characters/:id', async (req) => studio.characters.update((req.params as { id: string }).id, body(req)));
  app.delete('/characters/:id', async (req) => { studio.characters.delete((req.params as { id: string }).id); return { ok: true }; });
  // do the scenes that name a character still carry that character's colours?
  app.get('/artifacts/:id/character-check', async (req) => {
    const a = studio.engine.get((req.params as { id: string }).id);
    if (a.kind !== 'storyboard') throw new EngineError('VALIDATION', 'Not a storyboard');
    const sheets = studio.characters.list(a.project_id);
    const [dir] = studio.engine.list(a.project_id, { kind: 'animation_direction' });
    const plan = dir?.current_version_id ? (studio.engine.getContent(dir.id) as { scenes?: { scene_id: string; characters?: string[] }[] } | null)?.scenes ?? [] : [];
    const content = studio.engine.getContent(a.id) as { scenes?: { scene_id?: string; title?: string }[] } | null;
    const animated = studio.animation.list(a.id) as ({ svg?: string } | null)[];
    const rows: unknown[] = [];
    for (const [i, sc] of (content?.scenes ?? []).entries()) {
      const names = new Set((plan.find((p) => p.scene_id === sc.scene_id)?.characters ?? []).map((n) => n.toLowerCase()));
      const svg = animated[i]?.svg;
      for (const sheet of sheets.filter((s) => names.has(s.name.toLowerCase()))) {
        const r = svg ? studio.characters.paletteCoverage(sheet, svgColours(svg)) : { coverage: null, missing: [], finding: null };
        rows.push({ index: i, scene_id: sc.scene_id, title: sc.title, character_id: sheet.id, character: sheet.name, has_picture: !!svg, ...r });
      }
    }
    return { characters: sheets.length, checks: rows, note: 'Colours are read from layered animated artwork; a picture drawn as a still is not read here.' };
  });
}
