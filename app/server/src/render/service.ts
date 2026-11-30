import type { JobCtx } from '../jobs.ts';
import { availableParallelism } from 'node:os';
import { RenderCache } from './render-cache.ts';
import { RenderScheduler } from './scheduler.ts';
import { probeEncoder, encoderCandidate,encodeWithFallback } from './encoder.ts';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { copyFile, mkdir, readFile, stat, symlink, writeFile, rm } from 'node:fs/promises';
import { filterPath, fontFullName, systemFontDirs } from '../platform.ts';
import { basename, dirname, extname, join } from 'node:path';
import { Engine, EngineError, canonical } from '../engine.ts';
import type { Asset, AssetService } from '../assets.ts';
import type { AudioService, NarrationContent } from '../audio/service.ts';
import { LOUDNESS, buildMixGraph } from '../audio/mix.ts';
import { measureLoudnorm, twoPassFilter } from '../audio/loudness.ts';
import { alignHeuristic, tokenize } from '../captions/align.ts';
import { buildAss } from '../captions/ass.ts';
import { DEFAULT_STYLE } from '../captions/track.ts';
import type { CaptionTrack } from '../captions/track.ts';
import type { AppConfig } from '../config.ts';
import { qcRender } from './qc.ts';
import type { QcReport } from './qc.ts';
import { ffmpegBinary, ffprobeBinary, run, sha256File } from '../media.ts';
import type { ScriptContent } from '../studios/script.ts';
import type { Scene, StoryboardContent } from '../studios/storyboard.ts';
import { ulid } from '../../../shared/src/index.ts';
import { parseFormat, safeZoneFor } from './formats.ts';
import { videoGraph } from './compose.ts';
import type { SceneClipSpec } from './motion.ts';
import { sceneClipArgs, sceneClipKey } from './motion.ts';
import { EFFECT_STYLES, applyEffects, impactTimes } from './effects.ts';
import type { EffectStyle } from './effects.ts';
import { isStyle } from './styles.ts';
import type { LookChoice } from './styles.ts';
import { buildTimeline, direct, timelineHash, validateTimelineShape } from './timeline.ts';
import type { AnimatedClip, BuildInput, Timeline, TimelineScene } from './timeline.ts';

export type RenderOptions = { signal?: AbortSignal; onProgress?: (pct:number,msg:string)=>void; beforeStart?:()=>void; checkpoint?:JobCtx['checkpoint']; pausePoint?:()=>void };

export interface RenderRow {
  id: string;
  project_id: string;
  lang_code: string;
  format: string;
  variant: 'captioned' | 'clean';
  rel_path: string;
  width: number;
  height: number;
  fps: number;
  duration_seconds: number;
  bytes: number;
  sha256: string;
  has_audio: number;
  timeline_hash: string;
  created_at: string;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const cpuThreads = Math.min(2, availableParallelism());
const q = filterPath; // quote a path inside an ffmpeg filter option

export class RenderService {
  engine: Engine;
  assets: AssetService;
  audio: AudioService;
  config: AppConfig;
  ffmpeg: string;
  ffprobe: string;

  readonly scheduler:RenderScheduler;
  private verifiedCache = new RenderCache();
  readonly encoderDecisions:{requested:string;actual:string;fallback:boolean;at:string}[]=[];
  private encoderSupport=new Map<string,Promise<boolean>>();
  private previewFrames = new Map<string, Buffer>();

  constructor(engine: Engine, assets: AssetService, audio: AudioService, config: AppConfig) {
    this.engine = engine;
    this.assets = assets;
    this.audio = audio;
    this.config = config;
    this.scheduler=new RenderScheduler({leaseRoot:join(config.root,'cache')});
    this.ffmpeg = ffmpegBinary(config.ffprobePath);
    this.ffprobe = ffprobeBinary(config.ffprobePath);
  }

  private cache(...p: string[]) {
    return join(this.config.root, 'cache', ...p);
  }

  // ---- fonts ----
  fontDirs(): string[] {
    return [join(this.config.root, 'templates', 'fonts'), ...(this.config.fontDirs ?? systemFontDirs())];
  }

  listFonts(): { family: string; path: string }[] {
    const out: { family: string; path: string }[] = [];
    for (const d of this.fontDirs()) {
      if (!existsSync(d)) continue;
      // macOS file names are the font names; elsewhere (ariblk.ttf) the name has to be read from the file
      for (const f of readdirSync(d, { recursive: process.platform === 'linux' }) as string[]) {
        if (!/\.(ttf|otf)$/i.test(f)) continue;
        const path = join(d, f);
        const file = basename(f, extname(f));
        out.push({ family: (process.platform === 'darwin' ? null : fontFullName(path)) ?? file, path });
      }
    }
    return out;
  }

  /** libass has no fontconfig in this FFmpeg build, so give it a directory containing exactly the face(s) needed. A missing font is an error, never a silent substitution. */
  async prepareFonts(family: string): Promise<string> {
    const want = norm(family);
    const hits = this.listFonts().filter((f) => {
      const n = norm(f.family);
      return n === want || (n.startsWith(want) && /^(bold|italic|bolditalic|regular)$/.test(n.slice(want.length)));
    });
    if (!hits.length) throw new EngineError('VALIDATION', `Caption font "${family}" was not found. Add its .ttf to templates/fonts or pick an installed font.`, { searched: this.fontDirs() });
    const dir = this.cache('fonts', want);
    await mkdir(dir, { recursive: true });
    for (const h of hits) {
      const dest = join(dir, basename(h.path));
      // Windows normally forbids links without special rights, so fall back to a copy; a failure here must be loud
      if (!existsSync(dest)) await symlink(h.path, dest).catch(() => copyFile(h.path, dest));
    }
    return dir;
  }

  // ---- gather everything a timeline needs from the database ----
  private one(projectId: string, kind: string, lang?: string) {
    return this.engine.list(projectId, { kind: kind as never, lang_code: lang })[0];
  }

