// AI-drafted Animation Direction plans (V3-ADIR-03 / V3-AI-02). The AI is asked, a few scenes at a time, for a structured
// plan; what comes back is never trusted: it is parsed, deterministically repaired (unknown scenes dropped, text and
// counts bounded, impossible times removed, any field that still fails validation removed) and only then merged. A draft
// is a proposal saved as an ordinary unapproved version: nothing is approved, scenes that already have your plan are kept
// unless you ask to overwrite them, and approved work needs the usual reopen. Only scene text is ever sent.
import { overrideOf } from '../animation/service.ts';
import { createHash } from 'node:crypto';
import { requireBudget } from '../ai-budget.ts';
import { EngineError } from '../engine.ts';
import type { JobCtx } from '../jobs.ts';
import type { Studio } from '../services.ts';
import type { Scene, StoryboardContent } from '../studios/storyboard.ts';
import { MOVEMENTS } from '../render/camera.ts';
import { validateDirectionShape } from '../studios/animation-direction.ts';
import type { AnimationDirectionContent, SceneDirection } from '../studios/animation-direction.ts';

export const MAX_BATCH = 4; // scenes in one request

export interface PromptScene { scene_id: string; n: number; title: string; description: string; segment: string; seconds: number; known?: string }

const cut = (s: unknown, n: number) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, n) : '');

/** The compact, bounded context for one scene. Nothing but the storyboard's own words is included. */
export function promptScene(sc: Scene, n: number): PromptScene {
  const plan = sc.animation_plan;
  const known = plan ? [plan.characters && `characters: ${cut(plan.characters, 80)}`, plan.setting && `setting: ${cut(plan.setting, 80)}`, plan.props && `props: ${cut(plan.props, 80)}`].filter(Boolean).join('; ') : '';
  return { scene_id: sc.scene_id!, n, title: cut(sc.title, 80), description: cut(sc.visual_description, 400), segment: cut(sc.segment_text, 240), seconds: Math.round(Math.max(0.5, Math.min(60, sc.target_duration || 4)) * 10) / 10, ...(known ? { known } : {}) };
}

export function buildDirectionPrompt(scenes: PromptScene[], opts: { category?: string; style?: string; prefs?: string } = {}): string {
  const lines = scenes.map((s) => `Scene ${s.n} (scene_id "${s.scene_id}", ${s.seconds}s): ${s.title}\n  Picture: ${s.description}${s.segment ? `\n  Narration: ${s.segment}` : ''}${s.known ? `\n  Already known: ${s.known}` : ''}`);
  return [
    'You plan the motion for scenes of a short faceless video. Plan only: describe who and what moves, when, and how. Do not describe how to draw or animate it.',
    opts.category ? `Video category: ${cut(opts.category, 60)}.` : '',
    opts.style ? `Visual style: ${cut(opts.style, 160)}.` : '',
    opts.prefs ? `Project motion preferences: ${cut(opts.prefs, 400)}` : '',
    'Stay with what each scene’s picture and narration say; do not invent new story. Use few, simple beats. If a scene works best as a still picture, set "mode":"static" and leave out the motion fields.',
    '',
    ...lines,
    '',
    'Reply with ONLY one JSON object, no other text, in this shape:',
    '{"scenes":[{"scene_id":"<id>","mode":"animated|static","characters":["name"],"environment":"place","objects":["prop"],',
    '"interactions":[{"actor":"name","action":"verb","target":"prop"}],',
    '"beats":[{"start":0,"end":2,"actor":"name","action":"what they do"}],',
    '"expressions":[{"at":1,"actor":"name","expression":"surprised"}],',
    '"gestures":[{"start":1,"end":2,"actor":"name","gesture":"raises an arm"}],',
    '"environment_motion":[{"element":"leaves","motion":"sway"}],"prop_motion":[{"prop":"lantern","motion":"swings"}],',
    `"camera":{"movement":"one of ${MOVEMENTS.slice(0, 12).join(', ')}","intensity":"subtle|medium|strong"},`,
    '"body_language":"short phrase","continuity":"what must match other scenes","notes":""}]}',
    'Times are seconds from the start of that scene and must stay inside its length. At most 6 beats, 4 gestures and 4 expressions per scene.',
  ].filter((l) => l !== undefined).join('\n');
}

