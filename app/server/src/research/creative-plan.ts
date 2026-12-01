import { EngineError, canonical } from '../engine.ts';
import type { Artifact } from '../engine.ts';
import { ensureAnimationDirection } from '../pipeline.ts';
import { ulid } from '../../../shared/src/index.ts';
import { mergeDrafts } from './direction-writer.ts';
import { endingMotion } from '../studios/ending.ts';
import { readSettings } from '../animation/service.ts';
import { adaptLanguage } from './adapter.ts';
import { artifactImpact } from '../scene-status.ts';
import type { JobCtx } from '../jobs.ts';
import type { Studio } from '../services.ts';
import type { StoryboardContent } from '../studios/storyboard.ts';
import type { AnimationDirectionContent } from '../studios/animation-direction.ts';
import type { ScriptContent } from '../studios/script.ts';

/**
 * Creative Studio: Script, Languages, Storyboard and Animation Direction as one connected plan (V3-UI-07).
 * Nothing here is a new source of truth: it coordinates the existing writers and artifacts, which keep their own schemas, versions,
 * approvals and dependency edges. Scene ids come from the storyboard and are the same ids the direction plan uses. Planning only: no
 * artwork, rigging or animation is generated. AI output is never approved here.
 */
// The languages stage drafts the version in the script's own language as an exact copy (no AI request) and asks the selected AI to adapt
// the script into each other required language. Optional languages are left alone, so nothing is spent on them.
export const CREATIVE_STAGES = ['script', 'languages', 'storyboard', 'direction'] as const;
export type CreativeStage = (typeof CREATIVE_STAGES)[number];
const LABEL: Record<CreativeStage, string> = { script: 'Script', languages: 'Languages', storyboard: 'Storyboard', direction: 'Animation Direction' };

export interface Snapshot {
  id: string; at: string;
  config: { seconds: number; scenes: number | null; notes: string; formats: string[]; cinematic: unknown; animatedSvg: ReturnType<typeof readSettings>; direction: { preset: string; intensity: string }; languages: { code: string; base: boolean; required: boolean }[]; ending?: string };
  fingerprints: { script: string; storyboard: string; direction: string };
}

export interface CreativeOptions {
  stages?: unknown;
  /** configuration to save first (seconds, scenes, notes, optionalLanguages, direction, cinematic, animatedSvg) */
  config?: Record<string, unknown>;
  seconds?: unknown;
  scenes?: unknown;
  notes?: string;
  /** limit storyboard and direction work to these scenes (selective regeneration) */
  sceneIds?: unknown;
  /** the person confirmed replacing existing content of the chosen stages */
  replace?: boolean;
  /** the person confirmed reopening approved work */
  reopen?: boolean;
  ai?: { script?: unknown; direction?: unknown };
}

const bad = (m: string, details?: unknown): never => { throw new EngineError('VALIDATION', m, details); };

export class CreativePlan {
  s: Studio;
  constructor(s: Studio) { this.s = s; }

  private parts(projectId: string) {
    const e = this.s.engine;
    const [base] = e.list(projectId, { kind: 'script_base' });
    const [sb] = e.list(projectId, { kind: 'storyboard' });
    if (!base || !sb) throw new EngineError('NOT_FOUND', 'This project has no script or storyboard');
    const dirId = ensureAnimationDirection(e, projectId);
    const dir = dirId ? e.get(dirId) : undefined;
    if (!dir) throw new EngineError('NOT_FOUND', 'This project has no animation direction');
    return { base, sb, dir, langs: e.list(projectId, { kind: 'script_lang' }) };
  }

  private stagesOf(raw: unknown): CreativeStage[] {
    if (raw === undefined) return [...CREATIVE_STAGES];
    if (!Array.isArray(raw) || !raw.length || !raw.every((x) => CREATIVE_STAGES.includes(x as CreativeStage))) return bad(`Stages are any of: ${CREATIVE_STAGES.join(', ')}`);
    return CREATIVE_STAGES.filter((x) => (raw as string[]).includes(x));
  }

  /** The language the base script is, or is about to be, written in. */
  private baseLang(projectId: string, p: ReturnType<CreativePlan['parts']>, stages: CreativeStage[]): string {
    const written = stages.includes('script') ? undefined : (this.s.engine.getContent(p.base.id) as ScriptContent | null)?.lang;
    return written ?? this.s.engine.getProject(projectId).languages[0]!;
  }