  private currentSource(compId: string) {
    const comp = this.engine.get(compId);
    const sb = this.one(comp.project_id, 'storyboard');
    const sbc = sb ? (this.engine.getContent(sb.id) as StoryboardContent | null) : null;
    const audio = this.one(comp.project_id, 'audio', comp.lang_code ?? undefined);
    const caption = this.one(comp.project_id, 'caption', comp.lang_code ?? undefined);
    const scenes: Record<string, string | null> = {};
    for (const s of sbc?.scenes ?? []) scenes[s.scene_id!] = this.engine.list(comp.project_id, { kind: 'scene_asset' }).find((a) => a.scene_id === s.scene_id)?.current_version_id ?? null;
    return { comp, sb, sbc, audio, caption, source: { storyboard: sb?.current_version_id ?? null, audio: audio?.current_version_id ?? null, caption: caption?.current_version_id ?? null, scene_assets: scenes } };
  }

  private selectedMode(mode: unknown, scene: Scene): 'animated' | 'static' | undefined {
    if (mode === 'animated') return 'animated';
    if (mode === 'mixed') return scene.animation_plan?.mode;
  }

  /** Is the stored timeline still built from the current upstream versions? */
  isStale(compId: string): boolean {
    const content = this.engine.getContent(compId) as Timeline | null;
    if (!content) return true;
    const current = this.currentSource(compId);
    if (canonical(content.source) !== canonical(current.source)) return true;
    const settings = this.engine.getProject(current.comp.project_id).settings;
    const format = (settings.formats as string[] | undefined)?.[0] ?? 'vertical_9x16';
    const mode = (settings.animatedSvg as {mode?: string} | undefined)?.mode;
    const scenes = new Map(current.sbc?.scenes.map(s => [s.scene_id,s]));
    return (content.scenes ?? []).some(s => {
      if (!s.asset) return false; // readiness already reports scenes without an asset
      const scene = scenes.get(s.scene_id);
      if (!scene || !current.sb) return true;
      const selected = this.selectedMode(mode,scene);
      if ((selected === 'animated' && !s.asset.animated) || (selected === 'static' && s.asset.kind !== 'image')) return true;
      if (s.asset.kind !== 'video') return false;
      try {
        const asset = this.assets.get(s.asset.id);
        const animated = this.animatedClip(asset,current.sb.id,format,scene);
        return (!!animated && asset.approval_status !== 'approved') || canonical(animated) !== canonical(s.asset.animated);
      } catch {
        return true;
      }
    });
  }

  /** Estimated word times (proportional within each narration clip) used for scene timing before captions exist. */
  private estimatedWords(layout: ReturnType<AudioService['layout']>, script: ScriptContent) {
    const byId = new Map(script.sections.map((s) => [s.id, s]));
    return layout.chunks.flatMap((c) => {
      const words = tokenize(c.section_ids.flatMap((id) => (byId.has(id) ? [{ id, text: byId.get(id)!.text }] : [])));
      return alignHeuristic(words, c.duration, []).timings.map((t, i) => ({ section_id: words[i].section_id, start: c.start + t.start, end: c.start + t.end }));
    });
  }

  /** Word times on the narration timeline: the caption track when it exists, otherwise proportional estimates. */
  narrationWords(projectId: string, lang: string): { words: { section_id: string; start: number; end: number }[]; total: number; source: 'captions' | 'estimate' } | null {
    const audio = this.one(projectId, 'audio', lang);
    const narration = audio ? (this.engine.getContent(audio.id) as NarrationContent | null) : null;
    const scriptArt = this.one(projectId, 'script_lang', lang);
    const script = scriptArt ? (this.engine.getContent(scriptArt.id) as ScriptContent | null) : null;
    if (!narration || !script) return null;
    const layout = this.audio.layout(narration);
    const capArt = this.one(projectId, 'caption', lang);
    const track = capArt ? (this.engine.getContent(capArt.id) as CaptionTrack | null) : null;
    if (track?.words.length) return { words: track.words.map((w) => ({ section_id: w.section_id, start: w.start, end: w.end })), total: layout.total, source: 'captions' };
    return { words: this.estimatedWords(layout, script), total: layout.total, source: 'estimate' };
  }

  /** Only assets attached by Animated SVG have authored timing/camera ownership. Older attached packages
   * are accepted only when their original revision can still be proven from the project's local metadata. */
  private animatedClip(asset: Asset, storyboardId: string, format: string, scene: Scene): AnimatedClip | undefined {
    if (!asset.tags.includes('animated-svg') && asset.params.animated_svg === undefined
      && !(typeof asset.params.revision === 'string' && typeof asset.params.scene_id === 'string')) return;
    const notFresh = () => new EngineError('STALE', `The animated clip for "${scene.title}" is no longer current. Render and attach a fresh clip, or replace it with a different asset.`);
    if (asset.media_kind !== 'video' || asset.params.scene_id !== scene.scene_id || typeof asset.params.revision !== 'string') throw notFresh();
    const {scene_id: _id, order_index: _order, ...source} = scene;
    const currentFingerprint = createHash('sha256').update(JSON.stringify({format, scene: source})).digest('hex');
    const byRevision = this.engine.db.prepare('SELECT package_json FROM animated_svg_revisions WHERE storyboard_id=? AND scene_id=? AND revision=?')
      .get(storyboardId, scene.scene_id!, asset.params.revision) as {package_json: string} | undefined;
    const row = byRevision ?? this.engine.db.prepare('SELECT package_json FROM animated_svg_scenes WHERE storyboard_id=? AND scene_id=?')
      .get(storyboardId, scene.scene_id!) as {package_json: string} | undefined;
    if (!row) throw notFresh();
    const data = JSON.parse(row.package_json) as {
      revision?: string; assetId?: string; state?: string; sourceFingerprint?: string; cameraBaked?: boolean;
      duration?: number; video?: {durationSeconds?: number}; scene?: {cameraBaked?: unknown; metadata?: {cameraBaked?: unknown}};
    };
    if (data.revision !== asset.params.revision || data.assetId !== asset.id || data.state !== 'attached' || data.sourceFingerprint !== currentFingerprint) throw notFresh();
    const duration = data.video?.durationSeconds ?? data.duration;
    if (typeof duration !== 'number' || !Number.isFinite(duration) || !(duration > 0)) throw notFresh();
    // Legacy packages did not identify which stage owned the camera. Preserve their historic no-extra-camera behavior.
    const explicit = data.cameraBaked ?? data.scene?.cameraBaked ?? data.scene?.metadata?.cameraBaked;
    return {camera_baked: explicit !== false, duration_seconds: duration};
  }