const KEYS = ['mode', 'characters', 'environment', 'objects', 'interactions', 'beats', 'expressions', 'gestures', 'environment_motion', 'prop_motion', 'camera', 'body_language', 'continuity', 'notes'] as const;
const MOTION_KEYS = ['interactions', 'beats', 'expressions', 'gestures', 'environment_motion', 'prop_motion', 'camera'] as const;
const LIMITS: Record<string, number> = { characters: 12, objects: 24, interactions: 24, beats: 6, expressions: 4, gestures: 4, environment_motion: 8, prop_motion: 8 };
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : Number.NaN);
const r1 = (x: number) => Math.round(x * 100) / 100;

export interface Repaired { scene: SceneDirection | null; repairs: string[] }

/** Make one scene from the AI's raw answer valid, or say it cannot be. Deterministic; never adds content the AI did not give. */
export function repairScene(raw: unknown, seconds: number): Repaired {
  const repairs: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { scene: null, repairs: ['not an object'] };
  const r = raw as Record<string, unknown>;
  const c: Record<string, unknown> = { scene_id: r.scene_id };
  const text = (v: unknown, n = 240) => cut(v, n);
  for (const k of KEYS) {
    const v = r[k];
    if (v === undefined || v === null) continue;
    try {
      if (k === 'mode') c.mode = v === 'animated' || v === 'static' ? v : undefined;
      else if (k === 'environment' || k === 'body_language') { if (text(v)) c[k] = text(v); }
      else if (k === 'continuity' || k === 'notes') { if (text(v, 2000)) c[k] = text(v, 2000); }
      else if (k === 'characters' || k === 'objects') { const a = (Array.isArray(v) ? v : []).map((x) => text(x)).filter(Boolean).slice(0, LIMITS[k]); if (a.length) c[k] = a; }
      else if (k === 'interactions') c[k] = (Array.isArray(v) ? v : []).filter((x) => x && typeof x === 'object').map((x: any) => ({ actor: text(x.actor), action: text(x.action), ...(x.target ? { target: text(x.target) } : {}) })).filter((x) => x.actor && x.action).slice(0, LIMITS[k]);
      else if (k === 'beats') c[k] = (Array.isArray(v) ? v : []).map((x: any) => ({ start: num(x?.start), end: num(x?.end), actor: text(x?.actor), action: text(x?.action) })).filter((b) => { const ok = b.start >= 0 && b.end > b.start && b.actor && b.action; if (!ok) repairs.push('dropped a beat with impossible times or no actor'); return ok; }).map((b) => ({ ...b, start: r1(Math.min(b.start, seconds)), end: r1(Math.min(b.end, seconds)) })).filter((b) => b.end > b.start).slice(0, LIMITS[k]);
      else if (k === 'expressions') c[k] = (Array.isArray(v) ? v : []).map((x: any) => ({ at: num(x?.at), actor: text(x?.actor), expression: text(x?.expression) })).filter((e) => e.at >= 0 && e.actor && e.expression).map((e) => ({ ...e, at: r1(Math.min(e.at, seconds)) })).slice(0, LIMITS[k]);
      else if (k === 'gestures') c[k] = (Array.isArray(v) ? v : []).map((x: any) => ({ start: num(x?.start), end: num(x?.end), actor: text(x?.actor), gesture: text(x?.gesture) })).filter((g) => g.start >= 0 && g.end > g.start && g.actor && g.gesture).map((g) => ({ ...g, start: r1(Math.min(g.start, seconds)), end: r1(Math.min(g.end, seconds)) })).filter((g) => g.end > g.start).slice(0, LIMITS[k]);
      else if (k === 'environment_motion') c[k] = (Array.isArray(v) ? v : []).map((x: any) => ({ element: text(x?.element), motion: text(x?.motion) })).filter((e) => e.element && e.motion).slice(0, LIMITS[k]);
      else if (k === 'prop_motion') c[k] = (Array.isArray(v) ? v : []).map((x: any) => ({ prop: text(x?.prop), motion: text(x?.motion) })).filter((e) => e.prop && e.motion).slice(0, LIMITS[k]);
      else if (k === 'camera') {
        const cam = v as Record<string, unknown>;
        if (typeof cam.movement === 'string' && (MOVEMENTS as readonly string[]).includes(cam.movement)) c.camera = { movement: cam.movement, ...(['subtle', 'medium', 'strong'].includes(cam.intensity as string) ? { intensity: cam.intensity } : {}) };
        else repairs.push('dropped a camera move the renderer does not have');
      }
    } catch { repairs.push(`dropped ${k}`); }
  }
  for (const k of [...MOTION_KEYS, 'characters', 'objects'] as const) if (Array.isArray(c[k]) && !(c[k] as unknown[]).length) delete c[k];
  if (!c.mode) c.mode = MOTION_KEYS.some((k) => k !== 'camera' && c[k] !== undefined) ? 'animated' : 'static';
  if (c.mode === 'static') for (const k of ['beats', 'expressions', 'gestures', 'interactions', 'environment_motion', 'prop_motion'] as const) delete c[k];
  const valid = (x: Record<string, unknown>) => { try { validateDirectionShape({ schema: 3, mode: x.mode === 'static' ? 'static' : 'animated', scenes: [x] }); return true; } catch { return false; } };
  // anything that still fails validation is removed one field at a time, so one bad field never costs the whole scene
  if (!valid(c)) {
    for (const k of Object.keys(c)) {
      if (k === 'scene_id' || k === 'mode') continue;
      const without = { ...c }; delete without[k];
      if (valid(without)) { Object.assign(c, without); delete c[k]; repairs.push(`dropped ${k} (it failed validation)`); if (valid(c)) break; }
    }
  }
  if (!valid(c)) return { scene: null, repairs: [...repairs, 'could not be made valid'] };
  return { scene: validateDirectionShape({ schema: 3, mode: c.mode === 'static' ? 'static' : 'animated', scenes: [c] }).scenes[0], repairs };
}

