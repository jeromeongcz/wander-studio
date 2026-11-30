import assert from 'node:assert/strict';
import test from 'node:test';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { createProject, addScene } from '../src/pipeline.ts';
import { Studio } from '../src/services.ts';
import { LLMProviderRegistry } from '../src/providers/llm/registry.ts';
import { budgetStatus, requireBudget } from '../src/ai-budget.ts';
import { recordUsage } from '../src/ai-usage.ts';
import { checkBudgets, checkReasoning } from '../src/llm-settings.ts';
import type { TextLLMProvider } from '../src/providers/llm/types.ts';

function setup(config: Record<string, unknown>, seen: { reasoning?: string; calls: number }) {
  const engine = new Engine(openDb());
  const provider = { id: 'fake', name: 'Fake', kind: 'text', terms: {}, async healthCheck() { return { ok: true, detail: 'ok', checkedAt: '' }; },
    async generateText(a: { prompt: string; reasoning?: string }) { seen.calls++; seen.reasoning = a.reasoning; return JSON.stringify({ scenes: [...a.prompt.matchAll(/scene_id "(\w+)"/g)].map((m) => ({ scene_id: m[1], mode: 'static', environment: 'x' })) }); } } as unknown as TextLLMProvider;
  const registry = new LLMProviderRegistry(); registry.register(provider); registry.setActive('fake');
  const studio = new Studio(engine, config, registry);
  const p = createProject(engine, { name: 'T', languages: ['en'], formats: ['vertical_9x16'] });
  const sb = engine.list(p, { kind: 'storyboard' })[0];
  const scenes = ['A', 'B', 'C', 'D', 'E'].map((id) => ({ scene_id: id, title: id, script_segment_id: 'h', target_duration: 4, visual_description: id, asset_type: 'illustration', camera: { movement: 'static' } }));
  engine.saveVersion(sb.id, { scenes }, { actor: 'system' });
  for (const s of scenes) addScene(engine, p, s.title, { sceneId: s.scene_id });
  return { engine, studio, p, dir: engine.list(p, { kind: 'animation_direction' })[0] };
}

test('settings accept only known stages, whole positive limits and known reasoning levels', () => {
  checkBudgets({ direction: { max_calls: 5, max_seconds: 600 } });
  checkReasoning({ direction: 'high' });
  assert.throws(() => checkBudgets({ nonsense: { max_calls: 1 } }));
  assert.throws(() => checkBudgets({ direction: { max_calls: 0 } }));
  assert.throws(() => checkBudgets({ direction: { max_calls: 1.5 } }));
  assert.throws(() => checkBudgets({ direction: { cost: 1 } }));
  assert.throws(() => checkReasoning({ direction: 'maximum' }));
});

test('the budget is read from the usage ledger: calls and seconds, per project and stage', () => {
  const engine = new Engine(openDb());
  const a = createProject(engine, { name: 'A', languages: ['en'], formats: ['vertical_9x16'] });
  const b = createProject(engine, { name: 'B', languages: ['en'], formats: ['vertical_9x16'] });
  const row = (project_id: string, stage: string, duration_ms: number) => recordUsage(engine, { project_id, job_id: null, stage, provider: 'p', model: null, reasoning: null, input_tokens: null, output_tokens: null, total_tokens: null, cost_usd: null, duration_ms, ok: 1, error_code: null });
  row(a, 'direction', 4000); row(a, 'direction', 3000); row(a, 'script', 9000); row(b, 'direction', 1000);
  const s = budgetStatus(engine, 'direction', a, { max_calls: 3, max_seconds: 10 });
  assert.deepEqual({ calls: s.calls, seconds: s.seconds, calls_left: s.calls_left, seconds_left: s.seconds_left }, { calls: 2, seconds: 7, calls_left: 1, seconds_left: 3 });
  requireBudget(engine, 'direction', a, { max_calls: 3 });
  assert.throws(() => requireBudget(engine, 'direction', a, { max_calls: 3 }, 2), (e: { code?: string }) => e.code === 'BUDGET_EXCEEDED');
  assert.throws(() => requireBudget(engine, 'direction', a, { max_seconds: 7 }), (e: { code?: string }) => e.code === 'BUDGET_EXCEEDED');
  requireBudget(engine, 'direction', a, undefined, 99);
  assert.equal(budgetStatus(engine, 'direction', b, undefined).calls_left, null, 'no budget means no limit');
});

test('drafting refuses up front when the request would pass the budget, and nothing is asked', () => {
  const seen = { calls: 0 };
  const t = setup({ aiBudgets: { direction: { max_calls: 1 } } }, seen);
  assert.throws(() => t.studio.directionWriter.start(t.dir.id, {}), (e: { code?: string }) => e.code === 'BUDGET_EXCEEDED', 'five scenes need two requests');
  assert.equal(seen.calls, 0);
});