  /** `effects`: a style, 'none' to clear it, or left out to keep what the timeline already has. */
  build(compId: string, effects?: string, change: Partial<Pick<Timeline, 'overrides' | 'overrides_all'>> = {}): Timeline {
    const { comp, sb, sbc, audio, caption, source } = this.currentSource(compId);
    if (comp.kind !== 'composition' || !comp.lang_code || !comp.format) throw new EngineError('VALIDATION', 'Not a composition artifact');
    if (!sbc?.scenes.length) throw new EngineError('NO_VERSION', 'The storyboard has no scenes yet');
    const narration = audio ? (this.engine.getContent(audio.id) as NarrationContent | null) : null;
    if (!narration) throw new EngineError('NO_VERSION', `No narration audio for "${comp.lang_code}" yet`);
    const layout = this.audio.layout(narration);
    const scriptArt = this.one(comp.project_id, 'script_lang', comp.lang_code);
    const script = scriptArt ? (this.engine.getContent(scriptArt.id) as ScriptContent | null) : null;
    if (!script) throw new EngineError('NO_VERSION', `No "${comp.lang_code}" script yet`);
    const track = caption ? (this.engine.getContent(caption.id) as CaptionTrack | null) : null;
    const prev = this.engine.getContent(compId) as Timeline | null;

    const assets: BuildInput['assets'] = new Map();
    const settings = this.engine.getProject(comp.project_id).settings;
    const sourceFormat = (settings.formats as string[] | undefined)?.[0] ?? 'vertical_9x16';
    const mode = (settings.animatedSvg as {mode?: string} | undefined)?.mode;
    const sceneAssets = new Map(this.engine.list(comp.project_id, {kind: 'scene_asset'}).map(a => [a.scene_id, a]));
    for (const sc of sbc.scenes) {
      const art = sceneAssets.get(sc.scene_id ?? null);
      const c = art ? (this.engine.getContent(art.id) as { primary_asset_id?: string } | null) : null;
      if (c?.primary_asset_id) {
        const a = this.assets.get(c.primary_asset_id);
        const animated = this.animatedClip(a, sb.id, sourceFormat, sc);
        const selected = this.selectedMode(mode,sc);
        if ((selected === 'animated' && !animated) || (selected === 'static' && a.media_kind !== 'image')) {
          throw new EngineError('VALIDATION', `Scene "${sc.title}" needs a ${selected === 'animated' ? 'fresh attached Animated SVG clip' : 'still image'} for its selected mode.`);
        }
        assets.set(sc.scene_id!, { id: a.id, sha256: a.sha256, rel_path: a.rel_path, kind: a.media_kind, width: a.width, height: a.height, focal: a.focal, ...(animated ? {animated} : {}) });
      }
    }
    const clipRel = (id: string) => ({ clip_id: id, rel_path: this.audio.get(id).rel_path });
    if (effects !== undefined && effects !== 'none' && !(EFFECT_STYLES as readonly string[]).includes(effects)) throw new EngineError('VALIDATION', `Unknown effect style "${effects}"`);
    // the classic effect and a video-wide cinematic style replace each other: whichever was chosen last stays
    let all = change.overrides_all ?? prev?.overrides_all;
    if (effects === 'folklore' && all?.look) { const { look: _l, ...rest } = all; all = rest; }
    const choseLook = effects === undefined && !!change.overrides_all?.look;
    const style = choseLook ? undefined : effects === undefined ? prev?.effects : effects === 'none' ? undefined : (effects as EffectStyle);
    return applyEffects(buildTimeline({
      lang: comp.lang_code,
      format: parseFormat(comp.format),
      scenes: sbc.scenes.map((s) => ({ scene_id: s.scene_id!, script_segment_id: s.script_segment_id, segment_text: s.segment_text, target_duration: s.target_duration, title: s.title, camera: s.camera, transition_in: s.transition_in, transition_settings: s.transition_settings, look: s.look, origin: s.origin, draft: s.draft })),
      assets,
      timelineWords: track?.words.length ? track.words.map((w) => ({ section_id: w.section_id, start: w.start, end: w.end })) : this.estimatedWords(layout, script),
      narration: {
        chunks: layout.chunks.map((c) => ({ clip_id: c.clip_id, rel_path: this.audio.get(c.clip_id).rel_path, start: c.start, duration: c.duration })),
        narration_total: layout.total,
        mix: narration.mix ?? {},
        music: (narration.mix?.music ?? []).map((m) => clipRel(m.clip_id)),
        ambience: (narration.mix?.ambience ?? []).map((m) => clipRel(m.clip_id)),
        sfx: (narration.mix?.sfx ?? []).map((m) => clipRel(m.clip_id)),
      },
      captionWords: track?.words ?? [],
      style: track?.style ?? DEFAULT_STYLE,
      overrides: change.overrides ?? prev?.overrides ?? {},
      overrides_all: all,
      direction_look: this.directionLook(comp.project_id),
      source,
    }), style);
  }