  /** The artifacts a stage writes. */
  private artifactsOf(projectId: string, stage: CreativeStage, p: ReturnType<CreativePlan['parts']>, stages: CreativeStage[]): Artifact[] {
    if (stage === 'languages') {
      const lang = this.baseLang(projectId, p, stages);
      const optional = this.s.creativeConfig.config(projectId).optionalLanguages;
      return p.langs.filter((l) => l.lang_code === lang || !optional.includes(l.lang_code ?? ''));
    }
    return [stage === 'script' ? p.base : stage === 'storyboard' ? p.sb : p.dir];
  }

  /** What running these stages would replace and what it would send back for revision. Reads only: no AI request, nothing changes. */
  impact(projectId: string, o: { stages?: unknown; sceneIds?: unknown } = {}) {
    const p = this.parts(projectId);
    const stages = this.stagesOf(o.stages);
    const sceneIds = Array.isArray(o.sceneIds) ? (o.sceneIds as string[]) : undefined;
    const seen = new Set<string>();
    const targets = stages.map((st) => ({ st, arts: this.artifactsOf(projectId, st, p, stages) })).filter((t) => t.arts.length);
    const downstream = targets.flatMap((t) => t.arts.flatMap((a) => artifactImpact(this.s.engine, a.id))).filter((i) => !seen.has(i.id) && seen.add(i.id));
    const items = targets.map(({ st, arts }) => {
      const approved = arts.some((a) => a.state === 'approved');
      return { stage: st, label: LABEL[st], artifact_id: arts[0]!.id, state: approved ? 'approved' : arts[0]!.state, has_content: arts.some((a) => !!a.current_version_id), approved, scoped_to_scenes: st !== 'script' && sceneIds ? sceneIds.length : null };
    });
    return {
      stages: items,
      replaces: items.filter((i) => i.has_content).map((i) => i.stage),
      needs_reopen: items.filter((i) => i.approved).map((i) => i.stage),
      downstream: downstream.filter((d) => !targets.some((t) => t.arts.some((a) => a.id === d.id))),
      note: 'Only artifacts that depend on a replaced stage are sent back for revision; a provider change alone invalidates nothing.',
    };
  }

