import assert from 'node:assert/strict';
import test from 'node:test';
import { Engine, EngineError } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { buildApi } from '../src/api.ts';
import { metered, recordUsage, summarizeUsage } from '../src/ai-usage.ts';
import type { LLMTokenUsage, TextLLMProvider } from '../src/providers/llm/types.ts';

const fake = (behaviour: (args: any) => Promise<string>, usage?: LLMTokenUsage): TextLLMProvider => ({
  id: 'fake', name: 'Fake', kind: 'text', async healthCheck() { return { ok: true, detail: 'ok' }; },
  async generateText(args: any) { if (usage) args.onUsage?.(usage); return behaviour(args); },
} as unknown as TextLLMProvider);

test('a metered call is recorded with provider, model, stage, duration and the reported tokens, and the answer is unchanged', async () => {
  const engine = new Engine(openDb());
  const p = metered(engine, fake(async () => 'the answer', { inputTokens: 120, outputTokens: 30, totalTokens: 150 }), { stage: 'script', project_id: 'P1', model: 'm-default' });
  assert.equal(await p.generateText({ prompt: 'x', model: 'm-explicit' } as never), 'the answer');
  assert.equal(p.id, 'fake', 'everything else on the provider still works');
  const { summary, recent } = summarizeUsage(engine, { project_id: 'P1' });
  assert.equal(summary.calls, 1);
  const r = recent[0];
  assert.deepEqual({ stage: r.stage, provider: r.provider, model: r.model, ok: r.ok, input: r.input_tokens, output: r.output_tokens, total: r.total_tokens, cost: r.cost_usd }, { stage: 'script', provider: 'fake', model: 'm-explicit', ok: 1, input: 120, output: 30, total: 150, cost: null });
  assert.ok(r.duration_ms >= 0);
  assert.ok(!JSON.stringify(recent).includes('the answer') && !JSON.stringify(recent).includes('"x"'), 'no prompt or answer is stored');
});

test('tokens a provider does not report are NULL and counted as unreported, never as zero', async () => {
  const engine = new Engine(openDb());
  await metered(engine, fake(async () => 'a'), { stage: 'research' }).generateText({ prompt: 'q' } as never);
  await metered(engine, fake(async () => 'b', { inputTokens: 10, outputTokens: 5 }), { stage: 'research' }).generateText({ prompt: 'q' } as never);
  await metered(engine, fake(async () => 'c', { inputTokens: 0, outputTokens: 0 }), { stage: 'research' }).generateText({ prompt: 'q' } as never);
  const rows = summarizeUsage(engine).recent.sort((a, b) => a.id.localeCompare(b.id));
  assert.equal(rows[0].input_tokens, null, 'unreported');
  assert.equal(rows[1].total_tokens, 15, 'the total is the sum when only the parts were reported');
  assert.equal(rows[2].input_tokens, 0, 'a reported zero stays zero');
  const { summary } = summarizeUsage(engine);
  assert.equal(summary.calls_without_tokens, 1, 'only the call that reported nothing is "unavailable"');
  assert.equal(summary.input_tokens, 10);
});

test('a failed call is recorded with its error code and the error still reaches the caller', async () => {
  const engine = new Engine(openDb());
  const p = metered(engine, fake(async () => { throw new EngineError('RATE_LIMITED', 'slow down'); }), { stage: 'storyboard', job_id: 'J1' });
  await assert.rejects(() => p.generateText({ prompt: 'q' } as never), (e: any) => e.code === 'RATE_LIMITED');
  const { summary, recent } = summarizeUsage(engine);
  assert.equal(summary.failed, 1);
  assert.deepEqual({ ok: recent[0].ok, code: recent[0].error_code, job: recent[0].job_id }, { ok: 0, code: 'RATE_LIMITED', job: 'J1' });
});

test('summaries group by stage, provider and model and filter by project and stage', () => {
  const engine = new Engine(openDb());
  const add = (stage: string, project_id: string, input: number | null, model = 'm1') => recordUsage(engine, { project_id, job_id: null, stage, provider: 'prov', model, reasoning: null, input_tokens: input, output_tokens: input === null ? null : 1, total_tokens: null, cost_usd: null, duration_ms: 100, ok: 1, error_code: null });
  add('script', 'A', 10); add('script', 'A', 20); add('storyboard', 'A', null); add('script', 'B', 5, 'm2');
  const all = summarizeUsage(engine);
  assert.equal(all.summary.calls, 4);
  assert.deepEqual(all.summary.by_stage.find((g) => g.stage === 'script' && g.model === 'm1')!.calls, 2);
  assert.equal(all.summary.by_stage.find((g) => g.stage === 'storyboard')!.calls_without_tokens, 1);
  assert.equal(summarizeUsage(engine, { project_id: 'A' }).summary.calls, 3);
  assert.equal(summarizeUsage(engine, { project_id: 'A', stage: 'script' }).summary.input_tokens, 30);
  assert.equal(summarizeUsage(engine, { project_id: 'nobody' }).summary.calls, 0);
});

test('GET /ai/usage serves the ledger', async () => {
  const engine = new Engine(openDb());
  recordUsage(engine, { project_id: 'A', job_id: null, stage: 'script', provider: 'prov', model: null, reasoning: null, input_tokens: 7, output_tokens: 3, total_tokens: 10, cost_usd: null, duration_ms: 5, ok: 1, error_code: null });
  const app = buildApi(engine, { root: '/tmp' } as never);
  const r = await app.inject({ method: 'GET', url: '/ai/usage?project_id=A' });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().summary.input_tokens, 7);
  assert.equal(r.json().recent[0].model, null);
  await app.close();
});
