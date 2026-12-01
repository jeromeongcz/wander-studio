import assert from 'node:assert/strict';
import test from 'node:test';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { addLanguage, createProject } from '../src/pipeline.ts';
import { parseAdaptation } from '../src/research/adapter.ts';
import { Studio } from '../src/services.ts';
import { LLMProviderRegistry } from '../src/providers/llm/registry.ts';
import { newResearchContent } from '../src/studios/research.ts';
import type { TextLLMProvider } from '../src/providers/llm/types.ts';

const sections = (n: number) => ({ title: 'Story', visual_style: 'dark_folklore', characters: [], sections: Array.from({ length: n }, (_, i) => ({ kind: i === 0 ? 'hook' : i === n - 1 ? 'cta' : 'main', text: `Scene ${i} of the old lantern story.`, visual: { setting: `place ${i}`, action: 'a lantern sways' }, animation_plan: { mode: 'animated', duration: 3, beats: [{ start: 0, end: 2, actor: 'keeper', action: 'lifts the lantern' }] } })) });

function rig(opts: { scenes?: number; failDirectionOnce?: boolean; gate?: Promise<void>; badAdaptOnce?: boolean } = {}) {
  const calls = { script: 0, direction: 0, adapt: 0, failed: false };
  const mk = (id: string): TextLLMProvider => ({ id, name: id, kind: 'text', terms: {}, async healthCheck() { return { ok: true, detail: 'ok', checkedAt: '' }; },
    async generateText(a: { prompt: string }) {
      if (a.prompt.startsWith('You are adapting')) {
        calls.adapt++;
        if (opts.badAdaptOnce && calls.adapt === 1) return JSON.stringify({ sections: [] });
        const source = JSON.parse(a.prompt.slice(a.prompt.indexOf('Source sections:') + 'Source sections:'.length));
        return JSON.stringify({ sections: source.map((s: any) => ({ id: s.id, kind: s.kind, text: `Adapted: ${s.text}` })) });
      }
      if (/scene_id "/.test(a.prompt)) {
        calls.direction++;
        if (opts.failDirectionOnce && !calls.failed) { calls.failed = true; throw Object.assign(new Error('slow down'), { code: 'RATE_LIMITED' }); }
        return JSON.stringify({ scenes: [...a.prompt.matchAll(/scene_id "(\w+)"/g)].map((m) => ({ scene_id: m[1], mode: 'animated', environment: 'a forest at night', beats: [{ at: 0, action: 'the lantern sways' }], camera: { movement: 'static' } })) });
      }
      calls.script++;
      if (opts.gate) await opts.gate;
      return JSON.stringify(sections(opts.scenes ?? 4));
    } } as unknown as TextLLMProvider);
  const registry = new LLMProviderRegistry(); registry.register(mk('fake')); registry.register(mk('other')); registry.setActive('fake');
  const engine = new Engine(openDb());
  const studio = new Studio(engine, { creativeGate: 'enforce' }, registry);
  const p = createProject(engine, { name: 'T', languages: ['en'], formats: ['vertical_9x16'] });
  const art = (k: string) => engine.list(p, { kind: k as never })[0];
  const research = { ...newResearchContent('Story'), sources: [{ id: 's1', url: 'https://example.org' }], checklist: newResearchContent('x').checklist.map((k) => ({ ...k, done: true })) };
  engine.saveVersion(art('research').id, research, { actor: 'user' }); engine.submitForReview(art('research').id, 'user'); engine.approve(art('research').id, { actor: 'user' });
  const run = async (o: Record<string, unknown> = {}) => { const r = studio.creative.start(p, { seconds: 45, scenes: 4, config: { animatedSvg: { mode: 'animated' } }, ...o }); await studio.jobs.idle(); return { ...r, job: studio.jobs.get(r.job.id) }; };
  return { engine, studio, p, art, calls, run, registry };
}