/** Parse the AI's reply into repaired scenes for exactly the scenes that were asked about. */
export function parseDirectionAnswer(answer: string, asked: Map<string, number>): { scenes: SceneDirection[]; repairs: string[]; skipped: string[] } {
  const a = answer.indexOf('{'), b = answer.lastIndexOf('}');
  if (a < 0 || b <= a) throw new EngineError('PROVIDER_ERROR', 'The AI did not answer with a plan. Nothing was changed.');
  let parsed: unknown;
  try { parsed = JSON.parse(answer.slice(a, b + 1)); } catch { throw new EngineError('PROVIDER_ERROR', 'The AI’s plan could not be read. Nothing was changed.'); }
  const list = (parsed as { scenes?: unknown })?.scenes;
  if (!Array.isArray(list)) throw new EngineError('PROVIDER_ERROR', 'The AI’s answer had no scenes. Nothing was changed.');
  const scenes: SceneDirection[] = [], repairs: string[] = [], skipped: string[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    const id = (raw as { scene_id?: unknown })?.scene_id;
    if (typeof id !== 'string' || !asked.has(id)) { repairs.push('ignored a scene that was not asked about'); continue; }
    if (seen.has(id)) { repairs.push(`ignored a second plan for ${id}`); continue; }
    seen.add(id);
    const r = repairScene(raw, asked.get(id)!);
    repairs.push(...r.repairs.map((x) => `${id}: ${x}`));
    if (r.scene) scenes.push(r.scene); else skipped.push(id);
  }
  for (const id of asked.keys()) if (!seen.has(id)) skipped.push(id);
  return { scenes, repairs, skipped };
}

/** Scene kinds that are flat pictures by nature: planned here, with no AI request. */
const STILL_TYPES = ['text_overlay', 'icon', 'map', 'infographic'];

