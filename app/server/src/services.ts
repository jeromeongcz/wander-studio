import { AIRuntime } from './ai-runtime.ts';
import { validateAssignment, type WorkflowSettings, type WorkflowStage } from './workflow.ts';
import { requireJobResources } from './job-resources.ts';
import { CharacterSheets } from './character-sheets.ts';
import { AI_STAGES, REASONING } from './llm-settings.ts';
import { profileReasoning } from './ai-profiles.ts';
import { createHash } from 'node:crypto';
import { redact } from './redact.ts';
import { AnimatedSvgStudio } from './animation/service.ts';
import { Engine, EngineError, canonical } from './engine.ts';
import type { Artifact } from './engine.ts';
import { ulid } from '../../shared/src/index.ts';
import type { Actor } from '../../shared/src/index.ts';
import { validateResearchShape, researchReadiness } from './studios/research.ts';
import type { ResearchContent } from './studios/research.ts';
import { validateScriptShape, scriptReadiness } from './studios/script.ts';
import type { ScriptContent } from './studios/script.ts';
import { buildAdaptationPrompt, compareScripts, detectMix, languageFitWarnings, ttsText } from './studios/locales.ts';
import type { Locale } from './studios/locales.ts';
import { validateStoryboardShape, storyboardReadiness, draftScenes, buildStoryboardPrompt, profileFor } from './studios/storyboard.ts';
import type { Scene, StoryboardContent } from './studios/storyboard.ts';
import { validateCameraOverride, validateTransitionOverride } from './render/resolve.ts';
import { validateLook } from './render/styles.ts';
import { validateCinematic } from './studios/direction.ts';
import { addScene, migrateProjectsToDirection } from './pipeline.ts';
import { recordBasis, backfillSceneBasis } from './scene-status.ts';
import { metered } from './ai-usage.ts';
import { DirectionWriter } from './research/direction-writer.ts';
import type { UsageInfo } from './ai-usage.ts';
import { validateDirectionShape, directionReadiness, diffDirection } from './studios/animation-direction.ts';
import { AssetService } from './assets.ts';
import { resolveConfig } from './config.ts';
import { AudioService, validateNarrationShape } from './audio/service.ts';
import type { NarrationContent } from './audio/service.ts';
import { RenderService, type RenderOptions } from './render/service.ts';
import { validateTimelineShape } from './render/timeline.ts';
import type { Timeline } from './render/timeline.ts';
import { validateMixShape } from './audio/mix.ts';
import type { MixSpec } from './audio/mix.ts';
import { alignHeuristic, alignWithAsr, tokenize } from './captions/align.ts';
import type { Confidence } from './captions/align.ts';
import { DEFAULT_STYLE, checkAgainstScript, toSrt, toVtt, validateTrackShape } from './captions/track.ts';
import type { CaptionTrack } from './captions/track.ts';
import { runWhisper, whisperStatus } from './captions/whisper.ts';
import { computeSceneTimes } from './render/timing.ts';
import { ffmpegBinary, detectSilences } from './media.ts';
import { ArchiveService } from './archive.ts';
import { PublishService } from './publish/service.ts';
import { CacheService } from './cache.ts';
import { TemplateService } from './templates.ts';
import { JobRunner } from './jobs.ts';
import { ResearchService } from './research/service.ts';
import { ScriptWriter } from './research/scriptwriter.ts';
import { SketchArtist } from './research/sketch.ts';
import { ProjectLifecycle } from './project-lifecycle.ts';
import { LocaleService } from './locale-service.ts';
import { LexiconService } from './lexicon-service.ts';
import { CreativePlan } from './research/creative-plan.ts';
import { CreativeConfig } from './research/creative-config.ts';
import { jobHandlers } from './job-handlers.ts';
import { runPreflight } from './preflight.ts';
import { scriptEstimate } from './studios/script.ts';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppConfig } from './config.ts';
import { LLMProviderRegistry } from './providers/llm/registry.ts';
import type { TextLLMProvider } from './providers/llm/types.ts';
import type { AssetType } from './studios/storyboard.ts';

const LOCALE_CODE = /^[a-z][a-z0-9_-]{1,15}$/;

/** A change to an override: a value sets it, null removes it, leaving it out keeps it. */
function applyDirection(target: Record<string, unknown>, change: { camera?: unknown; transition?: unknown; look?: unknown }) {
  for (const [key, check] of [['camera', validateCameraOverride], ['transition', validateTransitionOverride], ['look', validateLook]] as const) {
    const value = change[key];
    if (value === null) delete target[key];
    else if (value !== undefined) target[key] = check(value);
  }
}

/** Remember who set each scene's camera and transition. What the client sends for existing scenes is not trusted. */
function recordOrigins(before: StoryboardContent | null, after: StoryboardContent, actor: Actor) {
  const old = new Map((before?.scenes ?? []).map((s) => [s.scene_id, s]));
  const by = actor === 'user' ? 'user' : actor === 'ai' ? 'ai' : 'draft';
  for (const scene of after.scenes) {
    const was = old.get(scene.scene_id);
    if (!was) continue;
    const origin: NonNullable<Scene['origin']> = {};
    for (const [field, keys] of [['camera', ['camera']], ['transition', ['transition_in', 'transition_settings']], ['look', ['look']]] as const) {
      const same = keys.every((k) => canonical(scene[k] ?? null) === canonical(was[k] ?? null));
      const from = same ? was.origin?.[field] : by;
      if (from) origin[field] = from;
    }
    if (Object.keys(origin).length) scene.origin = origin;
    else delete scene.origin;
  }
}

/** Studio service layer: kind-specific validation on top of the generic engine. */
/** The workflow stages that have their own model setting and usage record. */
export type AIStage = 'research' | 'script' | 'storyboard' | 'direction' | 'motion' | 'animation';

/** Jobs that only wait on an AI provider (no rendering or encoding). With more than one job allowed at once these may overlap; everything else takes the single heavy lane. */
const LIGHT_JOB_KINDS = new Set(['draft_direction', 'ai_correct_motion', 'research_topics', 'creative_plan']);