  /** What each scene of a built composition will use, and which setting decided it. */
  directions(compId: string) {
    const tl = validateTimelineShape(this.engine.getContent(compId));
    const { comp, sbc } = this.currentSource(compId);
    const input = { overrides: tl.overrides, overrides_all: tl.overrides_all, direction_look: this.directionLook(comp.project_id) };
    return {
      classic: !!tl.effects,
      overrides: tl.overrides,
      overrides_all: tl.overrides_all ?? {},
      scenes: tl.scenes.map((s) => {
        const source = sbc?.scenes.find((x) => x.scene_id === s.scene_id);
        const from = source ? direct(input as never, source as never) : null;
        // the classic effect decides everything the person did not override for the scene
        const name = (field: 'camera' | 'transition' | 'look', found: string | undefined) => (tl.effects && !s.sources?.[field] ? 'classic' : found ?? 'default');
        return {
          scene_id: s.scene_id,
          index: s.index,
          title: s.title,
          camera: { value: s.camera, source: s.asset?.animated?.camera_baked ? 'animated_clip' : name('camera', from?.camera.source) },
          transition: { value: s.transition_in, source: s.index === 0 ? 'default' : name('transition', from?.transition.source) },
          look: { value: s.look ?? null, source: name('look', from?.look?.source) },
        };
      }),
    };
  }

  private directionLook(projectId: string): LookChoice | undefined {
    const style = (this.engine.getProject(projectId).settings.cinematic as { style?: string } | undefined)?.style;
    return style && isStyle(style) ? { style } : undefined;
  }

  /** A short, small video showing the scene transition and the start of its motion. */
  previewScene(compId: string, sceneId: string, withCaptions = true): Promise<Buffer> {
    return this.scheduler.run('preview', () => this.drawPreview(compId, sceneId, withCaptions));
  }

  private async drawPreview(compId: string, sceneId: string, withCaptions: boolean): Promise<Buffer> {
    const original = validateTimelineShape(this.engine.getContent(compId));
    const tl = proxyTimeline(original);
    const k = tl.scenes.findIndex((s) => s.scene_id === sceneId);
    if (k < 0) throw new EngineError('NOT_FOUND', `Scene ${sceneId} is not in this timeline`);
    const cur = tl.scenes[k];
    const prev = tl.scenes[k - 1];
    const lead = prev ? Math.min(1.2, prev.duration) : 0;
    const seconds = lead + Math.min(2.5, cur.duration);
    const inputs: string[] = [];
    const hashes: string[] = [];
    if (prev) {
      const clip = await this.ensureSceneClip(tl, prev);
      hashes.push(clip.hash);
      const length = prev.duration + this.preroll(tl, prev);
      inputs.push('-ss', Math.max(0, length - lead).toFixed(3), '-i', clip.path);
    }
    const clip = await this.ensureSceneClip(tl, cur);
    hashes.push(clip.hash);
    inputs.push('-i', clip.path);
    // clip paths are content hashes, so the same pictures, settings and transition give the same preview
    const pair: Timeline = prev ? { ...tl, scenes: [{ ...prev, start: 0 }, { ...cur, start: lead }] } : { ...tl, scenes: [{ ...cur, start: 0 }] };
    const graph = videoGraph(pair);
    // Captions are laid out in proxy coordinates. The preview starts `lead` seconds before this scene.
    // Only this scene's own captions are shown, so moving another scene's captions leaves this preview as it is.
    const picture: string[] = [];
    if (withCaptions && tl.captions.enabled) {
      const words = tl.captions.words.filter((w) => w.start >= cur.start - 0.05 && w.start < cur.start + cur.duration - 0.05);
      const placement = tl.captions.placement.filter((p) => Math.abs(p.from - cur.start) < 0.001);
      const ass = await this.assFile({ ...tl, captions: { ...tl.captions, words, placement } }, cur.start - lead);
      picture.push(`ass=filename=${q(ass.path)}:fontsdir=${q(ass.fontsDir)}`);
    }
    picture.push('format=yuv420p');
    const args = [...inputs, '-filter_complex', [...graph.filters, `[${graph.out}]${picture.join(',')}[v]`].join(';'), '-map', '[v]', '-t', seconds.toFixed(3), '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-movflags', '+faststart'];
    const out = this.cache('preview', `scene_${createHash('sha256').update(JSON.stringify({args,hashes})).digest('hex').slice(0, 32)}.mp4`);
    await this.verifiedCache.ensure(out, (tmp,sharedSignal) => this.runVideo([...args, tmp],180_000,sharedSignal));
    return readFile(out);
  }

  /** The extra frames a scene clip starts with, which its incoming transition plays over. */
  private preroll(tl: Timeline, s: TimelineScene) {
    return s.index === 0 ? 0 : s.transition_in.duration > 0 ? s.transition_in.duration : 1 / tl.format.fps;
  }

  // ---- rendering ----
  private async ensureSceneClip(tl: Timeline, s: TimelineScene, signal?: AbortSignal): Promise<{ path: string; cached: boolean; hash: string }> {
    if (!s.asset) throw new EngineError('RENDER_INPUT', `Scene "${s.title}" has no asset`);
    const src = join(this.config.root, s.asset.rel_path);
    if (!existsSync(src)) throw new EngineError('RENDER_INPUT', `Asset file for scene "${s.title}" is missing`);
    const source = await this.verifiedCache.fingerprint(src).catch(() => null);
    if (!source || source.hash !== s.asset.sha256) throw new EngineError('RENDER_INPUT', `Asset file for scene "${s.title}" differs from its approved source. Restore or reimport it.`);
    const tIn = this.preroll(tl, s);
    const spec: SceneClipSpec = {
      asset: { path: src, kind: s.asset.kind, width: s.asset.width, height: s.asset.height, sha256: s.asset.sha256, ...(s.asset.animated ? {animated:s.asset.animated} : {}) },
      focal: s.focal,
      camera: s.asset.animated?.camera_baked ? {movement:'static'} : s.camera,
      crop: tl.overrides[s.scene_id]?.crop,
      duration: s.duration + tIn,
      width: tl.format.width,
      height: tl.format.height,
      fps: tl.format.fps,
      ...(tl.effects ? { effects: tl.effects, ...(s.index === tl.scenes.length - 1 ? { glitch: true } : {}) } : {}),
      // A camera owned by the animation cannot be replaced by a composition style or override.
      ...(tl.effects && s.sources?.camera ? { hold: true } : {}),
      ...(s.look ? { look: s.look } : {}),
    };
    const out = this.cache('scene_clips', `${sceneClipKey(spec)}.mp4`);
    return this.verifiedCache.ensure(out, (tmp,sharedSignal) => this.runVideo(sceneClipArgs(spec,tmp,cpuThreads),300_000,sharedSignal), signal);
  }