/** A local first-resort plan (V3-AI-02): a still scene of a flat kind with no characters needs no AI to plan. */
export function localPlan(sc: Scene): SceneDirection | null {
  if (!STILL_TYPES.includes(sc.asset_type) || sc.animation_plan?.characters?.trim()) return null;
  const environment = cut(sc.title, 120) || cut(sc.visual_description, 120);
  return validateDirectionShape({ schema: 3, mode: 'static', scenes: [{ scene_id: sc.scene_id!, mode: 'static', ...(environment ? { environment } : {}) }] }).scenes[0];
}

/** Plans are reused when the same scene words, project style and AI setting were already answered (V3-AI-02). */
export function cacheKey(ps: PromptScene, ctx: { category?: string; style?: string; prefs?: string; provider: string; model: string | null; reasoning?: string | null }): string {
  const { scene_id: _id, n: _n, ...words } = ps;
  return createHash('sha256').update(JSON.stringify({ v: 1, words, category: cut(ctx.category, 60), style: cut(ctx.style, 160), ...(ctx.prefs ? { prefs: cut(ctx.prefs, 400) } : {}), provider: ctx.provider, model: ctx.model, reasoning: ctx.reasoning ?? null })).digest('hex');
}

const hasPlan = (s: SceneDirection | undefined) => !!s && !!(s.characters?.length || s.environment || s.objects?.length || s.interactions?.length || s.beats?.length || s.gestures?.length || s.expressions?.length || s.environment_motion?.length || s.prop_motion?.length || s.camera);

/** Put drafts into the plan. Scenes you already planned are kept unless `overwrite`; your notes are never replaced. */
export function mergeDrafts(existing: AnimationDirectionContent | null, drafts: SceneDirection[], overwrite: boolean): { content: AnimationDirectionContent; applied: string[]; kept: string[] } {
  const scenes = [...(existing?.scenes ?? [])];
  const applied: string[] = [], kept: string[] = [];
  for (const d of drafts) {
    const i = scenes.findIndex((s) => s.scene_id === d.scene_id);
    if (i >= 0 && hasPlan(scenes[i]) && !overwrite) { kept.push(d.scene_id); continue; }
    // the AI replaces only the plan fields it writes; everything else you entered (joints, layers, masks, constraints, physics,
    // timing, profile, asset requirements) and your notes stay exactly as they were
    const base: Record<string, unknown> = i >= 0 ? { ...scenes[i] } : {};
    for (const k of KEYS) if (k !== 'notes') delete base[k];
    const merged = { ...base, ...d, ...(i >= 0 && scenes[i].notes ? { notes: scenes[i].notes } : {}) } as SceneDirection;
    delete merged.plan_review; // an AI draft is never a reviewed plan; the person reviews it

    if (i >= 0) scenes[i] = merged; else scenes.push(merged);
    applied.push(d.scene_id);
  }
  const anyAnimated = scenes.some((s) => s.mode === 'animated');
  return { content: { schema: 3, mode: anyAnimated ? 'animated' : existing?.mode ?? 'static', // a plan that had no profile keeps having none: adding the default would change every animated scene's motion basis and revoke their approvals
    ...(existing?.profile ? { profile: existing.profile } : existing ? {} : { profile: { intensity: 'medium' as const } }), scenes }, applied, kept };
}

export class DirectionWriter {
  s: Studio;
  constructor(s: Studio) { this.s = s; }

  private storyboard(projectId: string) {
    const [sb] = this.s.engine.list(projectId, { kind: 'storyboard' });
    const c = sb ? (this.s.engine.getContent(sb.id) as StoryboardContent | null) : null;
    if (!c?.scenes?.length) throw new EngineError('NO_VERSION', 'Save the storyboard first: the plan is drafted from its scenes.');
    return { sb, scenes: c.scenes.filter((x) => !!x.scene_id), style: c.style_notes };
  }

