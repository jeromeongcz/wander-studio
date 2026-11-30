import { createHash } from 'node:crypto';
import { EngineError } from '../engine.ts';
import { creativeStatus } from '../../../shared/src/creative.ts';
import type { CreativeSettings, CreativeStatus } from '../../../shared/src/creative.ts';
import { readSettings } from '../animation/service.ts';
import { validateCinematic } from '../studios/direction.ts';
import { PROFILE_RULES } from '../studios/animation-direction.ts';
import type { AnimationDirectionContent } from '../studios/animation-direction.ts';
import { ENDING_IDS, ENDINGS, isEnding } from '../studios/ending.ts';
import type { EndingId } from '../studios/ending.ts';
import { checkScenes, checkSeconds, maxScenes, beatsFor } from './scriptwriter.ts';
import type { Studio } from '../services.ts';

/**
 * The one project configuration for Creative Studio. Nothing here is a second copy: video length, scene count, notes, optional languages and
 * the default motion profile live under `settings.creative`; formats, Cinematic Direction and the illustration/animation settings stay where
 * they always were (`formats`, `cinematic`, `animatedSvg`) and are read and written through their existing validation. Saving a setting never
 * regenerates anything and never changes an artifact's state; it only lets the stale check say which outputs were made with other settings.
 */
export interface CreativeStored extends CreativeSettings {
  direction?: { preset?: string; intensity?: string };
  /** how the final scene ends; absent means Automatic */
  ending?: EndingId;
  /** fingerprints of the settings each stage was last generated with (set by Creative Studio runs) */
  basis?: Partial<Record<'script' | 'storyboard' | 'direction', string>>;
}

const INTENSITIES = ['subtle', 'medium', 'strong'];
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 16);
const bad = (m: string): never => { throw new EngineError('VALIDATION', m); };

/** Settings used by Creative Studio itself, and settings only saved for Visuals & Animation (so the person can see which is which). */
export const APPLIES_NOW = ['Ending style', 'Video length', 'Scene count', 'Writer instructions', 'Video dimensions', 'Cinematic Direction', 'Visual generation mode', 'Visual art style', 'Custom art direction', 'Animation complexity', 'Character, environment, dialogue and camera animation', 'Motion profile and intensity', 'Required languages'];
export const APPLIES_LATER = ['Illustration quality', 'Animation frame rate', 'Generation strategy', 'Illustration detail', 'Advanced shading', 'Optional generation passes', 'Output tokens per text request', 'Automatic correction limit', 'Rendered artwork review and its fallback', 'Reuse of approved assets'];

export class CreativeConfig {
  s: Studio;
  constructor(s: Studio) { this.s = s; }

  private stored(projectId: string): CreativeStored | undefined {
    return (this.s.engine.getProject(projectId).settings as { creative?: CreativeStored }).creative;
  }