  private async ensureMix(tl: Timeline, signal?: AbortSignal): Promise<string> {
    const abs = (rel: string) => join(this.config.root, rel);
    const byId = (list: { clip_id: string; rel_path: string }[], id: string) => abs(list.find((x) => x.clip_id === id)!.rel_path);
    // generated here, so the project's own audio and licences are untouched
    const fx = tl.effects || tl.look?.ambience || tl.scenes.some((s) => s.transition_in.sound) ? await this.effectSounds(tl, signal) : [];
    const mixArgs = () => ({
      narration: tl.audio.chunks.map((c) => ({ path: abs(c.rel_path), start: c.start })),
      music: (tl.audio.mix.music ?? []).map((m) => ({ path: byId(tl.audio.music, m.clip_id), spec: m })),
      ambience: (tl.audio.mix.ambience ?? []).map((m) => ({ path: byId(tl.audio.ambience ?? [], m.clip_id), spec: m })),
      sfx: [...(tl.audio.mix.sfx ?? []).map((m) => ({ path: byId(tl.audio.sfx, m.clip_id), spec: m })), ...fx],
      spec: tl.audio.mix,
      duration: tl.duration,
    });
    const target = tl.audio.mix.loudness?.target_lufs ?? LOUDNESS.defaultTarget;
    // two-pass loudness: render the mix without normalization, measure it, then apply the exact gain
    let secondPass: string | undefined;
    if (tl.audio.mix.loudness?.enabled && tl.audio.mix.loudness.two_pass) {
      const dryGraph = buildMixGraph(mixArgs());
      for (const p of dryGraph.inputs) if (!existsSync(p)) throw new EngineError('RENDER_INPUT', 'An audio file used by this composition is missing');
      const dryInputs: string[] = [];
      for (const path of dryGraph.inputs) dryInputs.push((await this.verifiedCache.fingerprint(path)).hash);
      const dryOut = this.cache('mix', `${createHash('sha256').update(JSON.stringify({ dry: dryGraph.filter, inputs: dryInputs })).digest('hex').slice(0, 32)}.wav`);
      await this.verifiedCache.ensure(dryOut, tmp => this.runVideo([...dryGraph.inputs.flatMap(p => ['-i', p]), '-filter_complex', dryGraph.filter, '-map', dryGraph.out, '-ar', '44100', '-ac', '2', '-c:a', 'pcm_s16le', tmp], 300_000, signal), signal);
      secondPass = twoPassFilter(await measureLoudnorm(this.ffmpeg, dryOut, target, signal), target);
    }
    const graph = buildMixGraph({ ...mixArgs(), secondPass });
    for (const p of graph.inputs) if (!existsSync(p)) throw new EngineError('RENDER_INPUT', 'An audio file used by this composition is missing');
    const inputs: string[] = [];
    for (const path of graph.inputs) inputs.push((await this.verifiedCache.fingerprint(path)).hash);
    const key = createHash('sha256').update(JSON.stringify({ filter: graph.filter, inputs })).digest('hex').slice(0, 32);
    const out = this.cache('mix', `${key}.wav`);
    await this.verifiedCache.ensure(out, (tmp,sharedSignal) => this.runVideo([...graph.inputs.flatMap(p => ['-i', p]), '-filter_complex', graph.filter, '-map', graph.out, '-ar', '44100', '-ac', '2', '-c:a','pcm_s16le',tmp],300_000,sharedSignal), signal);
    return out;
  }

