import assert from 'node:assert/strict';
import test from 'node:test';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { createProject } from '../src/pipeline.ts';
import { Studio } from '../src/services.ts';
import { LLMProviderRegistry } from '../src/providers/llm/registry.ts';
import { newResearchContent } from '../src/studios/research.ts';
import type { TextLLMProvider } from '../src/providers/llm/types.ts';

const sections = (n: number) => ({ title: 'Story', visual_style: 'dark_folklore', characters: [], sections: Array.from({ length: n }, (_, i) => ({ kind: i === 0 ? 'hook' : i === n - 1 ? 'cta' : 'main', text: `Scene ${i} of the old lantern story.`, visual: { setting: `place ${i}`, action: 'a lantern sways' }, animation_plan: { mode: 'animated', duration: 3, beats: [{ start: 0, end: 2, actor: 'keeper', action: 'lifts the lantern' }] } })) });

function rig(opts: { scenes?: number; failDirectionOnce?: boolean; gate?: Promise<void> } = {}) {
  const calls = { script: 0, direction: 0, failed: false };
  const mk = (id: string): TextLLMProvider => ({ id, name: id, kind: 'text', terms: {}, async healthCheck() { return { ok: true, detail: 'ok', checkedAt: '' }; },
    async generateText(a: { prompt: string }) {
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

test('Generate All writes the script, storyboard and direction on shared scene ids, and approves nothing', async () => {
  const t = rig();
  const r = await t.run();
  assert.equal(r.job.state, 'succeeded', JSON.stringify(r.job.error));
  for (const k of ['script_base', 'storyboard', 'animation_direction']) assert.notEqual(t.art(k).state, 'approved', `${k} must wait for the person`);
  const sb = t.engine.getContent(t.art('storyboard').id) as any;
  const dir = t.engine.getContent(t.art('animation_direction').id) as any;
  assert.equal(sb.scenes.length, 4);
  assert.deepEqual(dir.scenes.map((s: any) => s.scene_id).sort(), sb.scenes.map((s: any) => s.scene_id).sort(), 'direction uses the storyboard\'s scene ids');
  assert.equal(t.calls.script, 1);
  assert.ok(t.calls.direction >= 1);
  assert.equal((t.engine.db.prepare("SELECT COUNT(*) AS n FROM ai_usage WHERE stage = 'script'").get() as any).n, 1);
  assert.deepEqual((r.job.result as any).stages.map((x: any) => x.stage), ['script', 'storyboard', 'direction']);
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
  assert.deepEqual(states(), ['in_progress', 'not_started', 'in_progress', 'in_progress'], 'generation approved nothing');
  const first = await t.studio.creative.approve(t.p);
  assert.deepEqual(first.approved, ['Base script']);
  assert.match(first.stopped!.label, /Script \(en\)/, 'stopped at the language version, which has no content yet');
  assert.deepEqual(states(), ['approved', 'not_started', 'in_progress', 'in_progress'], 'nothing after the blocker was approved');
  t.studio.seedFromBase(t.art('script_lang').id);
  const second = await t.studio.creative.approve(t.p);
  assert.equal(second.stopped, null);
  assert.deepEqual(second.approved, ['Script (en)', 'Storyboard', 'Animation direction']);
  assert.deepEqual(states(), ['approved', 'approved', 'approved', 'approved']);
});

test('edits invalidate only what depends on them: a storyboard camera edit leaves the script approved, a script edit sends the plan back, a provider change alone changes nothing', async () => {
  const t = rig();
  await t.run({ seconds: 20, scenes: 4 });
  await t.studio.creative.approve(t.p);
  t.studio.seedFromBase(t.art('script_lang').id);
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