test('Generate All writes the script, its language version, storyboard and direction on shared scene ids, and approves nothing', async () => {
  const t = rig();
  const r = await t.run();
  assert.equal(r.job.state, 'succeeded', JSON.stringify(r.job.error));
  for (const k of ['script_base', 'script_lang', 'storyboard', 'animation_direction']) assert.notEqual(t.art(k).state, 'approved', `${k} must wait for the person`);
  const sb = t.engine.getContent(t.art('storyboard').id) as any;
  const dir = t.engine.getContent(t.art('animation_direction').id) as any;
  assert.equal(sb.scenes.length, 4);
  assert.deepEqual(dir.scenes.map((s: any) => s.scene_id).sort(), sb.scenes.map((s: any) => s.scene_id).sort(), 'direction uses the storyboard\'s scene ids');
  assert.equal(t.calls.script, 1);
  assert.ok(t.calls.direction >= 1);
  assert.equal((t.engine.db.prepare("SELECT COUNT(*) AS n FROM ai_usage WHERE stage = 'script'").get() as any).n, 1);
  assert.deepEqual((r.job.result as any).stages.map((x: any) => x.stage), ['script', 'languages', 'storyboard', 'direction']);
  const words = (k: string) => (t.engine.getContent(t.art(k).id) as any).sections.map((s: any) => [s.id, s.text]);
  assert.deepEqual(words('script_lang'), words('script_base'), 'the same-language version repeats the script');
  // no artwork was made
  assert.equal(t.engine.list(t.p, { kind: 'scene_asset' }).filter((a) => a.current_version_id).length, 0);
});

test('existing content is replaced only after confirmation, approved content only after reopening', async () => {
  const t = rig();
  await t.run();
  assert.throws(() => t.studio.creative.start(t.p, { seconds: 45, scenes: 4 }), (e: any) => e.code === 'VALIDATION' && /Confirm replacing/.test(e.message));
  t.engine.submitForReview(t.art('script_base').id, 'user');
  t.engine.approve(t.art('script_base').id, { actor: 'user' });
  assert.throws(() => t.studio.creative.start(t.p, { stages: ['script'], seconds: 45, scenes: 4, replace: true }), (e: any) => e.code === 'PROTECTED');
  const ok = t.studio.creative.start(t.p, { stages: ['script'], seconds: 45, scenes: 4, replace: true, reopen: true });
  await t.studio.jobs.idle();
  assert.equal(t.studio.jobs.get(ok.job.id).state, 'succeeded');
  assert.ok(ok.impact.downstream.length > 0, 'the impact lists what depends on the script');
});

test('selective regeneration touches only the chosen scene and leaves other plans byte-for-byte alone', async () => {
  const t = rig();
  await t.run();
  const before = t.engine.getContent(t.art('animation_direction').id) as any;
  const one = before.scenes[1].scene_id;
  const callsBefore = t.calls.direction;
  const r = await t.run({ stages: ['direction'], sceneIds: [one], replace: true });
  assert.equal(r.job.state, 'succeeded', JSON.stringify(r.job.error));
  const after = t.engine.getContent(t.art('animation_direction').id) as any;
  for (const s of before.scenes) if (s.scene_id !== one) assert.deepEqual(after.scenes.find((x: any) => x.scene_id === s.scene_id), s);
  assert.equal(t.calls.script, 1, 'the script was not asked for again');
  assert.equal(t.calls.direction - callsBefore, 1, 'one bounded request for one scene');
  const sbOnly = await t.run({ stages: ['storyboard'], sceneIds: [one], replace: true });
  assert.equal(sbOnly.job.state, 'succeeded', JSON.stringify(sbOnly.job.error));
  assert.equal(t.calls.script, 1);
  assert.equal(t.calls.direction - callsBefore, 1, 'redrafting a storyboard scene is deterministic: no AI request');
});

test('a failed stage is retried from its checkpoint: the finished script is not written again', async () => {
  const t = rig({ failDirectionOnce: true });
  const first = await t.run();
  assert.equal(first.job.state, 'failed');
  assert.equal(t.calls.script, 1);
  assert.ok(first.job.checkpoints!.some((c: any) => c.stage === 'creative:script' && c.state === 'complete'));
  const again = t.studio.jobs.retry(first.job.id);
  await t.studio.jobs.idle();
  assert.equal(t.studio.jobs.get(again.id).state, 'succeeded', JSON.stringify(t.studio.jobs.get(again.id).error));
  assert.equal((t.studio.jobs.get(again.id).params as any).snapshot.id, (first.job.params as any).snapshot.id, 'the retry runs on the original configuration snapshot');
  assert.equal(t.calls.script, 1, 'no second script request');
});

test('the plan never switches provider: a changed provider refuses the job before anything is sent', async () => {
  const t = rig();
  const pin = t.studio.pinAI('script');
  t.registry.setActive('other');
  const job = t.studio.jobs.enqueue('creative_plan', { projectId: t.p, artifactId: t.art('script_base').id, params: { stages: ['script'], replace: false, reopen: false, ais: { script: pin }, snapshot: { id: 'x', at: '', config: { seconds: 45, scenes: 4, notes: '', formats: ['vertical_9x16'], cinematic: {}, animatedSvg: { mode: 'animated' }, direction: { preset: 'natural', intensity: 'medium' }, languages: [] }, fingerprints: { script: 'a', storyboard: 'b', direction: 'c' } } } });
  await t.studio.jobs.idle();
  assert.equal(t.studio.jobs.get(job.id).state, 'failed');
  assert.equal(t.calls.script, 0);
});