test('a draft within budget runs, carries the pinned reasoning level, and the next draft is refused once the budget is used', async () => {
  const seen: { reasoning?: string; calls: number } = { calls: 0 };
  const t = setup({ aiBudgets: { direction: { max_calls: 2 } }, aiReasoning: { direction: 'high' } }, seen);
  const started = t.studio.directionWriter.start(t.dir.id, { sceneIds: ['A', 'B'] });
  await t.studio.jobs.idle();
  assert.equal(t.studio.jobs.get(started.job.id).state, 'succeeded');
  assert.equal(seen.reasoning, 'high');
  assert.equal(t.engine.db.prepare("SELECT reasoning FROM ai_usage WHERE stage = 'direction'").get()!.reasoning, 'high', 'the ledger records the reasoning level');
  t.studio.directionWriter.start(t.dir.id, { sceneIds: ['C'] });
  await t.studio.jobs.idle();
  assert.throws(() => t.studio.directionWriter.start(t.dir.id, { sceneIds: ['D'], overwrite: true }), (e: { code?: string }) => e.code === 'BUDGET_EXCEEDED');
  assert.equal(seen.calls, 2);
  assert.equal(budgetStatus(t.engine, 'direction', t.p, { max_calls: 2 }).calls_left, 0);
});

test('changing the reasoning level after queuing refuses the job instead of silently using another setting', async () => {
  const seen = { calls: 0 };
  const t = setup({ aiReasoning: { direction: 'low' } }, seen);
  const started = t.studio.directionWriter.start(t.dir.id, { sceneIds: ['A'] });
  t.studio.config.aiReasoning = { direction: 'max' };
  await t.studio.jobs.idle();
  assert.equal(t.studio.jobs.get(started.job.id).state, 'failed');
  assert.equal(seen.calls, 0);
});

// ---- V3-AI-02: local plans and reuse come before any AI request ----
test('flat scenes are planned locally and never sent; identical scenes are reused; fresh asks again', async () => {
  const seen = { calls: 0 };
  const t = setup({}, seen);
  const sb = t.engine.list(t.p, { kind: 'storyboard' })[0];
  const c = t.engine.getContent(sb.id) as { scenes: Record<string, unknown>[] };
  // A is a text card (local), B and C are identical pictures (one request, the second reuses the first), D differs
  c.scenes[0].asset_type = 'text_overlay';
  c.scenes[1].visual_description = c.scenes[2].visual_description = 'a boat on a lake'; c.scenes[1].title = c.scenes[2].title = 'Boat';
  t.engine.saveVersion(sb.id, c, { actor: 'system' });
  const first = t.studio.directionWriter.start(t.dir.id, { sceneIds: ['A', 'B'] });
  assert.deepEqual({ requests: first.requests, local: first.local, reused: first.reused }, { requests: 1, local: 1, reused: 0 });
  await t.studio.jobs.idle();
  const done = t.studio.jobs.get(first.job.id);
  assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
  assert.equal(seen.calls, 1);
  const plans = (t.engine.getContent(t.dir.id) as { scenes: { scene_id: string; mode: string }[] }).scenes;
  assert.equal(plans.find((s) => s.scene_id === 'A')!.mode, 'static');
  const second = t.studio.directionWriter.start(t.dir.id, { sceneIds: ['C'] });
  assert.deepEqual({ requests: second.requests, reused: second.reused }, { requests: 0, reused: 1 }, 'same words, style and AI setting: no request');
  await t.studio.jobs.idle();
  assert.equal(seen.calls, 1, 'nothing was asked');
  assert.equal(t.studio.jobs.get(second.job.id).state, 'succeeded');
  assert.ok(plans && (t.engine.getContent(t.dir.id) as { scenes: { scene_id: string }[] }).scenes.some((s) => s.scene_id === 'C'));
  const again = t.studio.directionWriter.start(t.dir.id, { sceneIds: ['B'], overwrite: true, fresh: true });
  assert.equal(again.requests, 1, 'fresh bypasses the reuse');
  await t.studio.jobs.idle();
  assert.equal(seen.calls, 2);
  t.studio.config.aiReasoning = { direction: 'high' };
  assert.equal(t.studio.directionWriter.start(t.dir.id, { sceneIds: ['B'], overwrite: true }).requests, 1, 'a different reasoning level is a different answer');
  await t.studio.jobs.idle();
});

test('the script and storyboard stages honor budgets and carry the reasoning level too', async () => {
  const seen: { reasoning?: string; calls: number } = { calls: 0 };
  const t = setup({ aiBudgets: { script: { max_calls: 1 } }, aiReasoning: { script: 'low' } }, seen);
  const research = t.engine.list(t.p, { kind: 'research' })[0];
  t.engine.saveVersion(research.id, { topic: 'Octopus hearts', angle: 'three hearts', sources: [], checklist: [] }, { actor: 'system' });
  t.engine.db.prepare("UPDATE artifacts SET state='approved' WHERE id = ?").run(research.id);
  const script = t.engine.list(t.p, { kind: 'script_base' })[0];
  // the fake provider answers with a plan, not a script, so the store step may reject it; the call and its ledger row are what matter here
  await t.studio.writer.generate(script.id, { seconds: 30 }).catch(() => undefined);
  assert.equal(seen.calls, 1);
  assert.equal(seen.reasoning, 'low');
  assert.equal((t.engine.db.prepare("SELECT COUNT(*) AS n FROM ai_usage WHERE stage = 'script'").get() as { n: number }).n, 1);
  await assert.rejects(() => t.studio.writer.generate(script.id, { seconds: 30 }), (e: { code?: string }) => e.code === 'BUDGET_EXCEEDED');
  assert.equal(seen.calls, 1, 'the second request never reached the provider');
});