  /** A low impact "hit" on a few cuts and, when no music was chosen, a quiet drone bed under the voice. */
  private async effectSounds(tl: Timeline, signal?: AbortSignal) {
    const make = async (name: string, args: string[]) => {
      const out = this.cache('effects', name);
      await this.verifiedCache.ensure(out, (temp,sharedSignal) => this.runVideo([...args,'-ar','44100','-ac','2','-c:a','pcm_s16le',temp],120_000,sharedSignal), signal);
      return out;
    };
    const hit = await make('hit_v1.wav', ['-f', 'lavfi', '-i', 'sine=frequency=52:duration=0.6', '-f', 'lavfi', '-i', 'anoisesrc=color=brown:amplitude=0.9:duration=0.18:seed=7', '-filter_complex', '[0:a]volume=3,afade=t=out:st=0.03:d=0.57:curve=exp[a];[1:a]afade=t=out:st=0.01:d=0.17[b];[a][b]amix=inputs=2:normalize=0:duration=longest']);
    const sounds = (tl.effects ? impactTimes(tl) : []).map((at) => ({ path: hit, spec: { clip_id: 'effect-hit', at, gain_db: -7 } }));
    // sounds the person (or the script direction) attached to single transitions
    for (const s of tl.scenes) {
      const { sound, duration } = s.transition_in;
      if (!sound || s.index === 0) continue;
      const at = Math.max(0, Math.round((s.start - Math.max(duration, 0.2)) * 1000) / 1000);
      if (sound === 'impact') sounds.push({ path: hit, spec: { clip_id: 'effect-hit', at: s.start, gain_db: -8 } });
      else {
        const whoosh = await make('whoosh_v1.wav', ['-f', 'lavfi', '-i', 'anoisesrc=color=pink:amplitude=0.8:duration=0.55:seed=5', '-af', 'highpass=f=300,lowpass=f=3500,afade=t=in:d=0.3:curve=qsin,afade=t=out:st=0.3:d=0.25']);
        sounds.push({ path: whoosh, spec: { clip_id: 'effect-whoosh', at, gain_db: -12 } });
      }
    }
    // generated beds only where the person has not chosen music
    const bed = (tl.audio.mix.music ?? []).length ? '' : tl.effects ? 'drone' : tl.look?.ambience ?? '';
    const seconds = Math.ceil(tl.duration);
    if (bed.includes('wind')) {
      const wind = await make(`wind_v1_${seconds}.wav`, ['-f', 'lavfi', '-i', `anoisesrc=color=pink:amplitude=0.7:duration=${seconds}:seed=23`, '-af', `highpass=f=120,lowpass=f=620,tremolo=f=0.13:d=0.75,afade=t=in:d=1.5,afade=t=out:st=${Math.max(0, seconds - 1.5)}:d=1.5`]);
      sounds.push({ path: wind, spec: { clip_id: 'effect-wind', at: 0, gain_db: -22 } });
    }
    if (bed.includes('drone')) {
      const drone = await make(`drone_v1_${seconds}.wav`, ['-f', 'lavfi', '-i', `sine=frequency=55:duration=${seconds}`, '-f', 'lavfi', '-i', `anoisesrc=color=brown:amplitude=0.6:duration=${seconds}:seed=11`, '-filter_complex', `[0:a]volume=0.6,tremolo=f=0.2:d=0.6[a];[1:a]lowpass=f=160[b];[a][b]amix=inputs=2:normalize=0:duration=longest,afade=t=in:d=1.5,afade=t=out:st=${Math.max(0, seconds - 1.5)}:d=1.5`]);
      sounds.push({ path: drone, spec: { clip_id: 'effect-drone', at: 0, gain_db: -20 } });
    }
    return sounds;
  }

  private async assFile(tl: Timeline, offset = 0): Promise<{ path: string; fontsDir: string }> {
    const fmt = { ...parseFormat(tl.format.id, { fps: tl.format.fps, bitrate: tl.format.bitrate }), width: tl.format.width, height: tl.format.height };
    const text = buildAss({ words: tl.captions.words, style: tl.captions.style, format: fmt, zone: safeZoneFor(fmt), placement: tl.captions.placement, offset, mode: tl.captions.mode });
    const path = this.cache('ass', `${createHash('sha256').update(text).digest('hex').slice(0, 24)}.ass`);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text, 'utf8');
    return { path, fontsDir: await this.prepareFonts(tl.captions.style.font_family) };
  }

  private async runVideo(args: string[], timeout: number, signal?: AbortSignal) {
    await run(this.ffmpeg, ['-hide_banner', '-nostats', '-y', '-filter_threads', String(cpuThreads), '-filter_complex_threads', String(cpuThreads), ...args], { timeout, signal });
  }

  private async compose(tl: Timeline, clips: string[], mix: string, variant: 'captioned' | 'clean', out: string, signal?: AbortSignal) {
    const { fps } = tl.format;
    const graph = videoGraph(tl);
    const filters = graph.filters;
    let last = graph.out;
    if (variant === 'captioned' && tl.captions.enabled) {
      const ass = await this.assFile(tl);
      filters.push(`[${last}]ass=filename=${q(ass.path)}:fontsdir=${q(ass.fontsDir)}[cap]`);
      last = 'cap';
    }
    filters.push(`[${last}]format=yuv420p[vout]`);
    // film grain costs a lot of bits: cap the rate so an effects render stays a normal upload size
    const rate = tl.format.bitrate ? ['-b:v', tl.format.bitrate] : tl.effects ? ['-crf', '23', '-maxrate', '12M', '-bufsize', '24M'] : ['-crf', '20'];
    const candidate=encoderCandidate();
    const probe=()=>{
      if(!candidate)return Promise.resolve(false);
      const key=this.ffmpeg+':'+candidate;
      if(!this.encoderSupport.has(key))this.encoderSupport.set(key,probeEncoder(this.ffmpeg,candidate));
      return this.encoderSupport.get(key)!;
    };
    const inputs = [...clips.flatMap(c => ['-i', c]), '-i', mix, '-filter_complex', filters.join(';'), '-map', '[vout]', '-map', `${clips.length}:a`, '-t', tl.duration.toFixed(3)];
    const output = ['-pix_fmt', 'yuv420p', '-r', String(fps), '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', out];
    await encodeWithFallback({candidate,probe,signal,onChoice:(actual,fallback)=>{this.encoderDecisions.push({requested:candidate??'libx264',actual,fallback,at:new Date().toISOString()});if(this.encoderDecisions.length>20)this.encoderDecisions.shift();},
      hardware:async()=>{await this.runVideo([...inputs,'-c:v',candidate!,'-b:v',tl.format.bitrate??'8M',...output],900_000,signal);await this.verify(out,tl,signal);},
      discard:async()=>{if(candidate)this.encoderSupport.set(this.ffmpeg+':'+candidate,Promise.resolve(false));await rm(out,{force:true});},
      cpu:()=>this.runVideo([...inputs,'-c:v','libx264','-threads',String(cpuThreads),'-preset','medium',...rate,...output],900_000,signal),
    });

  }

