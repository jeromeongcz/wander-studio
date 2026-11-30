import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openDb } from '../src/db.ts';
import { Engine, EngineError } from '../src/engine.ts';
import { JobRunner } from '../src/jobs.ts';

const light = (k: string) => k.startsWith('light');
async function until(p: () => boolean) { for (let i = 0; i < 400; i++) { if (p()) return; await delay(5); } assert.fail('Condition did not become true'); }

function rig(parallel: number, extra: Record<string, unknown> = {}) {
  const engine = new Engine(openDb());
  const project = engine.createProject('Q', ['en']);
  const live = { now: 0, max: 0, heavy: 0, maxHeavy: 0, order: [] as string[] };
  const gates = new Map<string, () => void>();
  const work = (kind: string) => async (c: { params: Record<string, unknown> }) => {
    const name = String(c.params.name);
    live.now++; live.max = Math.max(live.max, live.now); live.order.push(name);
    if (!light(kind)) { live.heavy++; live.maxHeavy = Math.max(live.maxHeavy, live.heavy); }
    await new Promise<void>((r) => gates.set(name, r));
    live.now--; if (!light(kind)) live.heavy--;
  };
  const runner = new JobRunner(engine, { light_a: work('light_a'), heavy_a: work('heavy_a'), limited: async () => { throw new EngineError('RATE_LIMITED', 'slow down'); }, quick: async (c: { params: Record<string, unknown> }) => { live.order.push(String(c.params.name)); } } as never, undefined, { parallel: () => parallel, heavy: (k) => !light(k), cooldownMs: 120, ...extra });
  return { engine, project, runner, live, release: (n: string) => gates.get(n)?.() };
}

test('by default jobs run strictly one at a time, in priority order', async () => {
  const r = rig(1);
  r.runner.enqueue('light_a', { projectId: r.project, params: { name: 'a' } });
  r.runner.enqueue('light_a', { projectId: r.project, params: { name: 'b' } });
  r.runner.enqueue('heavy_a', { projectId: r.project, params: { name: 'c' } });
  await until(() => r.live.now === 1);
  await delay(40);
  assert.equal(r.live.max, 1, 'nothing overlaps');
  for (const n of ['a', 'b', 'c']) { await until(() => r.live.order.includes(n)); r.release(n); await delay(10); }
  await r.runner.idle();
  assert.deepEqual(r.live.order, ['a', 'b', 'c']);
});

test('with more than one allowed, AI-only jobs overlap, but renders take one lane at a time', async () => {
  const r = rig(3);
  for (const n of ['l1', 'l2']) r.runner.enqueue('light_a', { projectId: r.project, params: { name: n } });
  for (const n of ['h1', 'h2']) r.runner.enqueue('heavy_a', { projectId: r.project, params: { name: n } });
  await until(() => r.live.now >= 3);
  assert.deepEqual(r.live.order.slice().sort(), ['h1', 'l1', 'l2'], 'two light jobs and one heavy job run together; the second heavy waits');
  r.release('h1'); await until(() => r.live.order.includes('h2'));
  for (const n of ['l1', 'l2', 'h2']) r.release(n);
  await r.runner.idle();
  assert.equal(r.live.maxHeavy, 1, 'never two renders at once');
  assert.ok(r.live.max <= 3, 'never more than the limit');
});

test('a provider rate limit holds waiting AI jobs for a short while but not other work, then they start again', async () => {
  const r = rig(2);
  const ai = (name: string, kind: string) => r.runner.enqueue(kind, { projectId: r.project, params: { name, ai: { provider: 'x' } } });
  ai('trigger', 'limited');
  await until(() => r.runner.cooldownSeconds() > 0 || r.runner.get(r.runner.list(r.project)[0].id).state === 'failed');
  const held = ai('held', 'quick');
  r.runner.enqueue('quick', { projectId: r.project, params: { name: 'other' } });
  await until(() => r.live.order.includes('other'));
  assert.ok(!r.live.order.includes('held'), 'the AI job is held back');
  assert.equal(r.runner.get(held.id).state, 'queued', 'and still waiting, not failed or dropped');
  await until(() => r.live.order.includes('held'));
  assert.equal(r.runner.get(held.id).state, 'succeeded');
  assert.equal(r.runner.cooldownSeconds(), 0);
});

test('restart recovery still works with several lanes: a job that was running is failed, never silently replayed; queued ones start', async () => {
  const r = rig(2);
  r.engine.db.prepare("INSERT INTO jobs (id, project_id, kind, state, params_json, created_at, updated_at) VALUES ('01JRUNNINGBEFORERESTART00001', ?, 'heavy_a', 'running', '{}', ?, ?)").run(r.project, new Date().toISOString(), new Date().toISOString());
  r.engine.db.prepare("INSERT INTO jobs (id, project_id, kind, state, params_json, created_at, updated_at) VALUES ('01JQUEUEDBEFORERESTART000002', ?, 'quick', 'queued', '{\"name\":\"after\"}', ?, ?)").run(r.project, new Date().toISOString(), new Date().toISOString());
  const again = new JobRunner(r.engine, { heavy_a: async () => { throw new Error('must not be replayed'); }, quick: async (c: { params: Record<string, unknown> }) => { r.live.order.push(String(c.params.name)); } } as never, undefined, { parallel: () => 2 });
  await again.idle();
  assert.equal(again.get('01JRUNNINGBEFORERESTART00001').state, 'failed');
  assert.equal(again.get('01JQUEUEDBEFORERESTART000002').state, 'succeeded');
  assert.deepEqual(r.live.order, ['after']);
});

test('the setting is validated and saved; the default stays one at a time', async () => {
  const { buildApi } = await import('../src/api.ts');
  const engine = new Engine(openDb());
  const app = buildApi(engine, {});
  assert.equal((await app.inject({ url: '/jobs-settings' })).json().parallel, 1);
  assert.equal((await app.inject({ method: 'PUT', url: '/jobs-settings', payload: { parallel: 9 } })).statusCode, 422);
  assert.equal((await app.inject({ method: 'PUT', url: '/jobs-settings', payload: { parallel: 'two' } })).statusCode, 422);
  assert.equal((await app.inject({ method: 'PUT', url: '/jobs-settings', payload: { parallel: 2 } })).json().parallel, 2);
  assert.equal((await app.inject({ url: '/jobs-settings' })).json().parallel, 2);
});
