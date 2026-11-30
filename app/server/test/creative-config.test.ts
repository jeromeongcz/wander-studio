import assert from 'node:assert/strict';
import test from 'node:test';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { createProject } from '../src/pipeline.ts';
import { Studio } from '../src/services.ts';
import { buildApi } from '../src/api.ts';
import { LLMProviderRegistry } from '../src/providers/llm/registry.ts';
import { newResearchContent } from '../src/studios/research.ts';
import { creativeStatus } from '../../shared/src/creative.ts';
import type { TextLLMProvider } from '../src/providers/llm/types.ts';

const sections = (n: number, animated: boolean) => ({ title: 'Story', visual_style: 'dark_folklore', characters: [], sections: Array.from({ length: n }, (_, i) => ({ kind: i === 0 ? 'hook' : i === n - 1 ? 'cta' : 'main', text: `Scene ${i} of the old lantern story.`, visual: { setting: `place ${i}`, action: 'a lantern sways' }, ...(animated ? { animation_plan: { mode: 'animated', duration: 3, beats: [{ start: 0, end: 2, actor: 'keeper', action: 'lifts the lantern' }] } } : {}) })) });

function rig(opts: { gate?: Promise<void>; languages?: string[] } = {}) {
  const seen = { prompts: [] as string[], direction: 0, script: 0 };
  const provider = { id: 'fake', name: 'Fake', kind: 'text', terms: {}, async healthCheck() { return { ok: true, detail: 'ok', checkedAt: '' }; },
    async generateText(a: { prompt: string }) {
      if (/scene_id "/.test(a.prompt)) { seen.direction++; seen.prompts.push('DIRECTION ' + a.prompt); return JSON.stringify({ scenes: [...a.prompt.matchAll(/scene_id "(\w+)"/g)].map((m) => ({ scene_id: m[1], mode: 'animated', environment: 'a forest', beats: [{ at: 0, action: 'the lantern sways' }] })) }); }
      seen.script++; seen.prompts.push(a.prompt);
      if (opts.gate) await opts.gate;
      return JSON.stringify(sections(4, true));
    } } as unknown as TextLLMProvider;
  const registry = new LLMProviderRegistry(); registry.register(provider); registry.setActive('fake');
  const engine = new Engine(openDb());
  const studio = new Studio(engine, { creativeGate: 'enforce' }, registry);
  const p = createProject(engine, { name: 'T', languages: opts.languages ?? ['en'], formats: ['vertical_9x16'] });
  const art = (k: string, lang?: string) => engine.list(p, { kind: k as never }).find((a) => !lang || a.lang_code === lang)!;
  const research = { ...newResearchContent('Story'), sources: [{ id: 's1', url: 'https://example.org' }], checklist: newResearchContent('x').checklist.map((k) => ({ ...k, done: true })) };
  engine.saveVersion(art('research').id, research, { actor: 'user' }); engine.submitForReview(art('research').id, 'user'); engine.approve(art('research').id, { actor: 'user' });
  const cfg = studio.creativeConfig;
  const run = async (o: Record<string, unknown> = {}) => { const r = studio.creative.start(p, { config: { seconds: 20, scenes: 4 }, ...o }); await studio.jobs.idle(); return { ...r, job: studio.jobs.get(r.job.id) }; };
  return { engine, studio, p, art, cfg, seen, run, app: buildApi(engine, { creativeGate: 'enforce' }, registry) };
}

test('the pure status shows the five internal steps from artifact states and keeps navigation, generation and approval apart', () => {
  const a = (kind: string, state: string, lang: string | null = null, v: string | null = 'v') => ({ kind, state, lang_code: lang, current_version_id: state === 'not_started' ? null : v });
  const base = { languages: ['en', 'tl'], settings: { creative: { seconds: 45 } } };
  const none = creativeStatus({ ...base, artifacts: [a('research', 'approved'), a('script_base', 'not_started'), a('script_lang', 'not_started', 'en'), a('script_lang', 'not_started', 'tl'), a('storyboard', 'not_started'), a('animation_direction', 'not_started')] });
  assert.deepEqual(none.steps.map((s) => s.id), ['plan', 'script', 'localize', 'storyboard', 'direction']);
  assert.equal(none.steps[0].state, 'completed');
  assert.ok(none.steps.every((s) => s.navigable), 'every step can be opened to read and edit');
  assert.equal(none.steps[3].generation.eligible, false, 'the storyboard cannot be generated before a script exists');
  assert.equal(none.complete, false);
  const approved = [a('research', 'approved'), a('script_base', 'approved'), a('script_lang', 'approved', 'en'), a('storyboard', 'approved'), a('animation_direction', 'approved')];
  assert.equal(creativeStatus({ ...base, artifacts: [...approved, a('script_lang', 'in_progress', 'tl')] }).complete, false, 'a required language that is not approved blocks completion');
  const bypass = creativeStatus({ languages: ['en', 'tl'], settings: { creative: { seconds: 45, optionalLanguages: ['tl'] } }, artifacts: [...approved, a('script_lang', 'in_progress', 'tl')] });
  assert.equal(bypass.complete, true, 'an optional language is a valid bypass');
  assert.equal(bypass.completed, 5);
  const stale = creativeStatus({ ...base, artifacts: approved.map((x) => (x.kind === 'storyboard' ? { ...x, state: 'needs_revision' } : x)).concat(a('script_lang', 'approved', 'tl')) });
  assert.equal(stale.steps[3].state, 'needs_revision');
  assert.equal(stale.complete, false);
  assert.equal(creativeStatus({ ...base, configIssues: ['Choose a length between 15 and 600 seconds'], artifacts: [a('research', 'approved')] }).steps[0].state, 'in_progress', 'an invalid configuration is not complete');
});

test('configuration is validated by the existing rules, saved once, and changing it regenerates nothing', async () => {
  const t = rig();
  const states = () => t.engine.list(t.p).map((x) => x.state).join();
  const before = states();
  for (const bad of [{ seconds: 10 }, { seconds: 601 }, { seconds: 1.5 }, { seconds: 30, scenes: 2 }, { seconds: 30, scenes: 13 }, { notes: 'x'.repeat(601) }, { optionalLanguages: ['en'] }, { direction: { intensity: 'wild' } }, { cinematic: { camera: 'wild' } }]) {
    assert.throws(() => t.cfg.save(t.p, bad), (e: any) => e.code === 'VALIDATION', JSON.stringify(bad));
  }
  const saved = t.cfg.save(t.p, { seconds: 90, scenes: 12, notes: ' mysterious tone ', direction: { preset: 'natural', intensity: 'strong' }, animatedSvg: { mode: 'mixed', quality: 'studio', fps: 60, detail: 40, textOutputTokenLimit: 2000 }, cinematic: { camera: 'suspenseful', style: 'folklore', transition: 'smooth', custom_text: 'Wide shots.' } });
  assert.deepEqual([saved.seconds, saved.scenes, saved.notes, saved.per_scene_seconds], [90, 12, 'mysterious tone', 7.5]);
  assert.equal(saved.animatedSvg.fps, 60);
  assert.equal(saved.animatedSvg.mode, 'mixed');
  assert.equal(saved.cinematic.custom_text, 'Wide shots.');
  assert.equal(t.cfg.save(t.p, { seconds: 600 }).seconds, 600, 'the custom range reaches 600 seconds');
  assert.equal(states(), before, 'saving settings changed no artifact');
  assert.equal(t.seen.script + t.seen.direction, 0, 'saving settings made no AI request');
  // a fresh API instance (a restart) reads the same configuration
  const r = await buildApi(t.engine, { creativeGate: 'enforce' }).inject({ method: 'GET', url: `/projects/${t.p}/creative/config` });
  assert.equal(JSON.parse(r.body).animatedSvg.quality, 'studio');
  assert.equal(JSON.parse(r.body).saved, true);
});

test('a setting that only matters for Visuals & Animation marks nothing stale; one that shapes the plan marks only the stages it affects', async () => {
  const t = rig();
  const ran = await t.run({ config: { seconds: 20, scenes: 4, animatedSvg: { mode: 'animated' } } });
  assert.equal(ran.job.state, 'succeeded', JSON.stringify(ran.job.error));
  const fresh = t.cfg.config(t.p).stale;
  assert.deepEqual(fresh, { script: false, storyboard: false, direction: false });
  t.cfg.save(t.p, { animatedSvg: { mode: 'animated', quality: 'studio', fps: 60, detail: 10, advancedShading: false } });
  assert.deepEqual(t.cfg.config(t.p).stale, fresh, 'production-only settings invalidate nothing');
  t.cfg.save(t.p, { animatedSvg: { mode: 'animated', complexity: 'advanced' } });
  const motion = t.cfg.config(t.p).stale;
  assert.equal(motion.direction, true);
  assert.equal(motion.storyboard, false, 'a motion setting does not touch the storyboard');
  t.cfg.save(t.p, { cinematic: { camera: 'suspenseful', style: 'folklore', transition: 'smooth' } });
  assert.deepEqual(Object.values(t.cfg.config(t.p).stale), [true, true, true]);
  assert.equal(t.engine.list(t.p).some((x) => x.state === 'needs_revision'), false, 'stale is advice: no artifact state was changed');
});

test('a run uses the snapshot taken when it started, and a retry reuses that same snapshot', async () => {
  let open!: () => void;
  const t = rig({ gate: new Promise<void>((r) => { open = r; }) });
  const queued = t.studio.creative.start(t.p, { config: { seconds: 20, scenes: 4, notes: 'ORIGINAL TONE', animatedSvg: { mode: 'static' } } });
  while (!t.seen.script) await new Promise((r) => setTimeout(r, 5));
  t.cfg.save(t.p, { notes: 'CHANGED AFTER START', seconds: 60 });
  open();
  await t.studio.jobs.idle();
  const job = t.studio.jobs.get(queued.job.id);
  assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
  assert.match(t.seen.prompts[0], /ORIGINAL TONE/);
  assert.doesNotMatch(t.seen.prompts[0], /CHANGED AFTER START/);
  assert.equal((job.params as any).snapshot.config.seconds, 20, 'the job shows the settings it used');
  assert.equal(t.cfg.config(t.p).seconds, 60, 'the project now holds the newer settings');
});

test('a static project plans its motion without any AI request, and nothing is approved', async () => {
  const t = rig();
  const r = await t.run({ config: { seconds: 20, scenes: 4, animatedSvg: { mode: 'static' } } });
  assert.equal(r.job.state, 'succeeded', JSON.stringify(r.job.error));
  assert.equal(t.seen.direction, 0);
  const dir = t.engine.getContent(t.art('animation_direction').id) as any;
  assert.equal(dir.mode, 'static');
  assert.ok(dir.scenes.length === 4 && dir.scenes.every((s: any) => s.mode === 'static'));
  assert.equal(t.art('animation_direction').state, 'in_progress');
  assert.equal((r.job.result as any).usage.requests, 1, 'only the script was an AI request');
});

test('Visuals & Animation stays blocked until the whole creative plan is approved, and is blocked again when an upstream approval is reopened', async () => {
  const t = rig();
  await t.run({ config: { seconds: 20, scenes: 4, animatedSvg: { mode: 'static' } } });
  const sceneAsset = t.engine.list(t.p, { kind: 'scene_asset' })[0];
  assert.equal(t.cfg.gate(t.p).complete, false);
  assert.throws(() => t.studio.approve(sceneAsset.id), (e: any) => e.code === 'UNMET_DEPENDENCY' && /Creative Studio/.test(e.message), 'a direct approval of scene artwork is refused');
  assert.throws(() => t.studio.sketches.start(t.art('storyboard').id), (e: any) => e.code === 'UNMET_DEPENDENCY', 'drawing is refused too');
  const first = await t.studio.creative.approve(t.p); // approves the base script, then stops at the language version with no content
  assert.equal(first.stopped?.label, 'Script (en)');
  assert.equal(t.cfg.gate(t.p).complete, false, 'still blocked while a required language is missing');
  t.studio.seedFromBase(t.art('script_lang').id);
  assert.equal((await t.studio.creative.approve(t.p)).stopped, null);
  assert.equal(t.cfg.gate(t.p).complete, true);
  const st = t.cfg.status(t.p);
  assert.equal(`${st.completed}/${st.total}`, '5/5');
  // the person reopens the script: only what depends on it is marked, and Visuals is locked again
  const script = t.engine.getContent(t.art('script_base').id) as any;
  script.sections[0].text = 'A new first line for the lantern story.';
  t.studio.save(t.art('script_base').id, script, { actor: 'user', reopen: true });
  const g = t.cfg.gate(t.p);
  assert.equal(g.complete, false);
  assert.match(g.blockers.join(' '), /Script/);
  assert.throws(() => t.studio.approve(sceneAsset.id), (e: any) => e.code === 'UNMET_DEPENDENCY');
  assert.equal(t.engine.list(t.p, { kind: 'scene_asset' }).every((a) => !a.current_version_id), true, 'no artwork existed or was removed');
  // approving the plan again restores it
  t.studio.seedFromBase; // language version is kept; resume the stale ones
  const again = await t.studio.creative.approve(t.p);
  assert.equal(again.stopped, null, JSON.stringify(again));
  assert.equal(t.cfg.gate(t.p).complete, true);
});

test('an optional language is a valid bypass, and the base language can never be optional', async () => {
  const t = rig({ languages: ['en', 'tl'] });
  await t.run({ config: { seconds: 20, scenes: 4, animatedSvg: { mode: 'static' } } });
  await t.studio.creative.approve(t.p); // approves the base script, then stops at the first language version with no content
  t.studio.seedFromBase(t.art('script_lang', 'en').id);
  await t.studio.creative.approve(t.p); // approves English, storyboard and direction as far as it can
  const status = () => t.cfg.status(t.p);
  assert.equal(status().complete, false, 'Tagalog is required by default');
  assert.throws(() => t.cfg.save(t.p, { optionalLanguages: ['en'] }));
  t.cfg.save(t.p, { optionalLanguages: ['tl'] });
  assert.deepEqual(status().optionalLanguages, ['tl']);
  const done = await t.studio.creative.approve(t.p);
  assert.equal(done.stopped, null, 'the optional language no longer stops the approval');
  assert.equal(status().complete, true);
  assert.ok(done.skipped.some((x) => /optional/.test(x.reason)));
});

test('the generic job route cannot start a creative plan', async () => {
  const t = rig();
  const r = await t.app.inject({ method: 'POST', url: '/jobs', payload: { project_id: t.p, kind: 'creative_plan', params: {} } });
  assert.equal(r.statusCode, 422);
});

test('the motion preferences from the configuration reach the direction request, and a mixed project asks the writer to animate only what benefits', async () => {
  const t = rig();
  const r = await t.run({ config: { seconds: 20, scenes: 4, animatedSvg: { mode: 'mixed', complexity: 'advanced', dialogue: true, camera: false }, direction: { preset: 'cinematic', intensity: 'strong' } } });
  assert.equal(r.job.state, 'succeeded', JSON.stringify(r.job.error));
  const prompt = t.seen.prompts.find((x) => x.startsWith('DIRECTION'))!;
  assert.match(prompt, /visual mode mixed; animation complexity advanced/);
  assert.match(prompt, /dialogue and lip-sync on; camera motion off/);
  assert.match(prompt, /motion profile cinematic, intensity strong/);
  assert.match(prompt, /Animate only the scenes that benefit/);
  const dir = t.engine.getContent(t.art('animation_direction').id) as any;
  assert.deepEqual([dir.profile.preset, dir.profile.intensity], ['cinematic', 'strong'], 'a new plan starts with the chosen motion profile');
});

test('the per-scene visual choice is saved on its own: nothing is generated, no artifact or asset changes, and unknown scenes are refused', async () => {
  const t = rig();
  await t.run({ config: { seconds: 20, scenes: 4, animatedSvg: { mode: 'static' } } });
  const sb = t.engine.getContent(t.art('storyboard').id) as any;
  const ids: string[] = sb.scenes.map((s: any) => s.scene_id);
  const before = JSON.stringify(t.engine.list(t.p).map((a) => [a.id, a.state, a.current_version_id]));
  const calls = t.seen.script + t.seen.direction;
  const res = await t.app.inject({ method: 'PUT', url: `/projects/${t.p}/scenes/${ids[1]}/visual-mode`, payload: { mode: 'animated' } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(res.body).sceneVisual, { [ids[1]]: 'animated' });
  await t.app.inject({ method: 'PUT', url: `/projects/${t.p}/scenes/${ids[1]}/visual-mode`, payload: { mode: 'still' } });
  await t.app.inject({ method: 'PUT', url: `/projects/${t.p}/scenes/${ids[0]}/visual-mode`, payload: { mode: 'animated' } });
  assert.deepEqual((t.engine.getProject(t.p).settings as any).sceneVisual, { [ids[1]]: 'still', [ids[0]]: 'animated' }, 'saved per scene');
  assert.equal(JSON.stringify(t.engine.list(t.p).map((a) => [a.id, a.state, a.current_version_id])), before, 'no artifact changed');
  assert.equal(t.seen.script + t.seen.direction, calls, 'no AI request');
  assert.equal((await t.app.inject({ method: 'PUT', url: `/projects/${t.p}/scenes/${ids[0]}/visual-mode`, payload: { mode: 'both' } })).statusCode, 422);
  assert.equal((await t.app.inject({ method: 'PUT', url: `/projects/${t.p}/scenes/NOPE/visual-mode`, payload: { mode: 'still' } })).statusCode, 404);
});