  /** Which of the chosen scenes need the AI: the rest are planned locally or taken from earlier identical answers. */
  private triage(projectId: string, ids: string[], ai: { provider: string; model: string | null; reasoning?: string | null }, fresh: boolean, prefs?: string) {
    const { scenes, style } = this.storyboard(projectId);
    const category = this.s.engine.getProject(projectId).category ?? undefined;
    const local: SceneDirection[] = [], cached: SceneDirection[] = [], ask: { sc: Scene; n: number; key: string }[] = [];
    for (const id of ids) {
      const n = scenes.findIndex((x) => x.scene_id === id) + 1;
      const sc = scenes[n - 1];
      if (!sc) continue;
      const mine = localPlan(sc);
      if (mine) { local.push(mine); continue; }
      const key = cacheKey(promptScene(sc, n), { category, style, prefs, ...ai });
      const hit = fresh ? undefined : (this.s.engine.db.prepare('SELECT plan FROM direction_cache WHERE key = ?').get(key) as { plan: string } | undefined);
      let plan: SceneDirection | undefined;
      try { plan = hit ? validateDirectionShape({ schema: 3, mode: 'animated', scenes: [{ ...JSON.parse(hit.plan), scene_id: id }] }).scenes[0] : undefined; } catch { plan = undefined; }
      if (plan) cached.push(plan); else ask.push({ sc, n, key });
    }
    return { local, cached, ask, scenes, style, category };
  }

  /** Queue a draft for the chosen scenes (default: the ones with no plan yet). Needs a selected AI provider; nothing is sent until the job runs. */
  start(directionId: string, o: { sceneIds?: unknown; overwrite?: boolean; reopen?: boolean; fresh?: boolean; ai?: unknown } = {}) {
    const dir = this.s.engine.get(directionId);
    if (dir.kind !== 'animation_direction') throw new EngineError('VALIDATION', 'Not an animation direction');
    const { scenes } = this.storyboard(dir.project_id);
    const current = this.s.engine.getContent(directionId) as AnimationDirectionContent | null;
    let ids: string[];
    if (o.sceneIds === undefined) ids = scenes.filter((x) => !hasPlan(current?.scenes.find((p) => p.scene_id === x.scene_id))).map((x) => x.scene_id!);
    else {
      if (!Array.isArray(o.sceneIds) || !o.sceneIds.every((i) => typeof i === 'string' && scenes.some((x) => x.scene_id === i))) throw new EngineError('VALIDATION', 'Unknown scene');
      ids = [...new Set(o.sceneIds as string[])];
    }
    if (!ids.length) throw new EngineError('VALIDATION', 'Every scene already has a plan. Choose scenes and overwrite to draft them again.');
    if (ids.length > 24) throw new EngineError('VALIDATION', 'Draft at most 24 scenes at a time.');
    if (dir.state === 'approved' && !o.reopen) throw new EngineError('PROTECTED', `${dir.label} is approved; pass reopen to change it (the approved version stays in history)`);
    const busy = this.s.engine.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE project_id = ? AND kind = 'draft_direction' AND state IN ('queued','running')").get(dir.project_id) as { n: number };
    if (busy.n) throw new EngineError('BUSY', 'A plan is already being drafted. Wait for it or cancel it.');
    const ai = this.s.pinAI('direction', overrideOf(o.ai));
    const t = this.triage(dir.project_id, ids, ai, o.fresh === true);
    const requests = Math.ceil(t.ask.length / MAX_BATCH);
    if (requests) requireBudget(this.s.engine, 'direction', dir.project_id, this.s.config.aiBudgets?.direction, requests);
    const job = this.s.jobs.enqueue('draft_direction', { projectId: dir.project_id, artifactId: dir.id, params: { ai, directionId, sceneIds: ids, overwrite: o.overwrite === true, reopen: o.reopen === true, fresh: o.fresh === true } });
    return { job, scenes: ids.length, requests, local: t.local.length, reused: t.cached.length };
  }