  /** Everything a run needs, validated. `issues` lists what is wrong; the rest is usable even when it is not. */
  config(projectId: string) {
    const e = this.s.engine;
    const project = e.getProject(projectId);
    const st = this.stored(projectId);
    const [base] = e.list(projectId, { kind: 'script_base' });
    const written = base?.current_version_id ? (e.getContent(base.id) as { target_seconds?: number } | null) : null;
    const issues: string[] = [];
    const seconds = st?.seconds ?? written?.target_seconds ?? 45;
    try { checkSeconds(seconds); } catch (x) { issues.push((x as Error).message); }
    const picked = st?.scenes ?? null;
    let scenes = beatsFor(Number.isInteger(seconds) ? seconds : 45);
    try { scenes = checkScenes(picked, seconds); } catch (x) { if (!issues.length) issues.push((x as Error).message); }
    const formats = (project.settings.formats as string[] | undefined) ?? ['vertical_9x16'];
    if (!formats.length) issues.push('Choose at least one video dimension');
    let cinematic; try { cinematic = validateCinematic(project.settings.cinematic); } catch (x) { issues.push((x as Error).message); cinematic = validateCinematic(undefined); }
    let animated; try { animated = readSettings((project.settings.animatedSvg ?? {}) as Record<string, unknown>); } catch (x) { issues.push((x as Error).message); animated = readSettings({}); }
    const notes = st?.notes ?? '';
    if (notes.length > 600) issues.push('Writer instructions are limited to 600 characters');
    const [dir] = e.list(projectId, { kind: 'animation_direction' });
    const dirContent = dir?.current_version_id ? (e.getContent(dir.id) as AnimationDirectionContent | null) : null;
    const direction = dirContent?.profile
      ? { preset: dirContent.profile.preset ?? 'natural', intensity: dirContent.profile.intensity, source: 'direction' as const }
      : { preset: st?.direction?.preset ?? 'natural', intensity: st?.direction?.intensity ?? 'medium', source: st?.direction ? 'settings' as const : 'default' as const };
    const ending: EndingId = isEnding(st?.ending) ? st!.ending! : 'automatic';
    const optionalLanguages = (st?.optionalLanguages ?? []).filter((l) => project.languages.includes(l) && l !== project.languages[0]);
    const provider = this.s.llm.active();
    const providerNotes: string[] = [];
    if (animated.textOutputTokenLimit && provider && !(provider as { supportsTextTokenLimit?: boolean }).supportsTextTokenLimit) providerNotes.push(`${provider.name} cannot limit output tokens, so "Output tokens per text request" will not be applied by it.`);
    if (animated.mode !== 'static' && animated.dialogue === false) providerNotes.push('Dialogue and lip-sync are off: scenes with speech will be planned without mouth motion.');
    const fp = this.fingerprints({ seconds, picked, notes, formats, cinematic, animated, direction, ending });
    const basis = st?.basis ?? {};
    return {
      saved: st !== undefined,
      seconds, scenes, picked, per_scene_seconds: Math.round((seconds / scenes) * 10) / 10, max_scenes: Number.isInteger(seconds) ? maxScenes(seconds) : null,
      notes, formats, cinematic, animatedSvg: animated, direction,
      ending, ending_styles: ENDING_IDS.map((id) => ({ id, label: ENDINGS[id].label, description: ENDINGS[id].description })),
      languages: project.languages.map((code: string, i: number) => ({ code, base: i === 0, required: i === 0 || !optionalLanguages.includes(code) })),
      optionalLanguages,
      issues, provider_notes: providerNotes,
      applies_now: APPLIES_NOW, applies_later: APPLIES_LATER,
      fingerprints: fp,
      stale: { script: !!basis.script && basis.script !== fp.script, storyboard: !!basis.storyboard && basis.storyboard !== fp.storyboard, direction: !!basis.direction && basis.direction !== fp.direction },
    };
  }

  /** What each stage was made from. Settings that only matter for Visuals & Animation are left out, so changing them marks nothing stale. */
  private fingerprints(c: { seconds: number; picked: number | null; notes: string; formats: string[]; cinematic: unknown; animated: ReturnType<typeof readSettings>; direction: { preset: string; intensity: string }; ending: EndingId }) {
    const a = c.animated;
    const look = { mode: a.mode, style: a.style, customDirection: a.customDirection };
    const motion = { mode: a.mode, complexity: a.complexity, character: a.character, environment: a.environment, dialogue: a.dialogue, camera: a.camera, preset: c.direction.preset, intensity: c.direction.intensity };
    return {
      script: hash({ ending: c.ending, seconds: c.seconds, scenes: c.picked, notes: c.notes, formats: c.formats, cinematic: c.cinematic, ...look, complexity: a.complexity, character: a.character, environment: a.environment, dialogue: a.dialogue, camera: a.camera }),
      storyboard: hash({ ending: c.ending, formats: c.formats, cinematic: c.cinematic, ...look }),
      direction: hash({ ...motion, ending: c.ending }),
    };
  }