export class Studio {
  ai: AIRuntime;
  engine: Engine;
  config: AppConfig;
  assets: AssetService;
  audio: AudioService;
  render: RenderService;
  archive: ArchiveService;
  publish: PublishService;
  cache: CacheService;
  templates: TemplateService;
  jobs: JobRunner;
  research: ResearchService;
  writer: ScriptWriter;
  sketches: SketchArtist;
  directionWriter: DirectionWriter;
  creative: CreativePlan;
  creativeConfig: CreativeConfig;
  characters: CharacterSheets;
  llm: LLMProviderRegistry;
  animation: AnimatedSvgStudio;
  lifecycle: ProjectLifecycle;
  locales: LocaleService;
  lexicon: LexiconService;
  constructor(engine: Engine, config: Partial<AppConfig> = {}, llm?: LLMProviderRegistry) {
    this.engine = engine;
    this.config = resolveConfig(config);
    this.llm = llm ?? new LLMProviderRegistry();
    this.lifecycle = new ProjectLifecycle(engine, this.config);
    this.locales = new LocaleService(engine, this.config);
    this.lexicon = new LexiconService(engine, this.config);
    this.ai=new AIRuntime(engine);this.ai.settings=this.config.workflow;
    this.ai.configurationHash=id=>createHash('sha256').update(canonical((id==='openrouter'?this.config.openrouter:id==='openai-compatible'?this.config.openaiCompatible:id==='ollama'?this.config.ollamaHost:this.config.llm)??null)).digest('hex');
    this.llm.intercept=p=>this.ai.wrap(p);
    this.assets = new AssetService(engine, this.config);
    this.audio = new AudioService(engine, this.config);
    this.render = new RenderService(engine, this.assets, this.audio, this.config);
    this.archive = new ArchiveService(engine, this.config);
    this.publish = new PublishService(this);
    this.cache = new CacheService(this.config,engine);
    this.cache.isBusy = () => (engine.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state = 'running' AND kind IN ('render_composition','batch_render','qc_render','animated_svg_render')").get() as { n: number }).n > 0;
    this.cache.limit = () => { const r = engine.db.prepare("SELECT value FROM app_settings WHERE key = 'cache_max_bytes'").get() as { value: string } | undefined; return this.jobs?.queue.policy().cacheMaxBytes ?? (r ? Number(r.value) : null); };
    this.templates = new TemplateService(engine);
    this.animation = new AnimatedSvgStudio(this);
    this.jobs = new JobRunner(engine, jobHandlers(this), (value) => this.diagnostic(value), {beforeStart:job=>requireJobResources(this.config.root, ['render_composition','batch_render'].includes(job.kind)?{...this.config.jobResources,...this.jobs.queue.policy()}:this.config.jobResources),stallTimeoutMs:this.config.jobResources?.stallTimeoutMs,parallel:()=>{const r=engine.db.prepare("SELECT value FROM app_settings WHERE key = 'jobs_parallel'").get() as {value:string}|undefined;return r?Number(r.value):1;},heavy:(kind:string)=>!LIGHT_JOB_KINDS.has(kind)});
    this.cache.limits = () => ({ ...this.jobs.queue.policy(), cacheMaxBytes: this.cache.limit() });
    this.jobs.onPolicy = policy => { this.render.scheduler.configure(policy.concurrency); void this.cache.prune().catch(() => {}); };
    this.render.scheduler.configure(this.jobs.queue.policy().concurrency);
    this.research = new ResearchService(this);
    this.writer = new ScriptWriter(this);
    this.sketches = new SketchArtist(this);
    this.directionWriter = new DirectionWriter(this);
    this.creativeConfig = new CreativeConfig(this);
    this.creative = new CreativePlan(this);
    this.characters = new CharacterSheets(engine);
    backfillSceneBasis(engine, this.animation); // approved scene visuals from before basis tracking keep their approval; their basis is today's plan
    migrateProjectsToDirection(engine); // projects made before the eight-step workflow gain an (unapproved) Animation Direction
  }

  /** Character sheets for the characters that this scene's Animation Direction plan names, as words for a drawing request. */
  characterText(projectId: string, sceneId: string): string {
    const [dir] = this.engine.list(projectId, { kind: 'animation_direction' });
    const c = dir?.current_version_id ? (this.engine.getContent(dir.id) as { scenes?: { scene_id: string; characters?: string[] }[] } | null) : null;
    return this.characters.textFor(projectId, c?.scenes?.find((s) => s.scene_id === sceneId)?.characters);
  }

  /** A queued AI job carries an immutable provider/model/configuration fingerprint, never credentials. */
  modelForStage(stage: AIStage) {
    const owner = this.config.videoModelsProvider;
    const mine = owner === undefined || owner === this.llm.activeIdOrNull() ? this.config.videoModels : undefined;
    // animated artwork and motion generation used the storyboard stage's model before it had its own setting, so that still applies
    const override = mine?.[stage] ?? (stage === 'animation' ? mine?.storyboard : undefined);
    return override?.trim() || this.config.selectedLLMModel?.trim() || undefined;
  }

  /** Where each stage's model and reasoning effort come from right now: explicit stage setting, profile, or the provider's own default. */
  assignments() {
    const provider = this.llm.activeIdOrNull();
    return AI_STAGES.map((stage) => {
      const stageModel = (this.config.videoModelsProvider === undefined || this.config.videoModelsProvider === provider ? this.config.videoModels?.[stage as AIStage] : undefined)?.trim();
      const model = this.modelForStage(stage as AIStage) ?? null;
      const explicit = this.config.aiReasoning?.[stage];
      const fromProfile = profileReasoning(this.config.aiProfile ?? 'balanced', stage);
      return { stage, provider, model, model_source: stageModel ? 'stage setting' : model ? 'global selected model' : 'provider default', reasoning: explicit ?? fromProfile ?? null, reasoning_source: explicit ? 'stage setting' : fromProfile ? `${this.config.aiProfile ?? 'balanced'} profile` : 'provider default' };
    });
  }

  /**
   * Precedence: this generation's explicit override, then the stage's own setting, then the profile (reasoning only), then the provider's
   * default. An override is recorded in the pin, so the job runs with exactly what was asked and is refused if anything else changed.
   */
  pinAI(stage?: AIStage, override?: { model?: string; reasoning?: string }) {
    const provider = this.llm.active();
    if (!provider) throw new EngineError('PROVIDER_ERROR', 'Choose an AI provider in Settings first.');
    if (override?.reasoning !== undefined && !REASONING.includes(override.reasoning)) throw new EngineError('VALIDATION', `Reasoning effort is one of: ${REASONING.join(', ')}.`);
    if (override?.model !== undefined && (typeof override.model !== 'string' || !override.model.trim() || override.model.length > 200)) throw new EngineError('VALIDATION', 'Name the model to use for this generation.');
    const model = override?.model?.trim() || ((stage ? this.modelForStage(stage) : this.config.selectedLLMModel) ?? null);
    const configuration = provider.id === 'openrouter' ? this.config.openrouter : provider.id === 'openai-compatible' ? this.config.openaiCompatible : provider.id === 'ollama' ? this.config.ollamaHost : this.config.llm;
    const reasoning = override?.reasoning ?? (stage ? this.config.aiReasoning?.[stage] ?? profileReasoning(this.config.aiProfile, stage) ?? null : null);
    if (override && this.ai.settings?.providers[provider.id]) validateAssignment(override, this.ai.catalogs.get(provider.id) ?? [], true);
    const policyFingerprint = this.ai.settings?.providers[provider.id] ? { workflow: { version: 1 as const, providers: { [provider.id]: structuredClone(this.ai.settings.providers[provider.id]) } } } : {};
    const only = override && (override.model || override.reasoning) ? { override: { ...(override.model ? { model: override.model.trim() } : {}), ...(override.reasoning ? { reasoning: override.reasoning } : {}) } } : {};
    return { provider: provider.id, model, ...(reasoning ? { reasoning } : {}), ...only, ...policyFingerprint, configurationHash: createHash('sha256').update(canonical(configuration ?? null)).digest('hex') };
  }

  resolvePinnedAI(snapshot: unknown, stage?: AIStage) {
    const workflowPin = snapshot as (ReturnType<Studio['pinAI']> & { workflow?: WorkflowSettings }) | null;
    if (workflowPin?.workflow) {
      if (workflowPin.configurationHash !== this.ai.configurationHash(workflowPin.provider)) throw new EngineError('STALE','Provider credentials or endpoint changed. Start a new confirmed job; saved work is kept.');
      const task: WorkflowStage = stage==='storyboard'?'artwork':stage==='direction'?'visualDirection':stage==='motion'?'motionCorrection':(stage??'research');
      return { provider: this.ai.wrap(this.llm.text(workflowPin.provider),task,workflowPin.workflow,workflowPin.override), model: workflowPin.model??undefined, reasoning: workflowPin.reasoning??undefined };
    }
    const pinned = (snapshot && typeof snapshot === 'object' ? (snapshot as { override?: { model?: string; reasoning?: string } }).override : undefined);
    const selection = this.pinAI(stage, pinned);
    if (!snapshot || canonical(snapshot) !== canonical(selection)) throw new EngineError('STALE', 'AI selection or configuration changed. Start a new confirmed job; saved work is kept.');
    return { provider: this.ai.wrap(this.llm.active()!, 'research', this.ai.settings, pinned), model: selection.model ?? undefined, reasoning: selection.reasoning ?? undefined };
  }

  /** The provider with every text request recorded in the usage ledger (AI-DEF-10). Behaviour is otherwise identical. */
  meter<T extends TextLLMProvider>(provider: T, info: UsageInfo): T {
    return metered(this.engine, provider, info);
  }

  diagnostic(value: unknown) {
    return redact(value, [this.config.openaiCompatible?.apiKey ?? '', this.config.openrouter?.apiKey ?? '']);
  }

  estimateScript(sc: ScriptContent): number {
    return scriptEstimate(sc, this.samples(sc.lang), this.defaultWpm(sc.lang)).seconds;
  }

  preflight(needBytes?: number) {
    return runPreflight(this.config, {
      needBytes,
      fontsOk: () => {
        const have = this.render.listFonts().some((f) => f.family.toLowerCase().replace(/[^a-z0-9]/g, '') === DEFAULT_STYLE.font_family.toLowerCase().replace(/[^a-z0-9]/g, ''));
        return { ok: have, detail: have ? `"${DEFAULT_STYLE.font_family}" found` : `"${DEFAULT_STYLE.font_family}" not found in ${this.render.fontDirs().join(', ')}` };
      },
    });
  }

  /** Background job kinds. Heavy ones run a preflight first and report readable diagnostics when the environment cannot cope. */

  applyCaptionStyle(captionId: string, templateId: string, opts: { reopen?: boolean } = {}) {
    const t = this.templates.get(templateId);
    if (t.kind !== 'caption_style') throw new EngineError('VALIDATION', 'Not a caption style template');
    const track = this.engine.getContent(captionId) as CaptionTrack | null;
    if (!track) throw new EngineError('NO_VERSION', 'Align captions before choosing a style');
    return this.save(captionId, { ...track, style: t.content }, { actor: 'user', reopen: opts.reopen });
  }

  applyScriptOutline(scriptId: string, templateId: string, o: { title: string; lang: string; preset: string }) {
    const a = this.engine.get(scriptId);
    if (a.kind !== 'script_base') throw new EngineError('VALIDATION', 'Outlines apply to the base script');
    if (a.current_version_id) throw new EngineError('VALIDATION', 'The base script already has content');
    const t = this.templates.get(templateId);
    if (t.kind !== 'script_outline') throw new EngineError('VALIDATION', 'Not a script outline template');
    const sections = (t.content.sections as { kind: string; guidance?: string }[]).map((s, i) => ({ id: `s${i + 1}`, kind: s.kind, text: '', delivery_note: s.guidance }));
    return this.save(scriptId, { title: o.title, lang: o.lang, preset: o.preset, sections }, { actor: 'user' });
  }

  listLocales(...a: Parameters<LocaleService['listLocales']>) {
    return this.locales.listLocales(...a);
  }

  getLocale(...a: Parameters<LocaleService['getLocale']>) {
    return this.locales.getLocale(...a);
  }

  upsertLocale(...a: Parameters<LocaleService['upsertLocale']>) {
    return this.locales.upsertLocale(...a);
  }

  assertLocales(...a: Parameters<LocaleService['assertLocales']>) {
    return this.locales.assertLocales(...a);
  }

  defaultWpm(...a: Parameters<LocaleService['defaultWpm']>) {
    return this.locales.defaultWpm(...a);
  }

  samples(...a: Parameters<LocaleService['samples']>) {
    return this.locales.samples(...a);
  }

  addCalibration(...a: Parameters<LocaleService['addCalibration']>) {
    return this.locales.addCalibration(...a);
  }

  wpm(...a: Parameters<LocaleService['wpm']>) {
    return this.locales.wpm(...a);
  }









  // ---- saving and review ----
  /** Restore an earlier version as a new one. A direction goes through its own save so only the scenes it changes are revised. */
  restoreVersion(id: string, versionId: string) {
    const a = this.engine.get(id);
    if (a.kind !== 'animation_direction') return this.engine.restoreVersion(id, versionId, { actor: 'user' });
    const v = this.engine.db.prepare('SELECT content_json FROM versions WHERE id = ? AND artifact_id = ?').get(versionId, id) as { content_json: string } | undefined;
    if (!v) throw new EngineError('NOT_FOUND', `Version ${versionId} not found for artifact ${id}`);
    return this.save(id, JSON.parse(v.content_json), { actor: 'user', reopen: true });
  }

  save(id: string, content: unknown, opts: { actor?: Actor; reopen?: boolean; baseVersionId?: string; provenance?: { provider?: string | null; model?: string | null; reasoning?: string | null; job_id?: string | null } } = {}) {
    const { provenance, ...saveOpts } = opts;
    const result = this.engine.tx(() => {
      const a = this.engine.get(id);
      // optimistic concurrency: a second tab or device that opened an older version must not silently overwrite a newer one
      if (opts.baseVersionId !== undefined && (a.current_version_id ?? '') !== opts.baseVersionId) {
        throw new EngineError('EDIT_CONFLICT', 'This was changed somewhere else after you opened it. Reload to see the latest version; your edit was not saved.');
      }
      const actor = opts.actor ?? 'user';
      this.validateShape(a, content, actor);
      // A refused or failing save rolls back everything, including scene-artifact sync.
      if (a.kind === 'animation_direction') return this.saveDirection(a, content, { ...saveOpts, actor });
      const toSave = a.kind === 'storyboard' ? this.prepareStoryboard(a, content, actor) : content;
      return this.engine.saveVersion(id, toSave, { ...saveOpts, actor });
    });
    // which provider, model and effort wrote this version (only for AI saves, only when something was saved)
    const saved = result as { versionId?: string; changed?: boolean };
    if (provenance && saved.versionId && saved.changed !== false) this.engine.noteVersion(saved.versionId, provenance);
    return result;
  }

  /**
   * Saves a direction and marks only the scenes it really changed for revision (with their compositions), not every
   * scene. Unchanged scenes keep their approvals; motion-only edits are labelled so the artwork is not redone.
   */
  private saveDirection(a: Artifact, content: unknown, opts: { actor: Actor; reopen?: boolean }) {
    const next = validateDirectionShape(content);
    const prev = a.current_version_id ? (this.engine.getContent(a.id) as ReturnType<typeof validateDirectionShape>) : null;
    const r = this.engine.saveVersion(a.id, next, { ...opts, invalidate: false });
    if (!r.changed) return r;
    const invalidated: string[] = [];
    const assets = this.engine.list(a.project_id, { kind: 'scene_asset' });
    for (const hit of diffDirection(prev, next)) {
      if (!hit.artwork && !hit.motion) continue;
      const asset = assets.find((x) => x.scene_id === hit.scene_id);
      if (asset) invalidated.push(...this.engine.invalidate(asset.id, `Animation direction changed (${hit.changes.join(', ')}); ${hit.artwork ? 'artwork and motion' : 'motion only, artwork kept'}`));
    }
    return { ...r, invalidated };
  }

  /** Preview of what saving this direction would mark for revision, so the person can decide first. */
  directionImpact(id: string, content: unknown) {
    const a = this.engine.get(id);
    if (a.kind !== 'animation_direction') throw new EngineError('VALIDATION', 'Not an animation direction');
    const next = validateDirectionShape(content);
    const prev = a.current_version_id ? (this.engine.getContent(a.id) as ReturnType<typeof validateDirectionShape>) : null;
    const assets = this.engine.list(a.project_id, { kind: 'scene_asset' });
    return diffDirection(prev, next).map((h) => {
      const asset = assets.find((x) => x.scene_id === h.scene_id);
      const workExists = !!asset && (asset.state === 'approved' || asset.state === 'awaiting_review');
      return { ...h, asset_state: asset?.state ?? null, would_revise: workExists && (h.artwork || h.motion), approved_asset_affected: asset?.state === 'approved' && (h.artwork || h.motion) };
    });
  }

  /** Assign scene ids and order, and keep one scene_asset artifact per scene. Runs inside save()'s transaction. */
  private prepareStoryboard(a: Artifact, content: unknown, actor: Actor): StoryboardContent {
    const sb = JSON.parse(JSON.stringify(validateStoryboardShape(content))) as StoryboardContent;
    sb.scenes.forEach((sc, i) => {
      if (!sc.scene_id) sc.scene_id = ulid();
      sc.order_index = i;
    });
    recordOrigins(this.engine.getContent(a.id) as StoryboardContent | null, sb, actor);
    const keep = new Set(sb.scenes.map((sc) => sc.scene_id!));
    const assets = this.engine.list(a.project_id, { kind: 'scene_asset' });
    const existing = new Map(assets.map((x) => [x.scene_id, x]));

    for (const x of assets) {
      if (keep.has(x.scene_id!)) continue;
      const approvedBefore = (this.engine.db.prepare('SELECT COUNT(*) AS n FROM versions WHERE artifact_id = ? AND approved_at IS NOT NULL').get(x.id) as { n: number }).n > 0;
      if (x.state === 'approved' || x.state === 'awaiting_review' || approvedBefore) {
        throw new EngineError('PROTECTED', `Scene asset "${x.label}" has approved or in-review work; reopen and discard it before removing the scene`);
      }
      this.engine.db.prepare('DELETE FROM artifacts WHERE id = ?').run(x.id);
      this.engine.db.prepare('DELETE FROM scene_timing WHERE scene_id = ?').run(x.scene_id);
    }
    for (const sc of sb.scenes) {
      if (!existing.has(sc.scene_id!)) addScene(this.engine, a.project_id, sc.title, { sceneId: sc.scene_id, invalidate: false });
    }
    return sb;
  }

  private validateShape(a: Artifact, content: unknown, actor: Actor) {
    if (a.kind === 'research') validateResearchShape(content, actor, this.engine.getContent(a.id));
    else if (a.kind === 'script_base') validateScriptShape(content);
    else if (a.kind === 'audio') {
      const n = validateNarrationShape(content);
      this.audio.checkContent(a, n, this.scriptSectionIds(a));
    } else if (a.kind === 'caption') {
      const t = validateTrackShape(content);
      if (t.lang !== a.lang_code) throw new EngineError('VALIDATION', `This artifact holds "${a.lang_code}" captions but content says "${t.lang}"`);
      const script = this.scriptSections(a);
      if (script) {
        const problems = checkAgainstScript(t.words, script);
        if (problems.length) throw new EngineError('VALIDATION', 'Caption text must match the approved script', problems);
      }
    } else if (a.kind === 'animation_direction') validateDirectionShape(content);
    else if (a.kind === 'composition') validateTimelineShape(content);
    else if (a.kind === 'script_lang') {
      const s = validateScriptShape(content);
      // Per-language isolation: a language's script artifact only ever holds that language.
      if (s.lang !== a.lang_code) throw new EngineError('VALIDATION', `This artifact holds "${a.lang_code}" but content says lang "${s.lang}"`);
    }
  }

  private baseOf(scriptLang: Artifact): { artifact: Artifact; content: ScriptContent | null } {
    const base = this.engine.upstreamDirect(scriptLang.id).find((u) => u.kind === 'script_base');
    if (!base) throw new EngineError('NOT_FOUND', 'Base script not found');
    return { artifact: base, content: this.engine.getContent(base.id) as ScriptContent | null };
  }

  private scriptLang(id: string): { a: Artifact; content: ScriptContent } {
    const a = this.engine.get(id);
    if (a.kind !== 'script_lang') throw new EngineError('VALIDATION', 'Not a language script artifact');
    const content = this.engine.getContent(id) as ScriptContent | null;
    if (!content) throw new EngineError('NO_VERSION', 'This language script has no content yet');
    return { a, content };
  }

  /** Submit for review after kind-specific readiness checks. Returns non-blocking warnings. */
  async submit(id: string, actor: Actor = 'user'): Promise<{ warnings: string[] }> {
    const a = this.engine.get(id);
    const content = this.engine.getContent(id);
    let warnings: string[] = [];
    if (content !== null) {
      let r: { errors: string[]; warnings: string[] } | null = null;
      if (a.kind === 'research') r = researchReadiness(validateResearchShape(content, 'user', content) as ResearchContent);
      else if (a.kind === 'script_base') {
        const c = validateScriptShape(content);
        r = scriptReadiness(c, this.samples(c.lang), this.defaultWpm(c.lang));
      } else if (a.kind === 'script_lang') r = this.languageReadiness(a, validateScriptShape(content));
      else if (a.kind === 'audio') r = this.audio.readiness(validateNarrationShape(content), this.scriptSections(a) ?? []);
      else if (a.kind === 'caption') r = await this.captionReadiness(a, content as CaptionTrack);
      else if (a.kind === 'composition') r = this.compositionReadiness(a, content);
      else if (a.kind === 'animation_direction') r = directionReadiness(validateDirectionShape(content), this.storyboardSceneIds(a.project_id));
      else if (a.kind === 'scene_asset') r = this.assets.sceneReadiness(a.project_id, content, this.plannedAssetType(a));
      else if (a.kind === 'storyboard') {
        const base = this.storyboardBase(a);
        const sb = validateStoryboardShape(content);
        r = base.content ? storyboardReadiness(sb, base.content, { samples: this.samples(base.content.lang), defaultWpm: this.defaultWpm(base.content.lang) }) : { errors: ['The base script has no content yet'], warnings: [] };
      }
      if (r) {
        if (r.errors.length) throw new EngineError('NOT_READY', `${a.label} is not ready for review`, r.errors);
        warnings = r.warnings;
      }
    }
    this.engine.submitForReview(id, actor);
    return { warnings };
  }

  private storyboardSceneIds(projectId: string): string[] {
    const [sb] = this.engine.list(projectId, { kind: 'storyboard' });
    const c = sb && (this.engine.getContent(sb.id) as StoryboardContent | null);
    return c ? c.scenes.flatMap((s) => (s.scene_id ? [s.scene_id] : [])) : [];
  }

  private languageReadiness(a: Artifact, c: ScriptContent) {
    const r = scriptReadiness(c, this.samples(c.lang), this.defaultWpm(c.lang));
    const { artifact: base, content: baseContent } = this.baseOf(a);
    if (baseContent) {
      const have = new Set(c.sections.filter((s) => s.text.trim()).map((s) => s.id));
      const missing = baseContent.sections.filter((s) => s.text.trim() && !have.has(s.id)).map((s) => s.id);
      if (missing.length) r.errors.push(`Missing adapted text for base section(s): ${missing.join(', ')}`);
      if (c.source_version_id && c.source_version_id !== base.current_version_id) {
        r.warnings.push('Adapted from an older version of the base script; compare and re-check');
      }
    }
    r.warnings.push(...languageFitWarnings(c.lang, c.sections.map((s) => s.text).join(' ')));
    return r;
  }

  // ---- localization workflow ----
  /**
   * Bring an existing language version in line with the approved base script after the base was rewritten. Adapted sections whose id still
   * exists in the base are kept exactly as written; sections the base no longer has are dropped; base sections it lacks are copied in from
   * the base (a starting point to adapt, not a translation). If any adapted text was kept it is still marked as adapted from the older base
   * version, so the "compare and re-check" warning stays: the base wording behind it may have changed. Approved work is protected: the
   * save refuses unless the language was already reopened.
   */
  reconcileLanguage(scriptLangId: string): { versionId: string; kept: number; dropped: number; added: number } {
    const a = this.engine.get(scriptLangId);
    if (a.kind !== 'script_lang') throw new EngineError('VALIDATION', 'Not a language script artifact');
    const { artifact: base, content: b } = this.baseOf(a);
    if (base.state !== 'approved' || !b) throw new EngineError('UNMET_DEPENDENCY', 'Approve the base script before updating a language version from it');
    const current = a.current_version_id ? (this.engine.getContent(scriptLangId) as ScriptContent | null) : null;
    if (!current) return { ...this.seedFromBase(scriptLangId), kept: 0, dropped: 0, added: b.sections.length };
    const have = new Map(current.sections.map((x) => [x.id, x]));
    const baseIds = new Set(b.sections.map((x) => x.id));
    const sections = b.sections.map((x) => (have.has(x.id) ? { ...have.get(x.id)!, kind: x.kind } : { id: x.id, kind: x.kind, text: x.text }));
    const kept = b.sections.filter((x) => have.has(x.id)).length;
    const draft: ScriptContent = { ...current, preset: b.preset, target_seconds: b.target_seconds, sections, source_version_id: kept ? current.source_version_id : base.current_version_id! };
    const r = this.save(scriptLangId, draft, { actor: 'system' }) as { versionId: string };
    return { versionId: r.versionId, kept, dropped: current.sections.filter((x) => !baseIds.has(x.id)).length, added: b.sections.length - kept };
  }

  /** Create a starting draft for a language from the approved base script (a copy to adapt, by hand or via a pasted LLM answer). */
  seedFromBase(scriptLangId: string): { versionId: string } {
    const a = this.engine.get(scriptLangId);
    if (a.kind !== 'script_lang') throw new EngineError('VALIDATION', 'Not a language script artifact');
    if (a.current_version_id) throw new EngineError('VALIDATION', 'This language already has a draft; edit it instead of reseeding');
    const { artifact: base, content: b } = this.baseOf(a);
    if (base.state !== 'approved' || !b) throw new EngineError('UNMET_DEPENDENCY', 'Approve the base script before adapting it');
    const r = this.engine.saveVersion(scriptLangId, this.copyOfBase(a.lang_code!, base, b), { actor: 'system' });
    return { versionId: r.versionId };
  }

  /** A language draft that repeats the base script word for word, tied to the base version it was copied from. */
  copyOfBase(lang: string, base: Artifact, b: ScriptContent): ScriptContent {
    return {
      title: b.title,
      lang,
      preset: b.preset,
      target_seconds: b.target_seconds,
      sections: b.sections.map((s) => ({ id: s.id, kind: s.kind, text: s.text })),
      source_version_id: base.current_version_id!,
      adaptation_notes: '',
    };
  }

  adaptationPrompt(scriptLangId: string, notes?: string): string {
    const a = this.engine.get(scriptLangId);
    if (a.kind !== 'script_lang') throw new EngineError('VALIDATION', 'Not a language script artifact');
    const { content: b } = this.baseOf(a);
    if (!b) throw new EngineError('NO_VERSION', 'The base script has no content yet');
    const target = this.getLocale(a.lang_code!);
    if (!target) throw new EngineError('VALIDATION', `Locale ${a.lang_code} is not registered`);
    return buildAdaptationPrompt({ target, baseLang: b.lang, title: b.title, sections: b.sections.map(({ id, kind, text }) => ({ id, kind, text })), notes, ending: b.ending_style });
  }

  compare(scriptLangId: string) {
    const { a, content } = this.scriptLang(scriptLangId);
    const { artifact: base, content: b } = this.baseOf(a);
    if (!b) throw new EngineError('NO_VERSION', 'The base script has no content yet');
    const { rows, missing } = compareScripts(b, content);
    return {
      baseLang: b.lang,
      lang: content.lang,
      stale: !!content.source_version_id && content.source_version_id !== base.current_version_id,
      missing,
      rows,
    };
  }

  languageMix(scriptLangId: string) {
    const { content } = this.scriptLang(scriptLangId);
    const text = content.sections.map((s) => s.text).join(' ');
    return { ...detectMix(text), warnings: languageFitWarnings(content.lang, text), heuristic: true };
  }

  listLexicon(...a: Parameters<LexiconService['listLexicon']>) {
    return this.lexicon.listLexicon(...a);
  }

  setLexicon(...a: Parameters<LexiconService['setLexicon']>) {
    return this.lexicon.setLexicon(...a);
  }

  deleteLexicon(...a: Parameters<LexiconService['deleteLexicon']>) {
    return this.lexicon.deleteLexicon(...a);
  }





  ttsPreview(scriptLangId: string) {
    const { a, content } = this.scriptLang(scriptLangId);
    const entries = this.listLexicon(a.project_id, content.lang);
    return content.sections.map((s) => {
      const tts = ttsText(s, entries);
      return { id: s.id, display: s.text, tts, differs: tts !== s.text };
    });
  }

  // ---- storyboard ----
  private storyboardBase(sb: Artifact): { artifact: Artifact; content: ScriptContent | null } {
    if (sb.kind !== 'storyboard') throw new EngineError('VALIDATION', 'Not a storyboard artifact');
    const base = this.engine.upstreamDirect(sb.id).find((u) => u.kind === 'script_base');
    if (!base) throw new EngineError('NOT_FOUND', 'Base script not found');
    return { artifact: base, content: this.engine.getContent(base.id) as ScriptContent | null };
  }

  /** Create a deterministic draft storyboard from the approved base script. Visual descriptions are skeletons (draft: true) for a human or pasted-LLM creative pass. */
  /**
   * Bring an existing storyboard in line with the approved base script after the script was rewritten. Scenes whose script section still
   * exists are kept exactly as the person left them; scenes that point at sections that are gone are dropped; sections with no scene get a
   * newly drafted one. Scene ids of kept scenes do not change, so their pictures and approvals stay attached. The earlier version stays in
   * history. An approved storyboard is protected: it needs to be reopened first (the save refuses otherwise).
   */
  reconcileStoryboard(storyboardId: string, sceneSeconds?: number, opts: { draft?: boolean; cinematic?: unknown; ending?: string } = {}) {
    const a = this.engine.get(storyboardId);
    const { artifact: base, content: b } = this.storyboardBase(a);
    if (!b || (base.state !== 'approved' && !opts.draft)) throw new EngineError('UNMET_DEPENDENCY', 'Approve the base script before updating the storyboard from it');
    const current = a.current_version_id ? (this.engine.getContent(storyboardId) as StoryboardContent | null) : null;
    if (!current) return this.seedStoryboard(storyboardId, sceneSeconds, opts);
    const sectionIds = new Set(b.sections.map((x) => x.id));
    const kept = current.scenes.filter((sc) => sectionIds.has(sc.script_segment_id));
    const dropped = current.scenes.length - kept.length;
    const covered = new Set(kept.map((sc) => sc.script_segment_id));
    const category = this.engine.getProject(a.project_id).category ?? undefined;
    const saved = opts.cinematic ?? this.engine.getProject(a.project_id).settings.cinematic;
    const draft = draftScenes(b, category, { samples: this.samples(b.lang), defaultWpm: this.defaultWpm(b.lang), sceneSeconds, direction: saved ? validateCinematic(saved) : undefined, ending: (opts.ending as never) });
    const fresh = draft.scenes.filter((sc) => !covered.has(sc.script_segment_id));
    const scenes = b.sections.flatMap((sec) => [...kept.filter((sc) => sc.script_segment_id === sec.id), ...fresh.filter((sc) => sc.script_segment_id === sec.id)]);
    const result = this.save(storyboardId, { ...current, scenes }, { actor: 'system' });
    return { ...result, kept: kept.length, dropped, added: fresh.length };
  }

  /**
   * Draft the chosen scenes again from the script (their scene ids, order and script sections stay; everything the draft writes is replaced).
   * Other scenes are untouched. Deterministic: no AI request. The earlier version stays in history; approved work needs reopening first.
   */
  redraftStoryboardScenes(storyboardId: string, sceneIds: string[], opts: { sceneSeconds?: number; draft?: boolean; cinematic?: unknown; ending?: string } = {}) {
    const a = this.engine.get(storyboardId);
    const { artifact: base, content: b } = this.storyboardBase(a);
    if (!b || (base.state !== 'approved' && !opts.draft)) throw new EngineError('UNMET_DEPENDENCY', 'Approve the base script before redrafting scenes from it');
    const current = a.current_version_id ? (this.engine.getContent(storyboardId) as StoryboardContent | null) : null;
    if (!current) throw new EngineError('NO_VERSION', 'Draft the storyboard first');
    const wanted = new Set(sceneIds);
    if (![...wanted].every((id) => current.scenes.some((sc) => sc.scene_id === id))) throw new EngineError('VALIDATION', 'Unknown scene');
    const category = this.engine.getProject(a.project_id).category ?? undefined;
    const saved = opts.cinematic ?? this.engine.getProject(a.project_id).settings.cinematic;
    const draft = draftScenes(b, category, { samples: this.samples(b.lang), defaultWpm: this.defaultWpm(b.lang), sceneSeconds: opts.sceneSeconds, direction: saved ? validateCinematic(saved) : undefined, ending: (opts.ending as never) });
    const seen = new Map<string, number>();
    let redrafted = 0;
    const scenes = current.scenes.map((sc) => {
      const n = seen.get(sc.script_segment_id) ?? 0;
      seen.set(sc.script_segment_id, n + 1);
      if (!wanted.has(sc.scene_id!)) return sc;
      const fresh = draft.scenes.filter((d) => d.script_segment_id === sc.script_segment_id)[n] ?? draft.scenes.find((d) => d.script_segment_id === sc.script_segment_id);
      if (!fresh) return sc;
      redrafted++;
      return { ...fresh, scene_id: sc.scene_id, order_index: sc.order_index, script_segment_id: sc.script_segment_id };
    });
    const result = this.save(storyboardId, { ...current, scenes }, { actor: 'system' });
    return { ...result, redrafted };
  }

  /**
   * Which kind of visual a scene is being made as in Visuals & Animation: a still image or an animated SVG. It is a saved choice per scene
   * (the screen shows only that workspace) and nothing else: no artifact changes state, no asset is touched or removed, and nothing is
   * generated. Both sets of assets stay as they are, so switching back shows them again.
   */
  setSceneVisualMode(projectId: string, sceneId: string, mode: unknown) {
    if (mode !== 'still' && mode !== 'animated') throw new EngineError('VALIDATION', 'The visual is either "still" or "animated"');
    const [sb] = this.engine.list(projectId, { kind: 'storyboard' });
    const c = sb?.current_version_id ? (this.engine.getContent(sb.id) as StoryboardContent | null) : null;
    if (!c?.scenes.some((sc) => sc.scene_id === sceneId)) throw new EngineError('NOT_FOUND', 'Scene not found');
    const p = this.engine.getProject(projectId);
    const current = (p.settings as { sceneVisual?: Record<string, string> }).sceneVisual ?? {};
    const known = new Set(c.scenes.map((sc) => sc.scene_id!));
    const next = Object.fromEntries(Object.entries({ ...current, [sceneId]: mode }).filter(([id]) => known.has(id)));
    this.engine.db.prepare('UPDATE projects SET settings_json = ? WHERE id = ?').run(JSON.stringify({ ...p.settings, sceneVisual: next }), projectId);
    return next;
  }

  seedStoryboard(storyboardId: string, sceneSeconds?: number, opts: { draft?: boolean; cinematic?: unknown; ending?: string } = {}) {
    const a = this.engine.get(storyboardId);
    const { artifact: base, content: b } = this.storyboardBase(a);
    if (a.current_version_id) throw new EngineError('VALIDATION', 'This storyboard already has content; edit it instead of reseeding');
    // `draft` (the Creative Studio pipeline) plans from a saved script that is still waiting for approval; nothing is approved by doing so
    if (!b || (base.state !== 'approved' && !opts.draft)) throw new EngineError('UNMET_DEPENDENCY', 'Approve the base script before generating a storyboard');
    const category = this.engine.getProject(a.project_id).category ?? undefined;
    const saved = opts.cinematic ?? this.engine.getProject(a.project_id).settings.cinematic;
    const draft = draftScenes(b, category, { samples: this.samples(b.lang), defaultWpm: this.defaultWpm(b.lang), sceneSeconds, direction: saved ? validateCinematic(saved) : undefined, ending: (opts.ending as never) });
    return this.save(storyboardId, draft, { actor: 'system' });
  }

  /** The Cinematic Direction for future script and scene generation. Saving it changes no content and no approval. */
  setCinematic(projectId: string, choice: unknown) {
    const cinematic = validateCinematic(choice);
    this.engine.tx(() => {
      const p = this.engine.getProject(projectId);
      this.engine.db.prepare('UPDATE projects SET settings_json = ? WHERE id = ?').run(JSON.stringify({ ...p.settings, cinematic }), projectId);
    });
    return cinematic;
  }

  /**
   * Copy the script's camera, transition and look instructions onto an existing storyboard. Descriptions, pictures'
   * links and anything the person set themselves stay as they are.
   */
  applyDirections(storyboardId: string, opts: { reopen?: boolean } = {}) {
    const a = this.engine.get(storyboardId);
    const { content: base } = this.storyboardBase(a);
    const sb = this.engine.getContent(storyboardId) as StoryboardContent | null;
    if (!sb) throw new EngineError('NO_VERSION', 'This storyboard has no content yet');
    const sections = new Map((base?.sections ?? []).map((s) => [s.id, s]));
    if (![...sections.values()].some((s) => s.cinematic)) throw new EngineError('VALIDATION', 'The base script has no cinematic instructions. Write the script again, or set directions in Compose & render.');
    const next = structuredClone(sb);
    const started = new Set<string>();
    let kept = 0;
    next.scenes.forEach((scene, i) => {
      const from = sections.get(scene.script_segment_id)?.cinematic;
      const first = !started.has(scene.script_segment_id);
      started.add(scene.script_segment_id);
      if (!from) return;
      // theirs: marked as edited by the person, or an older value on a scene they have worked on
      const theirs = (field: 'camera' | 'transition' | 'look', present: boolean) => (scene.origin?.[field] ? scene.origin[field] === 'user' : present && !scene.draft);
      if (from.camera) { if (theirs('camera', true)) kept++; else scene.camera = { ...from.camera }; }
      if (from.transition && first && i > 0) {
        if (theirs('transition', !!scene.transition_in)) kept++;
        else {
          const { type, ...settings } = from.transition;
          scene.transition_in = type;
          if (Object.keys(settings).length) scene.transition_settings = settings;
          else delete scene.transition_settings;
        }
      }
      if (from.look) { if (theirs('look', !!scene.look)) kept++; else scene.look = { ...from.look }; }
    });
    return { ...this.save(storyboardId, next, { actor: 'ai', reopen: opts.reopen }), kept };
  }

  storyboardPrompt(storyboardId: string, notes?: string): string {
    const a = this.engine.get(storyboardId);
    const { content: b } = this.storyboardBase(a);
    if (!b) throw new EngineError('NO_VERSION', 'The base script has no content yet');
    return buildStoryboardPrompt({ category: this.engine.getProject(a.project_id).category ?? undefined, base: b, notes });
  }

  recommendations(category?: string) {
    return profileFor(category);
  }

  /** Narration length per scene is stored apart from the storyboard so audio changes never invalidate it. */
  setSceneTiming(sceneId: string, lang: string, audioSeconds: number) {
    if (!(audioSeconds > 0)) throw new EngineError('VALIDATION', 'audio_seconds must be positive');
    const exists = this.engine.db.prepare("SELECT 1 FROM artifacts WHERE scene_id = ? AND kind = 'scene_asset'").get(sceneId);
    if (!exists) throw new EngineError('NOT_FOUND', `Scene ${sceneId} not found`);
    this.engine.db
      .prepare('INSERT INTO scene_timing (scene_id, lang_code, audio_seconds, updated_at) VALUES (?,?,?,?) ON CONFLICT(scene_id, lang_code) DO UPDATE SET audio_seconds = excluded.audio_seconds, updated_at = excluded.updated_at')
      .run(sceneId, lang, audioSeconds, new Date().toISOString());
    return { sceneId, lang, audio_seconds: audioSeconds };
  }

  /** Effective scene durations for one language: measured audio when known, otherwise the storyboard estimate. */
  timeline(storyboardId: string, lang: string) {
    const a = this.engine.get(storyboardId);
    if (a.kind !== 'storyboard') throw new EngineError('VALIDATION', 'Not a storyboard artifact');
    const sb = this.engine.getContent(storyboardId) as StoryboardContent | null;
    if (!sb) throw new EngineError('NO_VERSION', 'This storyboard has no content yet');
    const rows = sb.scenes.map((s) => {
      const t = this.engine.db.prepare('SELECT audio_seconds FROM scene_timing WHERE scene_id = ? AND lang_code = ?').get(s.scene_id ?? '', lang) as { audio_seconds: number } | undefined;
      return { scene_id: s.scene_id, title: s.title, seconds: t ? t.audio_seconds : s.target_duration, source: t ? ('audio' as const) : ('estimate' as const) };
    });
    return { lang, total_seconds: Math.round(rows.reduce((n, r) => n + r.seconds, 0) * 10) / 10, scenes: rows, fully_anchored: rows.every((r) => r.source === 'audio') };
  }

  // ---- scene visuals ----
  private sceneArtifact(sceneId: string): Artifact {
    const row = this.engine.db.prepare("SELECT id FROM artifacts WHERE scene_id = ? AND kind = 'scene_asset'").get(sceneId) as { id: string } | undefined;
    if (!row) throw new EngineError('NOT_FOUND', `Scene ${sceneId} not found`);
    return this.engine.get(row.id);
  }

  private storyboardScene(projectId: string, sceneId: string) {
    const [sb] = this.engine.list(projectId, { kind: 'storyboard' });
    const content = sb ? (this.engine.getContent(sb.id) as StoryboardContent | null) : null;
    return content?.scenes.find((s) => s.scene_id === sceneId);
  }

  private plannedAssetType(a: Artifact): AssetType | undefined {
    return a.scene_id ? this.storyboardScene(a.project_id, a.scene_id)?.asset_type : undefined;
  }

  /** Link assets to a scene. Saving the scene's asset artifact invalidates its compositions; an approved scene needs reopen. */
  setSceneAssets(sceneId: string, links: { asset_id: string; role?: string }[], primary: string, opts: { reopen?: boolean; baseVersionId?: string } = {}) {
    const art = this.sceneArtifact(sceneId);
    this.assets.checkSceneLinks(art.project_id, links, primary);
    const content = { assets: links.map((l) => ({ asset_id: l.asset_id, role: l.role ?? (l.asset_id === primary ? 'primary' : 'overlay') })), primary_asset_id: primary };
    return this.save(art.id, content, { actor: 'user', reopen: opts.reopen, baseVersionId: opts.baseVersionId });
  }

  sceneImagePrompt(sceneId: string, providerId = 'manual-prompt') {
    const art = this.sceneArtifact(sceneId);
    const scene = this.storyboardScene(art.project_id, sceneId);
    if (!scene) throw new EngineError('NOT_FOUND', 'Scene is not in the storyboard');
    const fmt = (this.engine.getProject(art.project_id).settings.formats as string[] | undefined)?.[0] ?? 'vertical_9x16';
    const aspect = fmt.includes('9x16') ? '9:16' : fmt.includes('1x1') ? '1:1' : '16:9';
    return { aspect, ...this.assets.providers.imagePrompt(providerId).buildPrompt({ description: scene.visual_description, style: scene.visual_style, assetType: scene.asset_type, aspect }) };
  }

  // ---- narration, captions, composition, rendering ----
  private scriptSections(a: Artifact): { id: string; text: string }[] | null {
    const art = this.engine.list(a.project_id, { kind: 'script_lang', lang_code: a.lang_code ?? undefined })[0];
    const c = art ? (this.engine.getContent(art.id) as ScriptContent | null) : null;
    return c ? c.sections.map(({ id, text }) => ({ id, text })) : null;
  }

  private scriptSectionIds(a: Artifact): Set<string> | null {
    const s = this.scriptSections(a);
    return s ? new Set(s.map((x) => x.id)) : null;
  }

  private async captionReadiness(a: Artifact, raw: CaptionTrack) {
    const errors: string[] = [];
    const warnings: string[] = [];
    const t = validateTrackShape(raw);
    if (!t.words.length) errors.push('Caption track has no words; align captions first');
    const audioArt = this.engine.list(a.project_id, { kind: 'audio', lang_code: a.lang_code ?? undefined })[0];
    const narration = audioArt ? (this.engine.getContent(audioArt.id) as NarrationContent | null) : null;
    if (!narration) errors.push('No narration audio to align to');
    else if (JSON.stringify(narration.chunks.map((c) => c.clip_id)) !== JSON.stringify(t.audio_ref)) errors.push('Captions were aligned to different audio than the current narration; align again');
    const script = this.scriptSections(a);
    if (script) errors.push(...checkAgainstScript(t.words, script));
    try {
      await this.render.prepareFonts(t.style.font_family);
    } catch (e) {
      errors.push((e as Error).message);
    }
    if (t.confidence !== 'high') warnings.push(`Word timing is ${t.confidence}-confidence (${t.method}); check it in the caption editor`);
    return { errors, warnings };
  }

  private compositionReadiness(a: Artifact, content: unknown) {
    const errors: string[] = [];
    const warnings: string[] = [];
    let tl: Timeline;
    try {
      tl = validateTimelineShape(content);
    } catch (e) {
      return { errors: [`No valid timeline yet: ${(e as Error).message}. Build the timeline first.`], warnings };
    }
    if (this.render.isStale(a.id)) errors.push('The timeline is out of date with its storyboard, narration, captions or scene assets; rebuild it');
    const noAsset = tl.scenes.filter((s) => !s.asset).map((s) => s.title);
    if (noAsset.length) errors.push(`Scene(s) without an asset: ${noAsset.join(', ')}`);
    if (!tl.captions.enabled) warnings.push('No captions in this composition (clean render only)');
    const estimated = tl.scenes.filter((s) => s.timing_source === 'estimate').length;
    if (estimated) warnings.push(`${estimated} scene(s) are timed from estimates, not narration`);
    return { errors, warnings };
  }

  /** User approval plus the follow-ups it implies: audio approval anchors scene timing and calibrates speech rate. */
  approve(id: string, note?: string) {
    const a = this.engine.get(id);
    if (a.kind === 'scene_asset') this.creativeConfig.requireComplete(a.project_id, 'approving scene artwork'); // direct API calls cannot skip the creative plan
    this.engine.approve(id, { actor: 'user', note });
    if (a.kind === 'scene_asset') recordBasis(this.engine, this.engine.get(id), this.animation);
    if (a.kind === 'audio' || a.kind === 'caption') this.anchorScenes(a.project_id, a.lang_code!);
    if (a.kind === 'audio') this.calibrateFromAudio(a);
  }

  private calibrateFromAudio(a: Artifact) {
    const n = this.engine.getContent(a.id) as NarrationContent | null;
    const script = this.scriptSections(a);
    if (!n || !script) return;
    const byId = new Map(script.map((s) => [s.id, s.text]));
    for (const c of n.chunks) {
      const words = c.section_ids.reduce((sum, id) => sum + tokenize([{ id, text: byId.get(id) ?? '' }]).length, 0);
      const secs = this.audio.get(c.clip_id).duration_seconds;
      if (words >= 5 && secs > 0) this.addCalibration(a.lang_code!, words, secs);
    }
  }

  /** Write measured per-scene durations (scene_timing) from the narration's real word times. */
  anchorScenes(projectId: string, lang: string) {
    const sb = this.engine.list(projectId, { kind: 'storyboard' })[0];
    const sbc = sb ? (this.engine.getContent(sb.id) as StoryboardContent | null) : null;
    const nw = this.render.narrationWords(projectId, lang);
    if (!sbc || !nw) return [];
    const times = computeSceneTimes(sbc.scenes.map((s) => ({ scene_id: s.scene_id!, script_segment_id: s.script_segment_id, segment_text: s.segment_text, target_duration: s.target_duration })), nw.words, nw.total);
    for (const t of times) if (t.source === 'audio') this.setSceneTiming(t.scene_id, lang, Math.max(0.1, t.duration));
    return times;
  }

  /** Generate narration with a TTS provider, one clip per script section (so a section can be redone alone). */
  async synthesizeNarration(audioId: string, opts: { voice: { provider: string; voice: string; rate?: number }; sectionIds?: string[]; reopen?: boolean; signal?: AbortSignal; onProgress?: (done: number, message?: string) => void }) {
    const a = this.engine.get(audioId);
    if (a.kind !== 'audio') throw new EngineError('VALIDATION', 'Not an audio artifact');
    const script = this.engine.list(a.project_id, { kind: 'script_lang', lang_code: a.lang_code ?? undefined })[0];
    const sc = script ? (this.engine.getContent(script.id) as ScriptContent | null) : null;
    if (!sc) throw new EngineError('NO_VERSION', `Write the "${a.lang_code}" script first`);
    const entries = this.listLexicon(a.project_id, a.lang_code!);
    const wanted = (opts.sectionIds ?? sc.sections.map((s) => s.id)).map((id) => {
      const sec = sc.sections.find((x) => x.id === id);
      if (!sec) throw new EngineError('VALIDATION', `Section ${id} is not in the script`);
      return sec;
    }).filter((s) => s.text.trim());
    if (!wanted.length) throw new EngineError('VALIDATION', 'No script text to narrate');
    if (a.state === 'approved' && !opts.reopen) throw new EngineError('PROTECTED', 'Narration is approved; pass reopen to regenerate it');
    const prev = (this.engine.getContent(audioId) as NarrationContent | null) ?? { chunks: [] };
    const made = new Map<string, string>();
    try {
      for (const [i, sec] of wanted.entries()) {
        if (opts.signal?.aborted) throw new EngineError('CANCELLED', 'Cancelled');
        opts.onProgress?.(i / wanted.length, `Speaking section ${i + 1} of ${wanted.length}`);
        const clip = await this.audio.synthesize(a.project_id, a.lang_code!, ttsText(sec, entries), opts.voice, `${a.lang_code}-${sec.id}`);
        made.set(sec.id, clip.id);
      }
      if (opts.signal?.aborted) throw new EngineError('CANCELLED', 'Cancelled');
    } catch (e) {
      // a cancelled or failed run leaves no half-made clips behind
      for (const id of made.values()) await this.audio.remove(id).catch(() => {});
      throw e;
    }
    const kept = prev.chunks.filter((c) => !c.section_ids.some((s) => made.has(s)));
    const chunks = [...kept, ...[...made].map(([sid, clip_id]) => ({ clip_id, section_ids: [sid] }))].sort((x, y) => sc.sections.findIndex((s) => s.id === x.section_ids[0]) - sc.sections.findIndex((s) => s.id === y.section_ids[0]));
    return this.save(audioId, { ...prev, chunks, voice: opts.voice }, { actor: 'user', reopen: opts.reopen });
  }

  /** Manual voiceover: one recording for the whole script, or for specific sections. */
  async importNarration(audioId: string, opts: { path: string; sectionIds?: string[]; name?: string; license?: unknown; reopen?: boolean }) {
    const a = this.engine.get(audioId);
    if (a.kind !== 'audio') throw new EngineError('VALIDATION', 'Not an audio artifact');
    const script = this.scriptSections(a);
    if (!script) throw new EngineError('NO_VERSION', `Write the "${a.lang_code}" script first`);
    const ids = opts.sectionIds ?? script.filter((s) => s.text.trim()).map((s) => s.id);
    if (a.state === 'approved' && !opts.reopen) throw new EngineError('PROTECTED', 'Narration is approved; pass reopen to replace it');
    const clip = await this.audio.importClip(a.project_id, opts.path, { kind: 'narration', lang: a.lang_code!, name: opts.name, license: opts.license ?? { type: 'own', commercial_use: 'yes', notes: 'Own voiceover recording' }, provider: 'manual-import' });
    const prev = (this.engine.getContent(audioId) as NarrationContent | null) ?? { chunks: [] };
    const kept = prev.chunks.map((c) => ({ ...c, section_ids: c.section_ids.filter((s) => !ids.includes(s)) })).filter((c) => c.section_ids.length);
    const chunks = [...kept, { clip_id: clip.id, section_ids: ids }].sort((x, y) => script.findIndex((s) => s.id === x.section_ids[0]) - script.findIndex((s) => s.id === y.section_ids[0]));
    return { clip, ...this.save(audioId, { ...prev, chunks }, { actor: 'user', reopen: opts.reopen }) };
  }

  setMix(audioId: string, mix: unknown, opts: { reopen?: boolean; baseVersionId?: string } = {}) {
    const prev = this.engine.getContent(audioId) as NarrationContent | null;
    if (!prev) throw new EngineError('NO_VERSION', 'Add narration before configuring the mix');
    return this.save(audioId, { ...prev, mix: validateMixShape(mix) as MixSpec }, { actor: 'user', reopen: opts.reopen, baseVersionId: opts.baseVersionId });
  }

  whisperStatus() {
    return whisperStatus(this.config.whisper);
  }

  /** Build the canonical caption track: words come from the approved script, only timestamps come from the audio. */
  async alignCaptions(captionId: string, opts: { method?: 'heuristic' | 'asr'; reopen?: boolean } = {}) {
    const a = this.engine.get(captionId);
    if (a.kind !== 'caption') throw new EngineError('VALIDATION', 'Not a caption artifact');
    const audioArt = this.engine.list(a.project_id, { kind: 'audio', lang_code: a.lang_code ?? undefined })[0];
    const narration = audioArt ? (this.engine.getContent(audioArt.id) as NarrationContent | null) : null;
    if (!narration) throw new EngineError('NO_VERSION', `No narration audio for "${a.lang_code}" yet`);
    const script = this.scriptSections(a);
    if (!script) throw new EngineError('NO_VERSION', `No "${a.lang_code}" script yet`);
    const layout = this.audio.layout(narration);
    const ff = ffmpegBinary(this.config.ffprobePath);
    const method = opts.method ?? 'heuristic';
    const ws = this.whisperStatus();
    if (method === 'asr' && !ws.ready) throw new EngineError('VALIDATION', 'Whisper is not ready: set a model file you have downloaded (see GET /alignment/whisper for sizes and licenses)', ws);

    const words: CaptionTrack['words'] = [];
    const ranks: Record<Confidence, number> = { low: 0, medium: 1, high: 2 };
    let worst: Confidence = 'high';
    const notes: string[] = [];
    for (const c of layout.chunks) {
      const sw = tokenize(c.section_ids.flatMap((id) => script.filter((s) => s.id === id)));
      let timings;
      let conf: Confidence;
      if (method === 'asr') {
        const asr = await runWhisper({ ffmpeg: ff, bin: ws.binary!, model: ws.model!, clip: c.path, lang: a.lang_code! });
        const r = alignWithAsr(sw, asr, c.duration);
        timings = r.timings;
        conf = r.confidence;
        notes.push(`${r.matched}/${sw.length} words matched ASR`);
      } else {
        const h = alignHeuristic(sw, c.duration, await detectSilences(c.path, ff));
        timings = h.timings;
        conf = h.confidence;
        notes.push(h.note);
      }
      if (ranks[conf] < ranks[worst]) worst = conf;
      sw.forEach((w, i) => words.push({ text: w.text, start: Math.round((c.start + timings[i].start) * 1000) / 1000, end: Math.round((c.start + timings[i].end) * 1000) / 1000, section_id: w.section_id }));
    }
    const prev = this.engine.getContent(captionId) as CaptionTrack | null;
    const track: CaptionTrack = { lang: a.lang_code!, method: method === 'asr' ? 'asr-assisted' : 'heuristic', confidence: worst, note: [...new Set(notes)].join('; '), audio_ref: layout.chunks.map((c) => c.clip_id), duration: layout.total, words, style: prev?.style ?? DEFAULT_STYLE };
    return this.save(captionId, track, { actor: 'user', reopen: opts.reopen });
  }

  /** Write .srt/.vtt sidecars and the canonical track JSON into the project folder. */
  async exportSubtitles(captionId: string) {
    const a = this.engine.get(captionId);
    const track = this.engine.getContent(captionId) as CaptionTrack | null;
    if (a.kind !== 'caption' || !track) throw new EngineError('NO_VERSION', 'No caption track to export');
    const dir = join(this.config.root, 'projects', `proj_${a.project_id}`, 'captions');
    await mkdir(join(dir, 'exports'), { recursive: true });
    await mkdir(join(dir, 'tracks'), { recursive: true });
    const srt = toSrt(track.words);
    const vtt = toVtt(track.words);
    await writeFile(join(dir, 'exports', `${track.lang}.srt`), srt, 'utf8');
    await writeFile(join(dir, 'exports', `${track.lang}.vtt`), vtt, 'utf8');
    await writeFile(join(dir, 'tracks', `${track.lang}.json`), JSON.stringify(track, null, 2), 'utf8');
    // Record the export as a reviewable step (it depends on the captions, so caption edits invalidate it).
    const rec = this.engine.list(a.project_id, { kind: 'subtitle_export', lang_code: track.lang })[0];
    if (rec && rec.state !== 'approved') this.engine.saveVersion(rec.id, { srt: `captions/exports/${track.lang}.srt`, vtt: `captions/exports/${track.lang}.vtt`, caption_version: a.current_version_id, words: track.words.length }, { actor: 'user' });
    return { srt, vtt, files: [`captions/exports/${track.lang}.srt`, `captions/exports/${track.lang}.vtt`, `captions/tracks/${track.lang}.json`] };
  }

  /** `look`: a video-wide style to set, null to remove it, left out to keep it. */
  buildComposition(compId: string, opts: { reopen?: boolean; effects?: string; look?: unknown } = {}) {
    let change = {};
    if (opts.look !== undefined) {
      const all = { ...(this.engine.getContent(compId) as Timeline | null)?.overrides_all } as Record<string, unknown>;
      applyDirection(all, { look: opts.look });
      change = { overrides_all: all };
    }
    return { ...this.save(compId, this.render.build(compId, opts.effects, change), { actor: 'user', reopen: opts.reopen }) };
  }

  /** Give the other languages and formats of this video the same camera, transition and style overrides. */
  copyDirection(compId: string, opts: { reopen?: boolean } = {}) {
    const source = this.engine.get(compId);
    if (source.kind !== 'composition') throw new EngineError('VALIDATION', 'Not a composition artifact');
    const from = validateTimelineShape(this.engine.getContent(compId));
    const keys = ['camera', 'transition', 'look'] as const;
    const copied: string[] = [];
    const skipped: { label: string; reason: string }[] = [];
    for (const comp of this.engine.list(source.project_id, { kind: 'composition' })) {
      if (comp.id === compId) continue;
      const to = this.engine.getContent(comp.id) as Timeline | null;
      if (!to) { skipped.push({ label: comp.label, reason: 'not built yet' }); continue; }
      const overrides: Record<string, Record<string, unknown>> = {};
      for (const id of new Set([...Object.keys(to.overrides), ...Object.keys(from.overrides)])) {
        const keep: Record<string, unknown> = { ...to.overrides[id] };
        for (const k of keys) {
          delete keep[k];
          const v = from.overrides[id]?.[k];
          if (v !== undefined) keep[k] = v;
        }
        if (Object.keys(keep).length) overrides[id] = keep;
      }
      try {
        const next = this.render.build(comp.id, from.effects ?? 'none', { overrides: overrides as Timeline['overrides'], overrides_all: from.overrides_all ?? {} });
        this.save(comp.id, next, { actor: 'user', reopen: opts.reopen });
        copied.push(comp.label);
      } catch (e) {
        skipped.push({ label: comp.label, reason: (e as Error).message });
      }
    }
    return { copied, skipped };
  }

  setSceneOverride(compId: string, sceneId: string, override: { crop?: { x: number; y: number; w: number; h: number }; caption_y_pct?: number | null; camera?: unknown; transition?: unknown; look?: unknown }, opts: { reopen?: boolean } = {}) {
    const tl = validateTimelineShape(this.engine.getContent(compId));
    const cur = { ...(tl.overrides[sceneId] ?? {}) } as Record<string, unknown>;
    if (override.crop !== undefined) {
      const c = override.crop;
      if (!(c && c.w > 0.05 && c.h > 0.05 && c.x >= 0 && c.y >= 0 && c.x + c.w <= 1.0001 && c.y + c.h <= 1.0001)) throw new EngineError('VALIDATION', 'crop must be normalized x,y,w,h inside the image');
      cur.crop = c;
    }
    if (override.caption_y_pct !== undefined) {
      if (override.caption_y_pct === null) delete cur.caption_y_pct;
      else if (!(override.caption_y_pct >= 0.2 && override.caption_y_pct <= 0.98)) throw new EngineError('VALIDATION', 'caption_y_pct must be between 0.2 and 0.98');
      else cur.caption_y_pct = override.caption_y_pct;
    }
    const index = tl.scenes.findIndex((s) => s.scene_id === sceneId);
    if (index < 0) throw new EngineError('NOT_FOUND', `Scene ${sceneId} is not in this timeline`);
    if (override.transition && index === 0) throw new EngineError('VALIDATION', 'The first scene has no incoming transition');
    applyDirection(cur, override);
    const overrides = { ...tl.overrides, [sceneId]: cur };
    if (!Object.keys(cur).length) delete overrides[sceneId];
    // rebuild with the new overrides, so caption placement, camera and transitions all pick up the change
    return this.save(compId, this.render.build(compId, undefined, { overrides }), { actor: 'user', reopen: opts.reopen });
  }

  /** Camera, transition and style for every scene of one video. Scene overrides and the person's storyboard edits still win. */
  setCompositionOverride(compId: string, override: { camera?: unknown; transition?: unknown; look?: unknown }, opts: { reopen?: boolean } = {}) {
    if (this.engine.get(compId).kind !== 'composition') throw new EngineError('VALIDATION', 'Not a composition artifact');
    const tl = validateTimelineShape(this.engine.getContent(compId));
    const all = { ...tl.overrides_all } as Record<string, unknown>;
    applyDirection(all, override);
    return this.save(compId, this.render.build(compId, undefined, { overrides_all: all }), { actor: 'user', reopen: opts.reopen });
  }

  async renderComposition(compId: string, variants: ('captioned' | 'clean')[], opts: RenderOptions & { reopen?: boolean } = {}) {
    const comp = this.engine.get(compId);
    if (comp.kind !== 'composition') throw new EngineError('VALIDATION', 'Not a composition artifact');
    const finalArt = this.engine.list(comp.project_id, { kind: 'final_render', lang_code: comp.lang_code ?? undefined, format: comp.format ?? undefined })[0];
    if (finalArt?.state === 'approved' && !opts.reopen) throw new EngineError('PROTECTED', 'The final render is approved; pass reopen to render again');
    if (this.render.isStale(compId)) throw new EngineError('VALIDATION', 'The timeline is out of date; rebuild it before rendering');
    const requireCurrent = () => {
      if (this.engine.get(compId).current_version_id !== comp.current_version_id || this.render.isStale(compId)) {
        throw new EngineError('STALE', 'The composition changed during this render. Start a new render from the current timeline.');
      }
      if (finalArt && this.engine.get(finalArt.id).state === 'approved' && !opts.reopen) {
        throw new EngineError('PROTECTED', 'The final render is approved; pass reopen to render again');
      }
    };
    const result = await this.render.render(compId, variants, { ...opts, beforeStart: requireCurrent });
    requireCurrent();
    if (finalArt) {
      const prev = (this.engine.getContent(finalArt.id) as { renders?: Record<string, unknown>[] } | null)?.renders ?? [];
      const latest = new Map<string, Record<string, unknown>>(prev.map((r) => [String(r.variant), r]));
      for (const r of result.renders) latest.set(r.variant, { render_id: r.id, variant: r.variant, rel_path: r.rel_path, sha256: r.sha256, duration_seconds: r.duration_seconds, width: r.width, height: r.height });
      this.save(finalArt.id, { renders: [...latest.values()], timeline_hash: result.renders[0].timeline_hash, composition_version: comp.current_version_id }, { actor: 'user', reopen: opts.reopen });
    }
    return result;
  }

  deletionPreview(...a: Parameters<ProjectLifecycle['deletionPreview']>) {
    return this.lifecycle.deletionPreview(...a);
  }

  deleteProject(...a: Parameters<ProjectLifecycle['deleteProject']>) {
    return this.lifecycle.deleteProject(...a);
  }



}
