import { createReadStream, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { ffmpegBinary } from '../media.ts';
import { join } from 'node:path';
import { EngineError } from '../engine.ts';
import { AI_STAGES } from '../llm-settings.ts';
import { PROFILE_INFO, profileRecommendation } from '../ai-profiles.ts';
import { inspectTimeline } from '../render/inspect.ts';
import { summarizeUsage } from '../ai-usage.ts';
import { validateStyleSpec, checkAgainstSpec, svgColours, pixelColours } from '../style-spec.ts';
import type { StyleSpec } from '../style-spec.ts';
import { benchmarkReport, compareSettings } from '../ai-benchmark.ts';
import { artifactImpact } from '../scene-status.ts';
import type { Timeline } from '../render/timeline.ts';
import { cinematicOptions } from '../render/options.ts';
import { cinematicChoices } from '../studios/direction.ts';
import { body } from './common.ts';
import type { FastifyInstance } from 'fastify';
import type { Studio } from '../services.ts';
import type { LLMProviderRegistry } from '../providers/llm/registry.ts';
import type { AppConfig } from '../config.ts';
import type { Engine } from '../engine.ts';

export interface StyleContext { studio: Studio; llm: LLMProviderRegistry | undefined; config: Partial<AppConfig>; engine: Engine; assets: Studio['assets']; }

/** Project visual style specification and palette checks. */
export function registerStyleRoutes(app: FastifyInstance, { studio, llm, config, engine, assets }: StyleContext): void {
  // ---- project visual style (CON-02) ----
  app.get('/projects/:id/style-spec', async (req) => ({ style: ((studio.engine.getProject((req.params as { id: string }).id).settings as { styleSpec?: StyleSpec }).styleSpec) ?? null }));
  app.put('/projects/:id/style-spec', async (req) => {
    const id = (req.params as { id: string }).id;
    const p = studio.engine.getProject(id);
    const spec = body(req).style === null ? null : validateStyleSpec(body(req).style);
    const { styleSpec: _old, ...rest } = p.settings as Record<string, unknown>;
    studio.engine.db.prepare('UPDATE projects SET settings_json = ? WHERE id = ?').run(JSON.stringify(spec ? { ...rest, styleSpec: spec } : rest), id);
    return { style: spec, note: 'Applies to drawings made from now on. Existing and approved scenes are not changed.' };
  });
  // how close each scene's colours are to the project palette, before the person approves it
  app.get('/artifacts/:id/style-check', async (req) => {
    const a = studio.engine.get((req.params as { id: string }).id);
    if (a.kind !== 'storyboard') throw new EngineError('VALIDATION', 'Not a storyboard');
    const spec = (studio.engine.getProject(a.project_id).settings as { styleSpec?: StyleSpec }).styleSpec;
    const content = studio.engine.getContent(a.id) as { scenes?: { scene_id?: string; title?: string; visual_style?: string }[] } | null;
    const animated = studio.animation.list(a.id) as ({ svg?: string } | null)[];
    const sketches = studio.sketches.list(a.id) as ({ asset_id?: string } | null)[];
    const scenes = [];
    for (const [i, sc] of (content?.scenes ?? []).entries()) {
      let used: { colour: string; count: number }[] | null = null;
      if (animated[i]?.svg) used = svgColours(animated[i]!.svg!);
      else if (sketches[i]?.asset_id) {
        try {
          const asset = studio.assets.get(sketches[i]!.asset_id!);
          const raw = execFileSync(ffmpegBinary(studio.config.ffprobePath), ['-v', 'error', '-i', join(studio.config.root, asset.rel_path), '-vf', 'scale=24:24:flags=area', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 20 });
          used = pixelColours(raw);
        } catch { used = null; }
      }
      const r = used ? checkAgainstSpec(used, spec, sc.visual_style) : { checked: false, palette_match: null, off_palette: [], findings: [] };
      scenes.push({ index: i, scene_id: sc.scene_id, title: sc.title, has_picture: !!used, ...r });
    }
    return { has_spec: !!spec, locked: !!spec?.locked, scenes };
  });
  app.get('/ai/assignments', async () => ({
    profile: config.aiProfile ?? 'balanced',
    profiles: Object.entries(PROFILE_INFO).map(([id, v]) => ({ id, ...v, stages: AI_STAGES.map((stage) => ({ stage, ...profileRecommendation(id, stage) })) })),
    stages: studio.assignments(),
    discovery: (() => { const p = llm?.active(); return { provider: p?.id ?? null, can_list_models: !!p && 'listModels' in p && !p.catalogOnly, note: !p ? 'No provider selected.' : 'listModels' in p && !p.catalogOnly ? 'This provider can list its available models.' : `${p.name} does not offer a model list this app can read, so there is no verified catalogue: type the model name the provider accepts, or leave it blank to use the provider's own default. Exact versions are therefore not discovered.` }; })(),
    notes: ['Reasoning effort is sent only to providers that support it (Claude Code does); the others ignore it.', 'Models are never recommended here: the app has no verified cost or quality data for them. Set a model per stage yourself, or leave it to the provider’s own default.'],
  }));
  // Is each explicitly chosen model still offered by the provider? Only providers that can list models can answer; others say so.
  app.get('/ai/assignments/check', async () => {
    const p = llm?.active();
    const listed = p && !p.catalogOnly && 'listModels' in p && typeof p.listModels === 'function' ? new Set((await p.listModels().catch(() => [])).map((m: { id: string }) => m.id)) : null;
    return { provider: p?.id ?? null, can_check: !!listed && listed.size > 0, stages: studio.assignments().filter((a) => a.model).map((a) => ({ stage: a.stage, model: a.model, status: !listed || !listed.size ? 'unchecked' : listed.has(a.model!) ? 'available' : 'not offered by the provider now', warning: listed && listed.size && !listed.has(a.model!) ? `"${a.model}" is not in ${p!.id}'s current model list. It may have been renamed, retired or deprecated; nothing will be switched for you.` : null })) };
  });
  app.get('/ai/benchmark', async (req) => benchmarkReport(studio, { project_id: (req.query as { project_id?: string }).project_id || undefined }));
  app.post('/ai/compare', async (req) => {
    const b = body(req);
    return compareSettings(studio, { candidates: (b.candidates as never) ?? [], confirm: b.confirm, project_id: typeof b.project_id === 'string' ? b.project_id : undefined });
  });
  app.get('/ai/usage', async (req) => summarizeUsage(studio.engine, { project_id: (req.query as { project_id?: string }).project_id || undefined, stage: (req.query as { stage?: string }).stage || undefined }));
  app.get('/artifacts/:id/impact', async (req) => ({ dependents: artifactImpact(studio.engine, (req.params as { id: string }).id) }));
  app.get('/artifacts/:id/timeline-findings', async (req) => {
    const a = studio.engine.get((req.params as { id: string }).id);
    if (a.kind !== 'composition') throw new EngineError('VALIDATION', 'Not a composition');
    const content = studio.engine.getContent(a.id) as Timeline | null;
    if (!content || content.version !== 1) return { has_timeline: false, findings: [] };
    return { has_timeline: true, findings: inspectTimeline(content) };
  });
  app.post('/artifacts/:id/build-timeline', async (req) => studio.buildComposition((req.params as { id: string }).id, { reopen: body(req).reopen === true, effects: typeof body(req).effects === 'string' ? (body(req).effects as string) : undefined, look: body(req).look }));
  app.put('/artifacts/:id/scenes/:sceneId/override', async (req) => {
    const { id, sceneId } = req.params as { id: string; sceneId: string };
    const b = body(req);
    return studio.setSceneOverride(id, sceneId, { crop: b.crop, caption_y_pct: b.caption_y_pct, camera: b.camera, transition: b.transition, look: b.look }, { reopen: b.reopen === true });
  });
  app.get('/cinematic/options', async () => ({ ...cinematicOptions(), direction: cinematicChoices() }));
  app.put('/projects/:id/cinematic', async (req) => studio.setCinematic((req.params as { id: string }).id, body(req)));
  app.post('/artifacts/:id/apply-directions', async (req) => studio.applyDirections((req.params as { id: string }).id, { reopen: body(req).reopen === true }));
  app.get('/artifacts/:id/directions', async (req) => studio.render.directions((req.params as { id: string }).id));
  app.get('/artifacts/:id/scenes/:sceneId/preview', async (req, reply) => {
    const { id, sceneId } = req.params as { id: string; sceneId: string };
    return reply.type('video/mp4').send(await studio.render.previewScene(id, sceneId, (req.query as { captions?: string }).captions !== 'false'));
  });
  app.post('/artifacts/:id/copy-direction', async (req) => studio.copyDirection((req.params as { id: string }).id, { reopen: body(req).reopen === true }));
  app.put('/artifacts/:id/override-all', async (req) => {
    const b = body(req);
    return studio.setCompositionOverride((req.params as { id: string }).id, { camera: b.camera, transition: b.transition, look: b.look }, { reopen: b.reopen === true });
  });
  app.get('/artifacts/:id/preview-frame', async (req, reply) => {
    const q = req.query as { t?: string; captions?: string; quality?: string };
    return reply.type('image/png').send(await studio.render.previewFrame((req.params as { id: string }).id, Number(q.t ?? 0), q.captions !== 'false', q.quality === 'proxy'));
  });
  app.post('/artifacts/:id/render', async (req, reply) => {
    const b = body(req);
    const variants = Array.isArray(b.variants) && b.variants.length ? b.variants : ['captioned', 'clean'];
    return reply.status(201).send(await studio.renderComposition((req.params as { id: string }).id, variants, { reopen: b.reopen === true }));
  });
  app.get('/projects/:id/renders', async (req) => studio.render.listRenders((req.params as { id: string }).id, req.query as { lang?: string; format?: string }));
  // every finished video across all projects, newest first, for the Asset Library
  app.get('/renders', async () => {
    const names = new Map(engine.listProjects().map((p) => [p.id, p.name]));
    return engine.listProjects().flatMap((p) => studio.render.listRenders(p.id)).map((r) => ({ ...r, project_name: names.get(r.project_id) ?? null })).sort((a, b) => (a.id < b.id ? 1 : -1));
  });
  // Quality check as a background job (cancellable, one at a time per render); the result is stored with the render.
  app.post('/renders/:id/qc', async (req, reply) => {
    const r = studio.render.getRender((req.params as { id: string }).id);
    if (!existsSync(join(studio.config.root, r.rel_path))) throw new EngineError('NOT_FOUND', 'The rendered file is missing from disk. Render it again.');
    const active = studio.engine.db.prepare("SELECT id FROM jobs WHERE kind = 'qc_render' AND state IN ('queued','running') AND params_json LIKE ?").get(`%"renderId":"${r.id}"%`) as { id: string } | undefined;
    if (active) return reply.status(202).send(studio.jobs.get(active.id));
    return reply.status(202).send(studio.jobs.enqueue('qc_render', { projectId: r.project_id, params: { renderId: r.id } }));
  });
  app.get('/renders/:id/qc', async (req) => ({ report: studio.render.getQc((req.params as { id: string }).id) }));
  app.get('/renders/:id/file', async (req, reply) => {
    const r = studio.render.getRender((req.params as { id: string }).id);
    return reply.type('video/mp4').send(createReadStream(join(studio.config.root, r.rel_path)));
  });

}