  /**
   * Queue the plan. Saves any configuration sent with it (validated, one authoritative copy), checks everything that can be checked without
   * spending a request, and freezes the settings and AI pins this run will use in an immutable snapshot stored on the job. Retries reuse the
   * snapshot, so settings changed afterwards never leak into an existing run.
   */
  start(projectId: string, o: CreativeOptions = {}) {
    const p = this.parts(projectId);
    const stages = this.stagesOf(o.stages);
    const e = this.s.engine;
    const busy = e.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE project_id = ? AND kind = 'creative_plan' AND state IN ('queued','running')").get(projectId) as { n: number };
    if (busy.n) throw new EngineError('BUSY', 'A creative plan is already being generated for this project. Wait for it or cancel it.');
    const patch: Record<string, unknown> = { ...(o.config ?? {}), ...(o.seconds !== undefined ? { seconds: o.seconds } : {}), ...(o.scenes !== undefined ? { scenes: o.scenes } : {}), ...(o.notes !== undefined ? { notes: o.notes } : {}) };
    const cfg = Object.keys(patch).length ? this.s.creativeConfig.save(projectId, patch) : this.s.creativeConfig.config(projectId);
    if (cfg.issues.length) bad(cfg.issues[0], { issues: cfg.issues });
    const writer = { formats: cfg.formats, cinematic: cfg.cinematic, animation: cfg.animatedSvg, ending: cfg.ending };
    if (stages.includes('script')) this.s.writer.prompt(p.base.id, { seconds: cfg.seconds, scenes: cfg.picked ?? undefined, notes: cfg.notes || undefined, config: writer }); // validates the brief and the approved research
    else if (!p.base.current_version_id && stages.some((x) => x !== 'script')) throw new EngineError('NO_VERSION', 'Write or generate the script first: the storyboard and direction are planned from it.');
    if (!stages.includes('script') && stages.includes('direction') && !stages.includes('storyboard') && !p.sb.current_version_id) throw new EngineError('NO_VERSION', 'Draft the storyboard first: the direction is planned from its scenes.');
    const sceneIds = o.sceneIds === undefined ? undefined : (Array.isArray(o.sceneIds) && o.sceneIds.every((x) => typeof x === 'string') ? [...new Set(o.sceneIds as string[])] : bad('sceneIds must be a list of scene ids'));
    if (sceneIds) {
      const known = new Set(((e.getContent(p.sb.id) as StoryboardContent | null)?.scenes ?? []).map((x) => x.scene_id));
      if (stages.includes('script')) bad('Scene-level regeneration applies to the storyboard and direction. The script is regenerated as a whole.');
      if (!sceneIds.every((id) => known.has(id))) bad('Unknown scene');
    }
    // existing work is replaced only on explicit confirmation, approved work only after reopening it
    const existing = stages.filter((st) => this.artifactsOf(projectId, st, p, stages).some((a) => a.current_version_id));
    if (existing.length && o.replace !== true) bad(`${existing.map((x) => LABEL[x]).join(' and ')} already ${existing.length === 1 ? 'has' : 'have'} content. Confirm replacing it to continue.`, { replaces: existing });
    const approved = stages.filter((st) => this.artifactsOf(projectId, st, p, stages).some((a) => a.state === 'approved'));
    if (approved.length && o.reopen !== true) throw new EngineError('PROTECTED', `${approved.map((x) => LABEL[x]).join(' and ')} ${approved.length === 1 ? 'is' : 'are'} approved. Confirm reopening to replace ${approved.length === 1 ? 'it' : 'them'} (the approved version stays in history).`, { approved });
    const ais: Record<string, unknown> = {};
    if (stages.includes('script')) ais.script = this.s.pinAI('script', (o.ai?.script ?? undefined) as never);
    if (stages.includes('direction') && cfg.animatedSvg.mode !== 'static') ais.direction = this.s.pinAI('direction', (o.ai?.direction ?? undefined) as never);
    const toAdapt = stages.includes('languages') && this.artifactsOf(projectId, 'languages', p, stages).some((l) => l.lang_code !== this.baseLang(projectId, p, stages));
    if (toAdapt) ais.languages = this.s.pinAI('script', (o.ai?.script ?? undefined) as never);
    const snapshot = {
      id: ulid(), at: new Date().toISOString(),
      config: { seconds: cfg.seconds, scenes: cfg.picked, notes: cfg.notes, formats: cfg.formats, cinematic: cfg.cinematic, animatedSvg: cfg.animatedSvg, direction: { preset: cfg.direction.preset, intensity: cfg.direction.intensity }, languages: cfg.languages, ending: cfg.ending },
      fingerprints: cfg.fingerprints,
    };
    const params = { stages, sceneIds, replace: o.replace === true, reopen: o.reopen === true, ais, snapshot };
    const job = this.s.jobs.enqueue('creative_plan', { projectId, artifactId: p.base.id, params });
    return { job, stages, snapshot_id: snapshot.id, impact: this.impact(projectId, { stages, sceneIds }) };
  }