  async run(ctx: JobCtx) {
    const p = ctx.params as { directionId: string; sceneIds: string[]; overwrite?: boolean; reopen?: boolean; fresh?: boolean; prefs?: string; profile?: { preset?: string; intensity?: string } };
    const { provider: active, model, reasoning } = this.s.resolvePinnedAI(ctx.params.ai, 'direction');
    const dir = this.s.engine.get(p.directionId);
    const project = this.s.engine.getProject(dir.project_id);
    const t = this.triage(dir.project_id, p.sceneIds, { provider: active.id, model: model ?? null, reasoning: reasoning ?? null }, p.fresh === true, p.prefs);
    const { scenes, style } = t;
    const picked = t.ask;
    if (picked.length) {
      ctx.progress(0, 'Checking the AI provider before drafting.');
      const st = await active.healthCheck();
      if (!st.ok) throw new EngineError('PROVIDER_ERROR', `${st.detail}. Select a working AI provider in Settings → AI Provider.`);
    }
    const drafts: SceneDirection[] = [...t.local, ...t.cached], repairs: string[] = [], skipped: string[] = [];
    const metered = this.s.meter(active, { stage: 'direction', project_id: dir.project_id, job_id: ctx.job.id, model, reasoning });
    for (let b = 0; b * MAX_BATCH < picked.length; b++) {
      if (ctx.signal.aborted) throw new EngineError('CANCELLED', `Cancelled after ${drafts.length} scene(s)`);
      const batch = picked.slice(b * MAX_BATCH, (b + 1) * MAX_BATCH);
      ctx.progress(b / Math.ceil(picked.length / MAX_BATCH), `Drafting scenes ${batch[0].n} to ${batch.at(-1)!.n} of ${scenes.length}. Finished batches are kept if you cancel.`);
      const prompt = buildDirectionPrompt(batch.map((x) => promptScene(x.sc, x.n)), { category: project.category ?? undefined, style, prefs: p.prefs });
      const answer = await ctx.checkpoint(`direction:${batch.map((x) => x.sc.scene_id).join('-')}`, { provider: active.id, model: model ?? null, prompt }, () => { requireBudget(this.s.engine, 'direction', dir.project_id, this.s.config.aiBudgets?.direction); return metered.generateText({ prompt, model, reasoning, signal: ctx.signal }); });
      const r = parseDirectionAnswer(String(answer), new Map(batch.map((x) => [x.sc.scene_id!, x.sc.target_duration || 4])));
      drafts.push(...r.scenes); repairs.push(...r.repairs); skipped.push(...r.skipped);
      for (const sc of r.scenes) { // remember the repaired plan so the same scene is not asked again
        const key = batch.find((x) => x.sc.scene_id === sc.scene_id)?.key;
        if (key) this.s.engine.db.prepare('INSERT OR REPLACE INTO direction_cache (key, plan, created_at) VALUES (?,?,?)').run(key, JSON.stringify(sc), new Date().toISOString());
      }
    }
    if (!drafts.length && picked.length) throw new EngineError('PROVIDER_ERROR', 'The AI’s answer had no usable scene plans. Nothing was changed.');
    const existing = this.s.engine.getContent(p.directionId) as AnimationDirectionContent | null;
    const merged = mergeDrafts(existing, drafts, p.overwrite === true);
    // a brand-new plan starts with the project's chosen motion profile; an existing plan keeps its own (the person may have edited it)
    if (!existing && p.profile && merged.content.profile) merged.content.profile = { intensity: (p.profile.intensity ?? 'medium') as never, ...(p.profile.preset && p.profile.preset !== 'natural' ? { preset: p.profile.preset as never } : {}) };
    if (merged.applied.length) this.s.save(p.directionId, merged.content, { actor: 'ai', reopen: p.reopen, provenance: { provider: active.id, model: model ?? null, reasoning: reasoning ?? null, job_id: ctx.job.id } });
    return { drafted: merged.applied.length, kept_existing: merged.kept.length, skipped: skipped.length, repairs: repairs.slice(0, 20), local: t.local.length, reused: t.cached.length, requests: Math.ceil(picked.length / MAX_BATCH) };
  }
}