  /** Never report success unless the output is real: ffprobe must see the expected streams, size and duration. */
  private async verify(file: string, tl: Timeline, signal?: AbortSignal) {
    const bytes = (await stat(file).catch(() => null))?.size ?? 0;
    if (bytes <= 0) throw new EngineError('RENDER_VERIFY', 'Render produced an empty file');
    const { stdout } = await run(this.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { timeout: 60_000, signal });
    const j = JSON.parse(stdout) as { streams: { codec_type: string; codec_name: string; width?: number; height?: number }[]; format: { duration: string } };
    const v = j.streams.find((s) => s.codec_type === 'video');
    const a = j.streams.find((s) => s.codec_type === 'audio');
    const duration = Number(j.format.duration);
    const problems: string[] = [];
    if (!v || v.codec_name !== 'h264') problems.push('video is not H.264');
    if (v && (v.width !== tl.format.width || v.height !== tl.format.height)) problems.push(`size is ${v.width}x${v.height}, expected ${tl.format.width}x${tl.format.height}`);
    if (!a || a.codec_name !== 'aac') problems.push('audio is missing or not AAC');
    if (!(Math.abs(duration - tl.duration) <= 0.25)) problems.push(`duration ${duration.toFixed(2)}s, expected ${tl.duration}s`);
    if (problems.length) throw new EngineError('RENDER_VERIFY', `Render failed verification: ${problems.join('; ')}`);
    return { bytes, duration, width: v!.width!, height: v!.height!, hasAudio: true };
  }

  /** Render a composition's stored timeline to verified MP4 masters. Scene clips are cached, so unchanged scenes are not re-rendered. */
  async render(compId: string, variants: ('captioned' | 'clean')[], opts: RenderOptions = {}): Promise<{ renders: RenderRow[]; scenes: { scene_id: string; cached: boolean }[] }> {
    const version = this.engine.get(compId).current_version_id;
    return this.scheduler.run('export', () => {
      if (this.engine.get(compId).current_version_id !== version) throw new EngineError('STALE', 'The timeline changed while this export was waiting. Start the render again.');
      opts.beforeStart?.();
      return this.renderTimeline(compId, variants, opts);
    }, opts.signal);
  }