  /** The job body: each stage is checkpointed, so a retry resumes after the last stage that finished and never repeats it. Uses only the job's snapshot. */
  async run(ctx: JobCtx) {
    const prm = ctx.params as { stages: CreativeStage[]; sceneIds?: string[]; replace?: boolean; reopen?: boolean; ais: Record<string, { provider: string; model: string | null; reasoning?: string | null }>; snapshot: Snapshot };
    const snap = prm.snapshot, cfg = snap.config;
    const projectId = ctx.job.project_id;
    const done: { stage: CreativeStage; summary: Record<string, unknown> }[] = [];
    const total = prm.stages.length;
    const guard = () => { if (ctx.signal.aborted) throw new EngineError('CANCELLED', 'Cancelled'); };
    const mode = cfg.animatedSvg.mode;
    for (const [i, stage] of prm.stages.entries()) {
      guard();
      const p = this.parts(projectId);
      const at = (f: number, msg: string) => ctx.progress((i + f) / total, `Step ${i + 1} of ${total}: ${LABEL[stage]}. ${msg}`);
      at(0, 'Starting.');
      if (stage === 'script') {
        // never switch provider, model or effort silently: the plan runs with what was pinned when it was queued
        const pin = prm.ais.script, now = this.s.pinAI('script');
        if (!pin || canonical((pin as {workflow?:unknown}).workflow ?? null) !== canonical(now.workflow ?? null) || pin.provider !== now.provider || (pin.model ?? null) !== (now.model ?? null) || (pin.reasoning ?? null) !== (now.reasoning ?? null)) throw new EngineError('PROVIDER_ERROR', 'The AI provider, model or effort changed after this plan was queued. Nothing was sent. Start it again with the one you want.');
        const r = await ctx.checkpoint('creative:script', { seconds: cfg.seconds, scenes: cfg.scenes, notes: cfg.notes, snapshot: snap.fingerprints.script }, async () => {
          at(0.1, 'Writing the script with the selected AI provider.');
          // the request is abortable: cancelling stops it, and nothing is saved for a request that did not finish
          const w = await this.s.writer.generate(p.base.id, { seconds: cfg.seconds, scenes: cfg.scenes ?? undefined, notes: cfg.notes || undefined, reopen: prm.reopen, signal: ctx.signal, jobId: ctx.job.id, config: { formats: cfg.formats, cinematic: cfg.cinematic, animation: cfg.animatedSvg, ending: cfg.ending as never } });
          return { sections: w.sections, requested: w.requested ?? null };
        });
        this.s.creativeConfig.markGenerated(projectId, 'script', snap.fingerprints.script);
        done.push({ stage, summary: r });
      } else if (stage === 'languages') {
        const base = this.s.engine.getContent(p.base.id) as ScriptContent | null;
        if (!base) throw new EngineError('NO_VERSION', 'There is no script to draft language versions from');
        const same = p.langs.filter((l) => l.lang_code === base.lang);
        // which languages are required is part of the run's snapshot
        const optional = new Set((cfg.languages ?? []).filter((l) => !l.required).map((l) => l.code));
        const others = p.langs.filter((l) => l.lang_code !== base.lang);
        const adapt = others.filter((l) => !optional.has(l.lang_code ?? ''));
        // a missing or changed AI choice is refused before anything is written or sent
        if (adapt.length && !prm.ais.languages) throw new EngineError('PROVIDER_ERROR', 'A language was added after this plan was queued. Start the languages step again.');
        await ctx.checkpoint('creative:languages', { base: p.base.current_version_id }, async () => {
          at(0.1, 'Copying the script into its own language version (no AI request).');
          if (same.some((l) => l.state === 'approved') && !prm.reopen) throw new EngineError('PROTECTED', 'The language version is approved');
          for (const l of same) this.s.engine.saveVersion(l.id, this.s.copyOfBase(base.lang, p.base, base), { actor: 'system', reopen: prm.reopen });
          return { drafted: same.length };
        });
        for (const [n, l] of adapt.entries()) {
          guard();
          // one checkpoint per language, so a retry never pays again for a finished one
          await ctx.checkpoint(`creative:languages:${l.lang_code}`, { base: p.base.current_version_id, pin: prm.ais.languages }, async () => {
            const ai = this.s.resolvePinnedAI(prm.ais.languages, 'script');
            at(0.2 + (0.8 * n) / adapt.length, `Adapting the script into ${this.s.getLocale(l.lang_code!)?.name ?? l.lang_code} with the selected AI provider.`);
            await adaptLanguage(this.s, l.id, { ...ai, notes: cfg.notes || undefined, reopen: prm.reopen, signal: ctx.signal, jobId: ctx.job.id });
            return { lang: l.lang_code };
          });
        }
        done.push({ stage, summary: { drafted: same.length, adapted: adapt.map((l) => l.lang_code), requests: adapt.length, skipped_optional: others.filter((l) => !adapt.includes(l)).map((l) => l.lang_code) } });
      } else if (stage === 'storyboard') {
        const r = await ctx.checkpoint('creative:storyboard', { sceneIds: prm.sceneIds ?? null, snapshot: snap.fingerprints.storyboard }, async () => {
          const base = this.s.engine.getContent(p.base.id) as ScriptContent | null;
          if (!base) throw new EngineError('NO_VERSION', 'There is no script to plan scenes from');
          if (p.sb.state === 'approved' && !prm.reopen) throw new EngineError('PROTECTED', 'The storyboard is approved');
          at(0.2, 'Planning scenes from the script (no AI request).');
          let detail: Record<string, number> = {};
          if (prm.sceneIds && p.sb.current_version_id) detail = { redrafted: this.s.redraftStoryboardScenes(p.sb.id, prm.sceneIds, { draft: true, cinematic: cfg.cinematic, ending: cfg.ending as never }).redrafted };
          else {
            const out = this.s.reconcileStoryboard(p.sb.id, undefined, { draft: true, cinematic: cfg.cinematic, ending: cfg.ending as never }) as { kept?: number; dropped?: number; added?: number };
            const total = (this.s.engine.getContent(p.sb.id) as StoryboardContent).scenes.length;
            detail = { kept: out.kept ?? 0, dropped: out.dropped ?? 0, added: out.added ?? total };
          }
          const sb = this.s.engine.getContent(p.sb.id) as StoryboardContent;
          return { scenes: sb.scenes.length, ...detail };
        });
        this.s.creativeConfig.markGenerated(projectId, 'storyboard', snap.fingerprints.storyboard);
        done.push({ stage, summary: r });
      } else {
        const sb = this.s.engine.getContent(p.sb.id) as StoryboardContent | null;
        if (!sb?.scenes?.length) throw new EngineError('NO_VERSION', 'There are no storyboard scenes to plan motion for');
        const current = this.s.engine.getContent(p.dir.id) as AnimationDirectionContent | null;
        const planned = new Set((current?.scenes ?? []).map((x) => x.scene_id));
        const all = sb.scenes.map((x) => x.scene_id!).filter(Boolean);
        // replacing: every scene in scope; otherwise only scenes with no plan yet
        const ids = prm.sceneIds ?? (prm.replace ? all : all.filter((id) => !planned.has(id)));
        if (!ids.length) { done.push({ stage, summary: { drafted: 0, note: 'Every scene already has a plan' } }); continue; }
        const profile = cfg.direction;
        if (mode === 'static') {
          // static projects need no motion plan from an AI: every scene in scope is planned as a still, locally
          const r = await ctx.checkpoint('creative:direction', { ids, mode, snapshot: snap.fingerprints.direction }, async () => {
            if (p.dir.state === 'approved' && !prm.reopen) throw new EngineError('PROTECTED', 'The animation direction is approved');
            const merged = mergeDrafts(current, ids.map((scene_id) => ({ scene_id, mode: 'static' as const })), true);
            if (!current) merged.content.profile = { intensity: profile.intensity as never, ...(profile.preset !== 'natural' ? { preset: profile.preset as never } : {}) };
            this.s.save(p.dir.id, merged.content, { actor: 'system', reopen: prm.reopen });
            return { drafted: merged.applied.length, local: merged.applied.length, requests: 0, note: 'Static project: scenes planned as stills without an AI request' };
          });
          done.push({ stage, summary: r });
        } else {
          const a = cfg.animatedSvg;
          const on = (v: boolean) => (v ? 'on' : 'off');
          const scriptDoc = this.s.engine.getContent(p.base.id) as ScriptContent | null;
          const ending = endingMotion(cfg.ending === 'automatic' ? scriptDoc?.ending_style : (cfg.ending as never), this.s.engine.getProject(projectId).category, scriptDoc?.title);
          const prefs = `visual mode ${a.mode}; animation complexity ${a.complexity}; character animation ${on(a.character)}; environment animation ${on(a.environment)}; dialogue and lip-sync ${on(a.dialogue)}; camera motion ${on(a.camera)}; motion profile ${profile.preset}, intensity ${profile.intensity}. For the last scene, ${ending}.${a.mode === 'mixed' ? ' Animate only the scenes that benefit; leave the rest still.' : ''}`;
          const r = await this.s.directionWriter.run({ ...ctx, progress: (f: number, msg?: string) => at(f, msg ?? ''), params: { directionId: p.dir.id, sceneIds: ids, overwrite: prm.replace === true || !!prm.sceneIds, fresh: prm.replace === true || !!prm.sceneIds, reopen: prm.reopen === true, ai: prm.ais.direction, prefs, profile } } as JobCtx);
          done.push({ stage, summary: r as Record<string, unknown> });
        }
        this.s.creativeConfig.markGenerated(projectId, 'direction', snap.fingerprints.direction);
      }
      at(1, 'Finished.');
    }
    const p = this.parts(projectId);
    const scenes = ((this.s.engine.getContent(p.sb.id) as StoryboardContent | null)?.scenes ?? []).length;
    const u = this.s.engine.db.prepare('SELECT COUNT(*) AS calls, SUM(input_tokens) AS input, SUM(output_tokens) AS output, SUM(CASE WHEN total_tokens IS NULL THEN 1 ELSE 0 END) AS unreported FROM ai_usage WHERE job_id = ?').get(ctx.job.id) as { calls: number; input: number | null; output: number | null; unreported: number | null };
    return { stages: done, scenes, usage: { requests: u.calls, input_tokens: u.input, output_tokens: u.output, requests_without_token_counts: u.unreported ?? 0 }, next: 'Review the plan and approve it yourself. Nothing was approved.' };
  }

