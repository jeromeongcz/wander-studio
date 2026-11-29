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