  /** Validate and save. One call persists whatever the person changed, so a generation never starts from unsaved settings. */
  save(projectId: string, patch: Record<string, unknown>) {
    const e = this.s.engine;
    const project = e.getProject(projectId);
    const next: Record<string, unknown> = { ...project.settings };
    const cur: CreativeStored = { ...((project.settings as { creative?: CreativeStored }).creative ?? {}) };
    if (patch.seconds !== undefined) cur.seconds = checkSeconds(patch.seconds);
    if (patch.scenes !== undefined) cur.scenes = patch.scenes === null ? null : checkScenes(patch.scenes, cur.seconds ?? this.config(projectId).seconds);
    if (patch.seconds !== undefined && cur.scenes != null) checkScenes(cur.scenes, cur.seconds!); // a shorter video may no longer fit the chosen scene count
    if (patch.notes !== undefined) {
      if (typeof patch.notes !== 'string' || patch.notes.length > 600) bad('Writer instructions are limited to 600 characters');
      cur.notes = (patch.notes as string).trim();
    }
    if (patch.optionalLanguages !== undefined) {
      if (!Array.isArray(patch.optionalLanguages) || !patch.optionalLanguages.every((l) => typeof l === 'string' && project.languages.includes(l))) bad('Optional languages must be languages of this project');
      if ((patch.optionalLanguages as string[]).includes(project.languages[0])) bad('The base language is always required');
      cur.optionalLanguages = [...new Set(patch.optionalLanguages as string[])];
    }
    if (patch.direction !== undefined) {
      const d = patch.direction as { preset?: unknown; intensity?: unknown };
      if (!d || typeof d !== 'object') bad('Motion preferences must be an object');
      if (d.preset !== undefined && !(d.preset as string in PROFILE_RULES)) bad('Unknown motion profile');
      if (d.intensity !== undefined && !INTENSITIES.includes(d.intensity as string)) bad('Motion intensity is subtle, medium or strong');
      cur.direction = { ...cur.direction, ...(d.preset !== undefined ? { preset: d.preset as string } : {}), ...(d.intensity !== undefined ? { intensity: d.intensity as string } : {}) };
    }
    if (patch.ending !== undefined) {
      if (!isEnding(patch.ending)) bad(`Ending style is one of: ${ENDING_IDS.join(', ')}`);
      cur.ending = patch.ending as EndingId;
    }
    if (patch.cinematic !== undefined) next.cinematic = validateCinematic(patch.cinematic);
    if (patch.animatedSvg !== undefined) next.animatedSvg = readSettings(patch.animatedSvg as Record<string, unknown>);
    next.creative = cur;
    e.tx(() => { e.db.prepare('UPDATE projects SET settings_json = ? WHERE id = ?').run(JSON.stringify(next), projectId); });
    return this.config(projectId);
  }

  /** Remember which settings a stage was just generated with (after it finished). */
  markGenerated(projectId: string, stage: 'script' | 'storyboard' | 'direction', fingerprint: string) {
    const e = this.s.engine;
    const p = e.getProject(projectId);
    const cur: CreativeStored = { ...((p.settings as { creative?: CreativeStored }).creative ?? {}) };
    cur.basis = { ...cur.basis, [stage]: fingerprint };
    e.db.prepare('UPDATE projects SET settings_json = ? WHERE id = ?').run(JSON.stringify({ ...p.settings, creative: cur }), projectId);
  }

  /** Completion of the five internal steps, from the same pure function the web uses. */
  status(projectId: string): CreativeStatus & { config_issues: string[] } {
    const e = this.s.engine;
    const p = e.getProject(projectId);
    const cfg = this.config(projectId);
    const st = creativeStatus({ artifacts: e.list(projectId), languages: p.languages, settings: p.settings as never, configIssues: cfg.issues });
    return { ...st, config_issues: cfg.issues };
  }

  /**
   * The gate for Visuals & Animation. A project from before Animation Direction existed, with scene work already done, keeps reaching that
   * work (its approvals are kept; nothing is forced to be regenerated), exactly as the main stepper does.
   */
  gate(projectId: string) {
    const e = this.s.engine;
    const status = this.status(projectId);
    const [dir] = e.list(projectId, { kind: 'animation_direction' });
    const legacy = !dir?.current_version_id && e.list(projectId, { kind: 'scene_asset' }).some((a) => !!a.current_version_id);
    return { complete: status.complete || legacy, legacy, blockers: status.blockers, status };
  }

  /** Refuse an action that belongs to Visuals & Animation until the creative plan is complete and approved. */
  requireComplete(projectId: string, what: string) {
    const mode = this.s.config.creativeGate ?? (process.env.NODE_TEST_CONTEXT ? 'off' : 'enforce');
    if (mode === 'off') return;
    const g = this.gate(projectId);
    if (!g.complete) throw new EngineError('UNMET_DEPENDENCY', `Finish and approve Creative Studio before ${what}. ${g.blockers[0] ?? ''}`.trim(), { blockers: g.blockers });
  }
}