  /**
   * One review across the three outputs, keyed by the storyboard's scene ids (the ids the direction plan and every later asset use).
   * Reads only; no AI request.
   */
  scenes(projectId: string) {
    const p = this.parts(projectId);
    const e = this.s.engine;
    const script = e.getContent(p.base.id) as ScriptContent | null;
    const sb = e.getContent(p.sb.id) as StoryboardContent | null;
    const dir = e.getContent(p.dir.id) as AnimationDirectionContent | null;
    const sections = new Map((script?.sections ?? []).map((x) => [x.id, x]));
    const plans = new Map((dir?.scenes ?? []).map((x) => [x.scene_id, x]));
    const scenes = (sb?.scenes ?? []).map((sc, i) => {
      const sec = sections.get(sc.script_segment_id);
      const plan = plans.get(sc.scene_id!);
      return {
        scene_id: sc.scene_id,
        n: i + 1,
        title: sc.title,
        script: sec ? { section_id: sec.id, kind: sec.kind, text: sec.text } : null,
        storyboard: { visual_description: sc.visual_description, camera: sc.camera?.movement ?? null, seconds: sc.target_duration ?? null, transition: sc.transition_in ?? null },
        direction: plan ? { mode: plan.mode, camera: plan.camera?.movement ?? null, beats: plan.beats?.length ?? 0, interactions: plan.interactions?.length ?? 0, has_plan: true } : { has_plan: false },
        stale: !sec,
      };
    });
    const covered = new Set((sb?.scenes ?? []).map((x) => x.script_segment_id));
    const state = (a: Artifact) => ({ id: a.id, state: a.state, has_content: !!a.current_version_id });
    return {
      script: state(p.base), storyboard: state(p.sb), direction: state(p.dir), languages: p.langs.map((l) => ({ ...state(l), lang: l.lang_code })),
      scenes,
      uncovered_sections: (script?.sections ?? []).filter((x) => x.text?.trim() && !covered.has(x.id)).map((x) => x.id),
      stale_scenes: scenes.filter((x) => x.stale).map((x) => x.scene_id),
      unplanned_scenes: scenes.filter((x) => !x.direction.has_plan).map((x) => x.scene_id),
    };
  }

