import { repairGenerated } from '../local-repair.ts';
import type { TextLLMProvider } from '../providers/llm/types.ts';
import { specText } from '../style-spec.ts';
import type { StyleSpec } from '../style-spec.ts';
import { requireBudget } from '../ai-budget.ts';
import { professionalIllustrationGuidance } from '../animation/generate.ts';
// Storyboard sketch frames: Claude (with no tools) draws one vector illustration per scene. The vector file is untrusted
// model output, so it is checked against an allow-list before it is turned into a PNG and recorded as an asset.
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { rasterizeSvg } from '../animation/safe-raster.ts';
import { SaxesParser } from 'saxes';
import { join } from 'node:path';
import { EngineError } from '../engine.ts';
import { fingerprint } from '../dependencies.ts';
import { ffmpegBinary, run, sha256File } from '../media.ts';
import { rasterCommands } from '../platform.ts';
import type { Studio } from '../services.ts';
import type { JobCtx } from '../jobs.ts';
import { ulid } from '../../../shared/src/index.ts';
import type { Scene, StoryboardContent } from '../studios/storyboard.ts';
import { profileFor } from '../studios/storyboard.ts';
import { STYLES } from '../render/styles.ts';

export const FRAME: Record<string, { w: number; h: number }> = { vertical_9x16: { w: 1080, h: 1920 }, horizontal_16x9: { w: 1920, h: 1080 }, square_1x1: { w: 1080, h: 1080 } };
const MAX_SVG = 600_000; // detailed artwork is large; still bounded so a runaway answer cannot fill the disk
// Technical safety, not art direction: only inert drawing elements may appear. Nothing here can run code, load a file or
// reach the network (no script, style, image, feImage, foreignObject, animate, a). Text and richer filters are drawing
// features and are allowed; any href must still point inside the drawing (checked below).
const SHAPES = ['svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'defs', 'use', 'symbol', 'marker', 'title', 'desc'];
const PAINT = ['lineargradient', 'radialgradient', 'stop', 'clippath', 'mask', 'pattern'];
const TEXT = ['text', 'tspan', 'textpath'];
const FILTERS = [
  'filter', 'fegaussianblur', 'feoffset', 'femerge', 'femergenode', 'feblend', 'fecolormatrix', 'feflood', 'fecomposite', 'feturbulence',
  'fedisplacementmap', 'fedropshadow', 'fecomponenttransfer', 'fefuncr', 'fefuncg', 'fefuncb', 'fefunca', 'femorphology', 'fetile',
  'fespecularlighting', 'fediffuselighting', 'fedistantlight', 'fepointlight', 'fespotlight',
];
const TAGS = new Set([...SHAPES, ...PAINT, ...TEXT, ...FILTERS]);

const bad = (m: string) => new EngineError('PROVIDER_ERROR', m);

/** Pull the drawing out of an answer and refuse anything that could run code, load a file or reach the network. */
export function checkSvg(answer: string, size: { w: number; h: number }): string {
  const start = answer.indexOf('<svg');
  const end = answer.lastIndexOf('</svg>');
  if (start < 0 || end < start) throw bad('The answer did not contain a complete drawing');
  const svg = answer.slice(start, end + 6);
  if (svg.length > MAX_SVG) throw bad('The drawing is too large');
  if (/<!|<\?/.test(svg.replace(/<!--[\s\S]*?-->/g, ''))) throw bad('The drawing contains declarations that are not allowed');
  const body = svg.replace(/<!--[\s\S]*?-->/g, '');
  if (/&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);)/i.test(body)) throw bad('The drawing contains an unknown entity');
  for (const m of body.matchAll(/<\s*\/?\s*([^\s/>]+)/g)) if (!TAGS.has(m[1].toLowerCase())) throw bad(`The drawing uses "${m[1].slice(0, 30)}", which is not allowed`);
  for (const m of body.matchAll(/([^\s=<>"'/]+)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/g)) {
    const name = m[1].toLowerCase();
    const value = m[2].replace(/^["']|["']$/g, '').trim();
    if (name.startsWith('on')) throw bad('The drawing contains a script handler');
    if (name.endsWith('href') && !value.startsWith('#')) throw bad('The drawing links to something outside itself');
    if (name !== 'xmlns' && !name.startsWith('xmlns:') && /(javascript:|data:|https?:|file:|@import|\\)/i.test(value)) throw bad('The drawing refers to something outside itself');
    for (const u of value.matchAll(/url\s*\(\s*["']?\s*([^)"']*)/gi)) if (!u[1].startsWith('#')) throw bad('The drawing refers to something outside itself');
  }
  const parser = new SaxesParser();
  parser.on('error', () => { throw bad('The drawing is not well-formed SVG XML'); });
  parser.write(body).close();
  // fix the canvas size so the picture always comes out at the video's dimensions
  const open = body.slice(0, body.indexOf('>') + 1);
  const attrs = open.replace(/^<svg/, '').replace(/\/?>$/, '').replace(/\s(width|height|xmlns)\s*=\s*("[^"]*"|'[^']*')/g, '');
  const viewBox = /\sviewBox\s*=/.test(attrs) ? '' : ` viewBox="0 0 ${size.w} ${size.h}"`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size.w}" height="${size.h}"${viewBox}${attrs}>${body.slice(open.length)}`;
}

export interface SketchPromptOptions {
  size: { w: number; h: number };
  category?: string;
  number: number;
  total: number;
  styleNotes?: string;
  /** Only when the project asks for it: keep the lower fifth quiet so subtitles stay readable. */
  captionSpace?: boolean;
}

/**
 * The art direction for one scene. Artistic choices (complexity, light, palette, perspective, technique, text in the
 * picture) are left to the illustrator. The few rules at the end are technical: they mirror what checkSvg accepts.
 */
export function buildSketchPrompt(scene: Scene, o: SketchPromptOptions): string {
  const { profile } = profileFor(o.category);
  const direction = scene.visual_style || profile.styles[0];
  return [
    `You are a professional 2D illustrator and art director. Create the key illustration for scene ${o.number} of ${o.total} of a faceless video, as one finished SVG, ${o.size.w}x${o.size.h}.`,
    '',
    `Art direction for this scene: ${direction}.${o.styleNotes ? ` Overall project style: ${o.styleNotes}.` : ''}`,
    'Treat the direction as a starting point and interpret the scene yourself. Choose what suits it: how detailed it should be, the technique (painterly, inked, cel-shaded, textured, graphic), the lighting direction and mood, the colour palette, the camera angle and perspective, where the characters stand and what the background holds. Different scenes should not look like the same template.',
    '',
    'Aim for the finish of a professional illustration:',
    '- Characters with believable anatomy and proportions, natural poses, detailed hair, clothing, hands and faces with readable expressions.',
    '- A rich, deliberate colour palette; shading with gradients, highlights, rim light, soft and cast shadows, atmosphere and light effects (blurs, glows, grain, texture) where they help.',
    '- Depth and a clear visual hierarchy: foreground, midground and background, with environmental detail that tells the story.',
    '- Cinematic composition: the eye should land on the subject, and the frame should say what is happening.',
    professionalIllustrationGuidance(undefined, true),
    '- Signs, labels, writing or other lettering are welcome when the scene would really contain them.',
    '',
    'Scene to draw:',
    scene.visual_description,
    ...lookNotes(scene),
    ...(o.captionSpace ? ['', 'Subtitles will be laid over the bottom fifth of this frame, so keep that area calm and free of important detail.'] : []),
    '',
    'Technical format (the file is checked before it is used):',
    `- Start with <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${o.size.w} ${o.size.h}"> and fill the whole canvas.`,
    '- Allowed elements: svg, g, path, rect, circle, ellipse, line, polyline, polygon, defs, use, symbol, marker, title, desc, text, tspan, textPath, linearGradient, radialGradient, stop, clipPath, mask, pattern, and filter with its fe* primitives (blur, offset, merge, blend, colour matrix, component transfer, composite, flood, morphology, turbulence, displacement map, drop shadow, lighting).',
    '- Style with presentation attributes or style="" attributes. No <style> blocks, CSS classes, scripts, event handlers, animation, images, foreignObject or links. Every href and url() must point to an id inside this drawing.',
    '- For text use common font stacks such as Georgia, serif / Arial, sans-serif / Impact, sans-serif.',
    '- Define repeated shapes once in defs and reuse them. Aim for roughly 40 to 250 kilobytes of SVG; spend the detail where the eye goes.',
    '- Answer with the SVG only.',
  ].join('\n');
}

/** The scene's visual direction, when it has one. Colour grade and effects are added later by the renderer. */
function lookNotes(scene: Scene): string[] {
  const l = scene.look;
  if (!l) return [];
  const style = l.style && l.style !== 'none' ? STYLES[l.style] : undefined;
  const lines = [
    style && `Visual style: ${style.label}. ${style.summary}${style.guidance ? ` ${style.guidance}` : ''}`,
    ...(['shot', 'composition', 'lighting', 'color', 'atmosphere'] as const).map((k) => l[k] && `${k[0].toUpperCase()}${k.slice(1)}: ${l[k]}`),
  ].filter((x): x is string => !!x);
  return lines.length ? ['', 'Visual direction for this scene (draw the picture itself; do not add film grain, vignettes or fog layers, which are added later):', ...lines] : [];
}

/** Turn the checked drawing into a PNG with whatever this computer has (see rasterCommands). */
export async function rasterize(svgPath: string, pngPath: string, ffmpeg: string, o: { timeout?: number; signal?: AbortSignal } = {}) {
  const errors: string[] = [];
  if (o.signal?.aborted) throw new EngineError('CANCELLED', 'Cancelled');
  try {
    const drawing = await readFile(svgPath);
    const rendered = await rasterizeSvg(drawing, { signal: o.signal });
    if (o.signal?.aborted) throw new EngineError('CANCELLED', 'Cancelled');
    await writeFile(pngPath, rendered.png);
    return;
  } catch (e) {
    if (o.signal?.aborted) throw e;
    errors.push(`SVG renderer: ${(e as Error).message.slice(0, 160)}`);
  }
  for (const c of rasterCommands(svgPath, pngPath, ffmpeg)) {
    try {
      if (o.signal?.aborted) throw new EngineError('CANCELLED', 'Cancelled');
      await run(c.bin, c.args, { timeout: o.timeout ?? 60_000, signal: o.signal });
      if (existsSync(pngPath)) return;
    } catch (e) {
      if (o.signal?.aborted || (e as EngineError).code === 'CANCELLED') throw e;
      errors.push((e as Error).message.slice(0, 160));
    }
  }
  throw bad(`Could not turn the drawing into a picture. ${errors.join(' | ')}`);
}

// Exercise the same local renderer chain before spending a provider request. This is a
// capability check only; a larger or more complex drawing may still fail later.
async function verifySketchRenderer(root: string, ffmpeg: string, signal: AbortSignal) {
  const dir = join(root, 'cache', `sketch_probe_${ulid()}`);
  try {
    await mkdir(dir, { recursive: true });
    const src = join(dir, 'probe.svg');
    await writeFile(src, '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect width="32" height="32" fill="#d08040"/></svg>');
    await rasterize(src, join(dir, 'probe.png'), ffmpeg, { timeout: 5_000, signal });
  } catch (error) {
    if (signal.aborted || (error as EngineError).code === 'CANCELLED') throw error;
    throw bad(`No illustration request was sent. Local SVG-to-PNG setup check failed. ${(error as Error).message}`);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export class SketchArtist {
  s: Studio;
  constructor(studio: Studio) {
    this.s = studio;
  }

  private storyboard(storyboardId: string) {
    const a = this.s.engine.get(storyboardId);
    if (a.kind !== 'storyboard') throw new EngineError('VALIDATION', 'Not a storyboard');
    return { a, content: this.s.engine.getContent(a.id) as StoryboardContent | null };
  }

  /** What each scene currently shows. */
  list(storyboardId: string) {
    const { a, content } = this.storyboard(storyboardId);
    const arts = this.s.engine.list(a.project_id, { kind: 'scene_asset' });
    return (content?.scenes ?? []).map((scene) => {
      const art = arts.find((x) => x.scene_id === scene.scene_id);
      const c = art ? (this.s.engine.getContent(art.id) as { primary_asset_id?: string } | null) : null;
      return { scene_id: scene.scene_id!, artifact_id: art?.id ?? null, state: art?.state ?? 'not_started', asset_id: c?.primary_asset_id ?? null };
    });
  }

  /**
   * Queue drawing. `indexes` are scene positions (0-based); left out, every scene without a picture. A missing storyboard
   * is first built from the approved script.
   */
  start(storyboardId: string, o: { indexes?: unknown; reopen?: boolean; captionSpace?: boolean;workflowOverride?:import('../workflow.ts').Assignment } = {}) {
    let { a, content } = this.storyboard(storyboardId);
    this.s.creativeConfig.requireComplete(a.project_id, 'drawing scenes');
    if (!content) {
      this.s.seedStoryboard(storyboardId);
      ({ a, content } = this.storyboard(storyboardId));
    }
    const rows = this.list(storyboardId);
    let picked: number[];
    if (o.indexes === undefined) picked = rows.flatMap((r, i) => (r.asset_id ? [] : [i]));
    else {
      if (!Array.isArray(o.indexes) || !o.indexes.every((i) => Number.isInteger(i) && i >= 0 && i < rows.length)) throw new EngineError('VALIDATION', 'Unknown scene');
      picked = [...new Set(o.indexes as number[])];
    }
    if (!picked.length) throw new EngineError('VALIDATION', 'Every scene already has a picture. Redraw a single scene if you want a new one.');
    const protectedOnes = picked.filter((i) => rows[i].state === 'approved' || rows[i].asset_id && this.s.assets.get(rows[i].asset_id!).approval_status === 'approved');
    if (protectedOnes.length && !o.reopen) throw new EngineError('PROTECTED', `Scene ${protectedOnes[0] + 1} is approved; pass reopen to replace its picture`);
    const busy = this.s.engine.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE project_id = ? AND kind = 'sketch_scenes' AND state IN ('queued','running')").get(a.project_id) as { n: number };
    if (busy.n) throw new EngineError('BUSY', 'Scenes are already being drawn. Wait for that to finish or cancel it.');
    const job = this.s.jobs.enqueue('sketch_scenes', { projectId: a.project_id, artifactId: a.id, params: { ai: this.s.pinAI('storyboard',o.workflowOverride), storyboardId, sceneIds: picked.map((i) => rows[i].scene_id), reopen: o.reopen === true, targets: Object.fromEntries(picked.map(i => [rows[i].scene_id, {version: rows[i].artifact_id ? this.s.engine.get(rows[i].artifact_id!).current_version_id : null, prompt: fingerprint(this.promptFor(storyboardId,i))}])), captionSpace: typeof o.captionSpace === 'boolean' ? o.captionSpace : undefined } });
    return { job, scenes: picked.length };
  }

  async run(ctx: JobCtx) {
    const { storyboardId, sceneIds, reopen, captionSpace } = ctx.params as { storyboardId: string; sceneIds: string[]; reopen?: boolean; captionSpace?: boolean };
    const { provider: active, model, reasoning } = this.s.resolvePinnedAI(ctx.params.ai, 'storyboard');
    ctx.progress(0, 'Checking local SVG-to-PNG support before drawing.');
    await verifySketchRenderer(this.s.config.root, ffmpegBinary(this.s.config.ffprobePath), ctx.signal);
    const st = await active.healthCheck();
    if (!st.ok) throw bad(`${st.detail}. Select a working AI provider in Settings → AI Provider.`);
    let drawn = 0;
    const failed: string[] = [];
    for (const [n, sceneId] of sceneIds.entries()) {
      if (ctx.signal.aborted) throw new EngineError('CANCELLED', `Cancelled after ${drawn} picture(s)`);
      const { a, content } = this.storyboard(storyboardId);
      const index = content?.scenes.findIndex((s) => s.scene_id === sceneId) ?? -1;
      if (index < 0) continue; // removed while we were working
      ctx.progress(n / sceneIds.length, `Drawing scene ${index + 1} (${n + 1} of ${sceneIds.length}). Finished pictures are kept if you cancel.`);
      try {
        const existing = this.list(storyboardId)[index];
        const attached = this.s.jobs.checkpoints.list(ctx.job.id).some((cp) => cp.stage === `sketch:${sceneId}:attached` && cp.state === 'complete');
        if (attached) {
          const saved = await ctx.checkpoint(`sketch:${sceneId}:attached`, {sceneId}, async () => { throw new EngineError('CHECKPOINT_INVALID','Missing attachment receipt'); });
          if (!existing?.asset_id || existing.asset_id !== (saved as any).assetId || (saved as any).prompt && (saved as any).prompt !== fingerprint(this.promptFor(storyboardId,index))) throw new EngineError('STALE_CHECKPOINT','Scene or linked picture changed after its checkpoint. Restore it or start a new selective generation.');
          const asset = this.s.assets.get(existing.asset_id);
          const intact = await sha256File(this.s.assets.absPath(asset)).then(hash => hash === asset.sha256, () => false);
          if (!intact) throw new EngineError('CHECKPOINT_INVALID', 'A completed scene picture is missing or corrupt. Restore the saved asset before resuming.');
          drawn++; ctx.log(`Scene ${index + 1}: retained completed picture`); continue;
        }
        const target = ctx.params.targets?.[sceneId];
        if (target && (target.version !== (existing.artifact_id ? this.s.engine.get(existing.artifact_id).current_version_id : null) || target.prompt !== fingerprint(this.promptFor(storyboardId,index)))) throw new EngineError('STALE_CHECKPOINT','Scene changed since generation was requested. Refresh and select it again.');
        await this.draw(a.project_id, content!, index, { reopen, captionSpace, signal: ctx.signal }, active, model, ctx);
        await ctx.checkpoint(`sketch:${sceneId}:attached`, { sceneId }, async () => ({ assetId: this.list(storyboardId)[index]?.asset_id, prompt: fingerprint(this.promptFor(storyboardId,index)) }));
        drawn++;
      } catch (e) {
        if (['CANCELLED','CHECKPOINT_INVALID','STALE_CHECKPOINT','STALE'].includes((e as EngineError).code)) throw e;
        failed.push(`Scene ${index + 1}: ${(e as Error).message}`);
        ctx.log(failed[failed.length - 1], 'warn');
      }
    }
    if (failed.length) throw bad(`Drew ${drawn} of ${sceneIds.length}. ${failed.slice(0, 3).join(' | ')}`);
    return { drawn };
  }

  /** The exact art-direction prompt for one scene, so it can be copied and run in any model. */
  promptFor(storyboardId: string, index: number) {
    let { a, content } = this.storyboard(storyboardId);
    if (!content) {
      this.s.seedStoryboard(storyboardId);
      ({ a, content } = this.storyboard(storyboardId));
    }
    const scene = content?.scenes[index];
    if (!scene) throw new EngineError('VALIDATION', 'Unknown scene');
    const project = this.s.engine.getProject(a.project_id);
    const format = (project.settings.formats as string[] | undefined)?.[0] ?? 'vertical_9x16';
    const size = FRAME[format] ?? FRAME.vertical_9x16;
    const captionSpace = project.settings.reserve_caption_space === true;
    return buildSketchPrompt(scene, { size, category: project.category ?? undefined, number: index + 1, total: content!.scenes.length, styleNotes: [content!.style_notes, specText((project.settings as { styleSpec?: StyleSpec }).styleSpec), scene.scene_id ? this.s.characterText(a.project_id, scene.scene_id) : ''].filter(Boolean).join('\n'), captionSpace });
  }

  /**
   * Use a person-supplied SVG as a scene's picture: it is checked like model output, turned into a PNG and linked to the
   * scene. No model is called. Approved scenes are protected unless `reopen` is set.
   */
  async importSvg(storyboardId: string, index: number, svgText: unknown, o: { reopen?: boolean } = {}) {
    let { a, content } = this.storyboard(storyboardId);
    if (!content) {
      this.s.seedStoryboard(storyboardId);
      ({ a, content } = this.storyboard(storyboardId));
    }
    const scene = content?.scenes[index];
    if (!scene) throw new EngineError('VALIDATION', 'Unknown scene');
    if (typeof svgText !== 'string' || !svgText.trim()) throw new EngineError('VALIDATION', 'Paste an SVG to use as the picture');
    const project = this.s.engine.getProject(a.project_id);
    const format = (project.settings.formats as string[] | undefined)?.[0] ?? 'vertical_9x16';
    const size = FRAME[format] ?? FRAME.vertical_9x16;
    const svg = checkSvg(svgText, size);
    const row = this.list(storyboardId)[index];
    if (row?.state === 'approved' && !o.reopen) throw new EngineError('PROTECTED', `Scene ${index + 1} is approved; reopen it to replace its picture`);
    const asset = await this.attach(a.project_id, content!, index, svg, o, 'custom-svg');
    return { asset_id: asset.id };
  }

  /** Rasterize a checked drawing and make it the scene's picture. Shared by model drawing and pasted SVG. */
  private async attach(projectId: string, sb: StoryboardContent, index: number, svg: string, o: { reopen?: boolean; captionSpace?: boolean; signal?: AbortSignal }, provider: string) {
    const project = this.s.engine.getProject(projectId);
    const format = (project.settings.formats as string[] | undefined)?.[0] ?? 'vertical_9x16';
    const size = FRAME[format] ?? FRAME.vertical_9x16;
    const scene = sb.scenes[index];
    const initialArt = this.s.engine.list(projectId,{kind:'scene_asset'}).find(a=>a.scene_id===scene.scene_id);
    const initialBoard = this.s.engine.list(projectId,{kind:'storyboard'})[0];
    const captionSpace = o.captionSpace ?? project.settings.reserve_caption_space === true;
    const dir = join(this.s.config.root, 'cache', `sketch_${ulid()}`);
    await mkdir(dir, { recursive: true });
    try {
      const src = join(dir, 'frame.svg');
      const png = join(dir, 'frame.png');
      await writeFile(src, svg);
      await rasterize(src, png, ffmpegBinary(this.s.config.ffprobePath), { signal: o.signal });
      o.signal?.throwIfAborted();
      const storyboard = this.s.engine.list(projectId,{kind:'storyboard'})[0];
      const current = this.storyboard(storyboard.id).content;
      const currentIndex = current?.scenes.findIndex(s=>s.scene_id===scene.scene_id) ?? -1;
      if (currentIndex !== index || fingerprint(current?.scenes[index]) !== fingerprint(scene)) throw new EngineError('STALE','Scene changed while artwork was generated; completed provider output is retained for recovery.');
      const asset = await this.s.assets.importLocal(projectId, png, {
        type: 'illustration',
        name: `Sketch: scene ${index + 1}`,
        license: { type: 'ai-generated', commercial_use: 'unknown', notes: 'Storyboard sketch from your script. Check the source model or your own drawing terms before commercial use.' },
        provider,
        prompt: scene.visual_description,
        tags: ['storyboard-sketch'],
        params: { scene_id: scene.scene_id, prompt_version: 2, caption_space: captionSpace },
      });
      if (o.signal?.aborted) { await this.s.assets.remove(asset.id); o.signal.throwIfAborted(); }
      if (this.s.engine.get(initialBoard.id).current_version_id !== initialBoard.current_version_id || initialArt && this.s.engine.get(initialArt.id).current_version_id !== initialArt.current_version_id) {
        await this.s.assets.remove(asset.id);
        throw new EngineError('STALE','Scene changed before attachment. The newer content was retained.');
      }
      // Retain the already checked source. The input prompt, validation, PNG render and linkage are unchanged.
      this.s.engine.db.prepare('INSERT INTO storyboard_svg_sources(asset_id,svg,source_hash) VALUES (?,?,?)')
        .run(asset.id, svg, createHash('sha256').update(svg).digest('hex'));
      const art = this.s.engine.list(projectId, { kind: 'scene_asset' }).find((x) => x.scene_id === scene.scene_id)!;
      this.s.save(art.id, { assets: [{ asset_id: asset.id, role: 'primary' }], primary_asset_id: asset.id }, { actor: 'ai', reopen: o.reopen });
      return asset;
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async draw(projectId: string, sb: StoryboardContent, index: number, o: { reopen?: boolean; captionSpace?: boolean; signal?: AbortSignal }, active: TextLLMProvider, model: string | undefined, ctx: JobCtx) {
    const project = this.s.engine.getProject(projectId);
    const format = (project.settings.formats as string[] | undefined)?.[0] ?? 'vertical_9x16';
    const size = FRAME[format] ?? FRAME.vertical_9x16;
    const scene = sb.scenes[index];
    const captionSpace = o.captionSpace ?? project.settings.reserve_caption_space === true;
    const prompt = buildSketchPrompt(scene, { size, category: project.category ?? undefined, number: index + 1, total: sb.scenes.length, styleNotes: [sb.style_notes, specText((project.settings as { styleSpec?: StyleSpec }).styleSpec), scene.scene_id ? this.s.characterText(projectId, scene.scene_id) : ''].filter(Boolean).join('\n'), captionSpace });
    let requestId:string|undefined;
    let call = 0;
    const generate = (instructions: string) => ctx.checkpoint(`sketch:${scene.scene_id}:response:${++call}`, { provider: active.id, model: model ?? null, prompt: instructions }, () => { requireBudget(this.s.engine, 'storyboard', projectId, this.s.config.aiBudgets?.storyboard); return this.s.meter(active, { stage: 'storyboard', project_id: projectId, job_id: ctx.job.id, model, reasoning: this.s.config.aiReasoning?.storyboard }).generateText({ workflowStage:'artwork',onRequest:id=>{requestId=id;if(this.s.ai.requestsForJob(ctx.job.id,`sketch:${scene.scene_id}:`).length)this.s.ai.feedback(id,'retry');this.s.ai.recordJobRequest(ctx.job.id,id,`sketch:${scene.scene_id}:response`);}, prompt: instructions, model, reasoning: this.s.config.aiReasoning?.storyboard, signal: o.signal }); });
    let svg: string;
    try {
      const repaired=repairGenerated(await generate(prompt),'svg',text=>checkSvg(text,size));
      svg=repaired.value;if(repaired.repaired)ctx.log('Local artwork repair: '+repaired.changes.join('; '));
    } catch (error) {
      if(requestId)this.s.ai.feedback(requestId,'validation_failure');
      if ((error as Error).message !== 'The drawing is not well-formed SVG XML') throw error;
      if(!active.workflowPolicy?.allowAIRepair)throw new EngineError('AI_REPAIR_REQUIRED','Local SVG repair could not validate the output. Explicitly enable AI repair or edit/import the SVG locally.');
      svg = checkSvg(await generate(`${prompt}\n\nThe previous drawing had invalid SVG XML. Redraw it from scratch. Quote every attribute value, close every element, and use valid XML entities. Return only the complete SVG.`), size);
    }
    ctx.signal.throwIfAborted();
    svg = await ctx.checkpoint(`sketch:${scene.scene_id}:validated`, {svg: fingerprint(svg)}, async()=>checkSvg(svg,size), {validate:value=>{
      if (typeof value !== 'string') throw new EngineError('CHECKPOINT_INVALID','Saved artwork is invalid');
      return checkSvg(value,size);
    }});
    const art = this.s.engine.list(projectId,{kind:'scene_asset'}).find(a=>a.scene_id===scene.scene_id)!;
    const expected = ctx.params.targets?.[scene.scene_id!];
    if (expected && this.s.engine.get(art.id).current_version_id !== expected.version) throw new EngineError('STALE','The scene picture was edited during generation; it was retained.');
    if(requestId)this.s.ai.feedback(requestId,'validated');
    const asset=await this.attach(projectId, sb, index, svg, o, `${active.id}-sketch`);
    this.s.ai.linkOutput(`asset:${asset.id}`,this.s.ai.requestsForJob(ctx.job.id,`sketch:${scene.scene_id}:`));
  }
}