test('the unified scene review and the impact preview read state only (no AI, no changes)', async () => {
  const t = rig();
  await t.run();
  const callsBefore = t.calls.script + t.calls.direction;
  const view = t.studio.creative.scenes(t.p);
  assert.equal(view.scenes.length, 4);
  assert.ok(view.scenes.every((s) => s.script && s.direction.has_plan && !s.stale));
  assert.deepEqual(view.unplanned_scenes, []);
  const impact = t.studio.creative.impact(t.p, { stages: ['script'] });
  assert.ok(impact.replaces.includes('script'));
  assert.equal(t.calls.script + t.calls.direction, callsBefore);
});

test('Approve Creative Plan approves in dependency order and stops at the first artifact that is not ready', async () => {
  const t = rig();
  await t.run({ seconds: 20, scenes: 4 });
  const states = () => ['script_base', 'script_lang', 'storyboard', 'animation_direction'].map((k) => t.art(k).state);
  assert.deepEqual(states(), ['in_progress', 'in_progress', 'in_progress', 'in_progress'], 'generation approved nothing');
  const done = await t.studio.creative.approve(t.p);
  assert.equal(done.stopped, null);
  assert.deepEqual(done.approved, ['Base script', 'Script (en)', 'Storyboard', 'Animation direction']);
  assert.deepEqual(states(), ['approved', 'approved', 'approved', 'approved']);
});

test('edits invalidate only what depends on them: a storyboard camera edit leaves the script approved, a script edit sends the plan back, a provider change alone changes nothing', async () => {
  const t = rig();
  await t.run({ seconds: 20, scenes: 4 });
  const done = await t.studio.creative.approve(t.p);
  assert.equal(done.stopped, null);
  const states = () => Object.fromEntries(['script_base', 'script_lang', 'storyboard', 'animation_direction'].map((k) => [k, t.art(k).state]));
  const all = { script_base: 'approved', script_lang: 'approved', storyboard: 'approved', animation_direction: 'approved' };
  assert.deepEqual(states(), all);
  t.registry.setActive('other');
  assert.deepEqual(states(), all, 'a provider change alone invalidates nothing');
  t.registry.setActive('fake');
  // camera-only edit in the storyboard (reopened by the person): the script and its language stay approved
  const sb = t.engine.getContent(t.art('storyboard').id) as any;
  sb.scenes[1].camera = { movement: 'zoom' };
  t.studio.save(t.art('storyboard').id, sb, { actor: 'user', reopen: true });
  assert.equal(t.art('script_base').state, 'approved');
  assert.equal(t.art('script_lang').state, 'approved');
  assert.equal(t.art('storyboard').state, 'in_progress');
  assert.equal(t.art('animation_direction').state, 'needs_revision', 'the plan that depends on the storyboard is marked, not regenerated');
  assert.equal(t.calls.script + t.calls.direction, 2, 'no AI request for a manual edit');
  // a script edit sends the storyboard and direction back for revision
  const script = t.engine.getContent(t.art('script_base').id) as any;
  script.sections[0].text = 'A different opening line for the lantern story.';
  t.studio.save(t.art('script_base').id, script, { actor: 'user', reopen: true });
  assert.equal(t.art('script_base').state, 'in_progress');
  assert.notEqual(t.art('storyboard').state, 'approved');
  assert.equal(t.art('script_lang').state, 'needs_revision');
});

test('a second plan for the same project is refused while one is running, and cancelling stops before the next step', async () => {
  let open!: () => void;
  const t = rig({ gate: new Promise<void>((r) => { open = r; }) });
  const first = t.studio.creative.start(t.p, { seconds: 45, scenes: 4 });
  assert.throws(() => t.studio.creative.start(t.p, { seconds: 45, scenes: 4 }), (e: any) => e.code === 'BUSY', 'no duplicate job for the same project');
  while (t.calls.script === 0) await new Promise((r) => setTimeout(r, 5)); // the script request is in flight
  t.studio.jobs.cancel(first.job.id);
  open();
  await t.studio.jobs.idle();
  const job = t.studio.jobs.get(first.job.id);
  assert.equal(job.state, 'cancelled');
  assert.equal(t.engine.getContent(t.art('script_base').id), null, 'a provider result returned after cancellation is not saved');
  assert.equal(t.calls.direction, 0, 'nothing further was asked after cancelling');
  assert.notEqual(t.art('script_base').state, 'approved');
});