  /**
   * "Approve Creative Plan": the person's own explicit approval of every eligible artifact in dependency order (script, languages with
   * content, storyboard, direction). Each one still passes its own readiness checks; the first that fails stops the run and is reported, and
   * everything approved before it stays approved. Only reachable from the user's HTTP action; AI never calls this.
   */
  async approve(projectId: string) {
    const p = this.parts(projectId);
    const e = this.s.engine;
    const optional = this.s.creativeConfig.config(projectId).optionalLanguages;
    const order = [p.base, ...p.langs.filter((l) => !optional.includes(l.lang_code ?? '')), p.sb, p.dir];
    const approved: string[] = [], skipped: { id: string; label: string; reason: string }[] = p.langs.filter((l) => optional.includes(l.lang_code ?? '')).map((l) => ({ id: l.id, label: l.label, reason: 'optional language (not required)' }));
    for (const a0 of order) {
      const a = e.get(a0.id);
      if (a.state === 'approved') { skipped.push({ id: a.id, label: a.label, reason: 'already approved' }); continue; }
      if (!a.current_version_id) return { approved, skipped, stopped: { id: a.id, label: a.label, errors: ['Nothing to approve yet: it has no content.'] } };
      try {
        if (['needs_revision', 'rejected', 'failed'].includes(a.state)) this.s.save(a.id, e.getContent(a.id), { actor: 'user' }); // resumes it unchanged, as the stage's own approve button does
        if (e.get(a.id).state !== 'awaiting_review') await this.s.submit(a.id, 'user'); // runs the stage's readiness checks
        this.s.approve(a.id);
        approved.push(a.label);
      } catch (err) {
        const ee = err as EngineError;
        return { approved, skipped, stopped: { id: a.id, label: a.label, errors: Array.isArray(ee.details) && ee.details.length ? (ee.details as string[]) : [ee.message] } };
      }
    }
    return { approved, skipped, stopped: null };
  }
}