  private async renderTimeline(compId: string, variants: ('captioned' | 'clean')[], opts: RenderOptions) {
    const comp = this.engine.get(compId);
    const tl = validateTimelineShape(this.engine.getContent(compId));
    if (!variants.length || !variants.every((v) => v === 'captioned' || v === 'clean')) throw new EngineError('VALIDATION', 'variants must be captioned and/or clean');
    const { signal, onProgress } = opts;
    const hash=timelineHash(tl);
    const stage=async<T>(name:string,operation:()=>Promise<T>):Promise<T>=>{
      signal?.throwIfAborted(); opts.pausePoint?.(); opts.beforeStart?.();
      const result=opts.checkpoint ? await opts.checkpoint(`render:${compId}:${name}`,{timeline:hash},operation) : await operation();
      return result;
    };
    const requireFile=async(path:string,hash:string)=>{try{if((await this.verifiedCache.fingerprint(path)).hash===hash)return;}catch{}throw new EngineError('CHECKPOINT_INVALID','A retained render output is missing or corrupt. Explicitly repair its checkpoint.');};
    const total = tl.scenes.length + 1 + variants.length;
    let done = 0;
    const tick = (msg: string) => onProgress?.(++done / total, msg);
    const mixed=await stage('mix',async()=>{const path=await this.ensureMix(tl,signal);return {path,hash:(await this.verifiedCache.fingerprint(path)).hash,cacheFiles:[path]};});
    await requireFile(mixed.path,mixed.hash);
    const mix=mixed.path;
    tick('Mixed audio');
    const sceneInfo: { scene_id: string; cached: boolean }[] = [];
    const clips: string[] = [];
    for (const s of tl.scenes) {
      const r = await stage(`scene:${s.index}`,async()=>{const clip=await this.ensureSceneClip(tl,s,signal);return {...clip,cacheFiles:[clip.path]};});
      await requireFile(r.path,r.hash);
      tick(`Scene ${s.index + 1}/${tl.scenes.length}${r.cached ? ' (cached)' : ''}`);
      clips.push(r.path);
      sceneInfo.push({ scene_id: s.scene_id, cached: r.cached });
    }
    const rows: RenderRow[] = [];
    for (const variant of [...new Set(variants)]) {
      const row=await stage(`master:${variant}`,async()=>{
        const id=ulid(),dirName=tl.format.id.replace(/[^\w-]/g,'_');
        const rel=join('projects',`proj_${comp.project_id}`,'renders',dirName,`${tl.lang}_${variant}_${id}.mp4`);
        const out=join(this.config.root,rel);await mkdir(dirname(out),{recursive:true});
        try {
          await this.compose(tl,clips,mix,variant,out,signal);
          const v=await this.verify(out,tl,signal);signal?.throwIfAborted();opts.beforeStart?.();
          const row:RenderRow={id,project_id:comp.project_id,lang_code:tl.lang,format:tl.format.id,variant,rel_path:rel,width:v.width,height:v.height,fps:tl.format.fps,duration_seconds:v.duration,bytes:v.bytes,sha256:await sha256File(out),has_audio:1,timeline_hash:hash,created_at:new Date().toISOString()};
          this.engine.db.prepare('INSERT INTO renders (id, project_id, lang_code, format, variant, rel_path, width, height, fps, duration_seconds, bytes, sha256, has_audio, timeline_hash, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(row.id,row.project_id,row.lang_code,row.format,row.variant,row.rel_path,row.width,row.height,row.fps,row.duration_seconds,row.bytes,row.sha256,row.has_audio,row.timeline_hash,row.created_at);
          return row;
        }catch(e){await rm(out,{force:true});throw e;}
      });
      const saved=this.getRender(row.id);
      if(canonical(saved)!==canonical(row)||row.project_id!==comp.project_id||row.timeline_hash!==hash||row.variant!==variant)throw new EngineError('CHECKPOINT_INVALID','Saved master does not match this render');
      await requireFile(join(this.config.root,row.rel_path),row.sha256);
      rows.push(row);tick(`${variant} master verified`);
    }
    opts.pausePoint?.();
    return { renders: rows, scenes: sceneInfo };
  }

  listRenders(projectId: string, filter: { lang?: string; format?: string } = {}): RenderRow[] {
    const where = ['project_id = ?'];
    const args: string[] = [projectId];
    if (filter.lang) (where.push('lang_code = ?'), args.push(filter.lang));
    if (filter.format) (where.push('format = ?'), args.push(filter.format));
    return this.engine.db.prepare(`SELECT * FROM renders WHERE ${where.join(' AND ')} ORDER BY id DESC`).all(...args) as unknown as RenderRow[];
  }

  /** Keep the latest quality-check result with the render it measured. */
  saveQc(renderId: string, report: QcReport, jobId?: string): void {
    this.getRender(renderId);
    this.engine.db.prepare('INSERT OR REPLACE INTO render_qc (render_id, report_json, checked_at, job_id) VALUES (?,?,?,?)').run(renderId, JSON.stringify(report), report.checked_at, jobId ?? null);
  }

  getQc(renderId: string): QcReport | null {
    this.getRender(renderId);
    const row = this.engine.db.prepare('SELECT report_json FROM render_qc WHERE render_id = ?').get(renderId) as { report_json: string } | undefined;
    return row ? (JSON.parse(row.report_json) as QcReport) : null;
  }

  /** Measure a finished render (QC-01). Reports only what the file actually contains; nothing is stored or changed. */
  async qc(renderId: string, signal?: AbortSignal): Promise<QcReport> {
    const r = this.getRender(renderId);
    const file = join(this.config.root, r.rel_path);
    if (!existsSync(file)) throw new EngineError('NOT_FOUND', 'The rendered file is missing from disk. Render it again.');
    // scene cuts from the composition's timeline, only when it still matches this render's length
    let cuts: number[] | undefined;
    try {
      const comp = this.engine.list(r.project_id, { kind: 'composition' }).find((c) => c.lang_code === r.lang_code && c.format === r.format);
      const tl = comp?.current_version_id ? (this.engine.getContent(comp.id) as { duration?: number; scenes?: { start: number }[] } | null) : null;
      if (tl?.scenes && Math.abs((tl.duration ?? 0) - r.duration_seconds) <= 0.5) cuts = tl.scenes.slice(1).map((s) => s.start);
    } catch { cuts = undefined; }
    return qcRender(file, { duration: r.duration_seconds, width: r.width, height: r.height, fps: r.fps, has_audio: !!r.has_audio, cuts }, { ffmpeg: this.ffmpeg, ffprobe: this.ffprobe }, signal);
  }

  getRender(id: string): RenderRow {
    const r = this.engine.db.prepare('SELECT * FROM renders WHERE id = ?').get(id) as unknown as RenderRow | undefined;
    if (!r) throw new EngineError('NOT_FOUND', `Render ${id} not found`);
    return r;
  }

  /** One frame at global time t with the live caption overlay, for previewing styling and safe zones. */
  previewFrame(compId: string, t: number, withCaptions = true, proxy = false): Promise<Buffer> {
    return this.scheduler.run('preview', () => this.drawPreviewFrame(compId, t, withCaptions, proxy));
  }

  private async drawPreviewFrame(compId: string, t: number, withCaptions: boolean, proxy: boolean): Promise<Buffer> {
    const original = validateTimelineShape(this.engine.getContent(compId));
    const tl = proxy ? proxyTimeline(original) : original;
    if (!(t >= 0 && t <= tl.duration)) throw new EngineError('VALIDATION', `t must be between 0 and ${tl.duration}`);
    const s = [...tl.scenes].reverse().find((x) => x.start <= t) ?? tl.scenes[0];
    const clip = await this.ensureSceneClip(tl, s);
    const local = Math.max(0, t - s.start + this.preroll(tl, s));
    const vf: string[] = [];
    if (withCaptions && tl.captions.enabled) {
      // with input seeking the frame's timestamp restarts at 0, so shift caption times by t
      const ass = await this.assFile(tl, t);
      vf.push(`ass=filename=${q(ass.path)}:fontsdir=${q(ass.fontsDir)}`);
    }
    const frameTime = Math.min(local, (Math.max(2, Math.round((s.duration + this.preroll(tl, s)) * tl.format.fps)) - 1) / tl.format.fps);
    const args = ['-ss', (Math.floor(frameTime * 1_000_000) / 1_000_000).toFixed(6), '-i', clip.path, ...(vf.length ? ['-vf', vf.join(',')] : []), '-frames:v', '1', '-threads', '1'];
    const key = createHash('sha256').update(JSON.stringify({args,clip:clip.hash})).digest('hex');
    const cached = this.previewFrames.get(key);
    if (cached) {
      this.previewFrames.delete(key);
      this.previewFrames.set(key, cached);
      return cached;
    }
    const out = this.cache('preview', `${ulid()}.tmp.png`);
    await mkdir(dirname(out), { recursive: true });
    try {
      await this.runVideo([...args, out], 60_000);
      const frame = await readFile(out);
      if (frame.length <= 1_000_000) {
        if (this.previewFrames.size >= 12) this.previewFrames.delete(this.previewFrames.keys().next().value!);
        this.previewFrames.set(key, frame);
      }
      return frame;
    } finally {
      await rm(out, { force: true });
    }
  }
}

export function proxyTimeline(timeline: Timeline): Timeline {
  const { width, height } = timeline.format;
  const scale = Math.min(1, 640 / Math.max(width, height));
  const even = (pixels: number) => Math.max(2, Math.round(pixels * scale / 2) * 2);
  return { ...timeline, format: { ...timeline.format, width: even(width), height: even(height) } };
}