test('changing one scene\'s timing keeps every other scene, the script and the other motion plans as they were', async () => {
  const t = rig();
  await t.run({ seconds: 20, scenes: 4 });
  const sb = t.engine.getContent(t.art('storyboard').id) as any;
  const script = JSON.stringify(t.engine.getContent(t.art('script_base').id));
  const dir = JSON.stringify(t.engine.getContent(t.art('animation_direction').id));
  const before = JSON.parse(JSON.stringify(sb.scenes));
  sb.scenes[0].target_duration = 9;
  t.studio.save(t.art('storyboard').id, sb, { actor: 'user' });
  const after = (t.engine.getContent(t.art('storyboard').id) as any).scenes;
  assert.equal(after[0].target_duration, 9);
  for (let i = 1; i < after.length; i++) assert.deepEqual(after[i], before[i]);
  assert.equal(JSON.stringify(t.engine.getContent(t.art('script_base').id)), script);
  assert.equal(JSON.stringify(t.engine.getContent(t.art('animation_direction').id)), dir, 'the motion plans were not regenerated');
  assert.equal(t.calls.script + t.calls.direction, 2);
});

test('each other required language is adapted by the AI, checked against the script, and left unapproved; optional ones are not sent', async () => {
  const t = rig();
  addLanguage(t.engine, t.p, 'taglish');
  addLanguage(t.engine, t.p, 'tl');
  t.studio.creativeConfig.save(t.p, { optionalLanguages: ['tl'] });
  const r = await t.run({ seconds: 20, scenes: 4 });
  assert.equal(r.job.state, 'succeeded', JSON.stringify(r.job.error));
  assert.equal(t.calls.adapt, 1);
  const byLang = Object.fromEntries(t.engine.list(t.p, { kind: 'script_lang' }).map((a) => [a.lang_code, a]));
  const text = (id: string) => (t.engine.getContent(id) as any).sections.map((s: any) => s.text);
  assert.ok(text(byLang.taglish!.id).every((x: string) => x.startsWith('Adapted: ')));
  assert.equal(byLang.taglish!.state, 'in_progress');
  assert.equal(byLang.tl!.current_version_id, null);
  assert.equal((await t.studio.creative.approve(t.p)).stopped, null);
});

test('a failed adaptation saves nothing for that language, and a retry asks only for what is missing', async () => {
  const t = rig({ badAdaptOnce: true });
  addLanguage(t.engine, t.p, 'taglish');
  const first = await t.run({ seconds: 20, scenes: 4 });
  assert.equal(first.job.state, 'failed');
  const lang = () => t.engine.list(t.p, { kind: 'script_lang' }).find((a) => a.lang_code === 'taglish')!;
  assert.equal(lang().current_version_id, null);
  const again = t.studio.jobs.retry(first.job.id);
  await t.studio.jobs.idle();
  assert.equal(t.studio.jobs.get(again.id).state, 'succeeded', JSON.stringify(t.studio.jobs.get(again.id).error));
  assert.ok(lang().current_version_id);
  assert.deepEqual([t.calls.script, t.calls.adapt], [1, 2]);
});

test('an adaptation must keep the sections and figures and cannot just repeat the script', () => {
  const base = { title: 'T', lang: 'en', preset: 'short_lt30', sections: [{ id: 's1', kind: 'hook', text: 'It has 1,000 arms.' }, { id: 's2', kind: 'closing', text: 'The end.' }] } as never;
  const answer = (a: string, b: string, ids = ['s1', 's2']) => JSON.stringify({ sections: [{ id: ids[0], text: a }, { id: ids[1], text: b }] });
  assert.equal(parseAdaptation(answer('May 1000 itong braso.', 'Wakas.'), base).length, 2);
  assert.throws(() => parseAdaptation(answer('Marami itong braso.', 'Wakas.'), base), /does not match/);
  assert.throws(() => parseAdaptation(answer('May 1000 braso.', ''), base), /does not match/);
  assert.throws(() => parseAdaptation(answer('May 1000 braso.', 'Wakas.', ['s2', 's1']), base), /same sections/);
  assert.throws(() => parseAdaptation(answer('It has 1,000 arms.', 'The end.'), base), /untranslated/);
});
