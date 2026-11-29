import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openDb } from '../src/db.ts';
import { Engine } from '../src/engine.ts';
import { JobRunner } from '../src/jobs.ts';

async function until(predicate: () => boolean) {
  for (let i = 0; i < 300; i++) { if (predicate()) return; await delay(5); }
  assert.fail('Condition did not become true');
}

test('waiting jobs can be paused, prioritized and resumed; a running job cannot be paused; nothing else changes', async () => {
  const engine = new Engine(openDb());
  const project = engine.createProject('Queue', ['en']);
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const runner = new JobRunner(engine, { block: async () => { order.push('block'); await gate; }, work: async (c) => { order.push(String(c.params.name)); } });
  const first = runner.enqueue('block', { projectId: project });
  await until(() => runner.get(first.id).state === 'running');
  const a = runner.enqueue('work', { projectId: project, params: { name: 'a' } });
  const b = runner.enqueue('work', { projectId: project, params: { name: 'b' } });
  const c = runner.enqueue('work', { projectId: project, params: { name: 'c' } });
  assert.throws(() => runner.pause(first.id), /running job cannot be paused/);
  assert.throws(() => runner.prioritize(first.id), /already running/);
  runner.pause(a.id);
  assert.equal(runner.get(a.id).state, 'queued', 'a paused job stays queued, so duplicate-work checks still see it');
  assert.equal(runner.get(a.id).paused, true);
  runner.prioritize(c.id);
  release();
  await runner.idle();
  assert.deepEqual(order, ['block', 'c', 'b'], 'the prioritized job ran first and the paused job did not run');
  assert.equal(runner.get(a.id).state, 'queued');
  runner.resume(a.id);
  await runner.idle();
  assert.deepEqual(order, ['block', 'c', 'b', 'a']);
  assert.equal(runner.get(a.id).state, 'succeeded');
  assert.throws(() => runner.resume(a.id), /Only a paused job/);
  assert.throws(() => runner.pause(a.id), /already succeeded/);
});

test('a paused job can be cancelled, survives a restart paused, and a prioritized one stays ahead of later ones', async () => {
  const db = openDb();
  const engine = new Engine(db);
  const project = engine.createProject('Queue', ['en']);
  const ran: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const handlers = { block: async () => { await gate; }, work: async (c: { params: Record<string, unknown> }) => { ran.push(String(c.params.name)); } };
  const runner = new JobRunner(engine, handlers as never);
  const first = runner.enqueue('block', { projectId: project });
  await until(() => runner.get(first.id).state === 'running');
  const p = runner.enqueue('work', { projectId: project, params: { name: 'p' } });
  const x = runner.enqueue('work', { projectId: project, params: { name: 'x' } });
  const y = runner.enqueue('work', { projectId: project, params: { name: 'y' } });
  runner.pause(p.id); runner.prioritize(y.id); runner.prioritize(x.id);
  assert.ok(runner.get(x.id).priority > runner.get(y.id).priority, 'the most recent prioritize goes first');
  const second = runner.enqueue('work', { projectId: project, params: { name: 'z' } });
  release(); await runner.idle();
  assert.deepEqual(ran, ['x', 'y', 'z']);
  // a restarted runner leaves the paused job alone
  const again = new JobRunner(engine, handlers as never);
  await delay(30);
  assert.equal(again.get(p.id).paused, true);
  assert.equal(again.get(p.id).state, 'queued');
  assert.equal(again.cancel(p.id).state, 'cancelled', 'a paused job can be cancelled');
  assert.ok(second);
});
