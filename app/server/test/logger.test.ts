import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createLogger, fileSink, scrubText } from '../src/logger.ts';
import { openDb } from '../src/db.ts';
import { Engine, EngineError } from '../src/engine.ts';
import { JobRunner } from '../src/jobs.ts';
import { buildApi } from '../src/api.ts';

const capture = (level?: 'debug' | 'info' | 'warn' | 'error') => {
  const lines: any[] = [];
  return { lines, log: createLogger((l) => lines.push(JSON.parse(l)), { level, home: '/home/someone', now: () => new Date('2026-01-02T03:04:05Z') }) };
};

test('a log line is one JSON object with time, level and event', () => {
  const c = capture();
  c.log.info('thing.happened', { count: 3 });
  assert.deepEqual(c.lines, [{ t: '2026-01-02T03:04:05.000Z', level: 'info', event: 'thing.happened', count: 3 }]);
});

test('credentials, e-mail addresses and the home folder never reach the log', () => {
  const c = capture();
  c.log.error('x', { apiKey: 'sk-live-1', url: 'https://a:b@h.test/p?token=abc', note: 'mail jo@example.com about /home/someone/projects/x', header: 'Bearer abc.def', nested: { password: 'p', list: ['/home/someone/a'] }, error: new Error('failed for jo@example.com') });
  const text = JSON.stringify(c.lines);
  for (const bad of ['sk-live-1', 'a:b@', 'token=abc', 'jo@example.com', '/home/someone', 'abc.def', '"p"']) assert.ok(!text.includes(bad), `leaked ${bad}`);
  assert.match(text, /\[email\]/);
  assert.match(text, /~\/projects\/x/);
});

test('level filtering drops lower levels, and a throwing sink never throws', () => {
  const c = capture('warn');
  c.log.debug('a'); c.log.info('b'); c.log.warn('c'); c.log.error('d');
  assert.deepEqual(c.lines.map((l) => l.event), ['c', 'd']);
  const bad = createLogger(() => { throw new Error('disk'); });
  assert.doesNotThrow(() => bad.error('e'));
});

test('long text is cut and scrubText works on its own', () => {
  const c = capture();
  c.log.info('big', { s: 'x'.repeat(5000) });
  assert.ok(c.lines[0].s.length <= 2001);
  assert.equal(scrubText('see /home/someone/x', '/home/someone'), 'see ~/x');
});

test('the file sink appends lines and rotates to one previous file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'log-'));
  const file = join(dir, 'logs', 'w.jsonl');
  const sink = fileSink(file, 100);
  for (let i = 0; i < 6; i++) sink(JSON.stringify({ i, pad: 'y'.repeat(40) }));
  assert.ok(existsSync(`${file}.1`), 'rotated');
  assert.ok(readFileSync(file, 'utf8').trim().split('\n').every((l) => JSON.parse(l)));
});

test('requests are logged by route pattern and status, never body, query or headers', async () => {
  const c = capture('debug');
  const app = buildApi(new Engine(openDb()), { root: tmpdir() } as never, undefined, undefined, createLogger((l) => c.lines.push(JSON.parse(l)), { level: 'debug' }));
  await app.inject({ method: 'POST', url: '/projects', payload: { name: 'Secret client', languages: ['en'] }, headers: { authorization: 'Bearer zzz' } });
  await app.inject({ method: 'GET', url: '/projects/NOPE?token=abc' });
  await app.inject({ method: 'GET', url: '/health' });
  const text = JSON.stringify(c.lines);
  assert.ok(c.lines.some((l) => l.event === 'http' && l.method === 'POST' && l.route === '/projects' && l.status < 300));
  assert.ok(c.lines.some((l) => l.event === 'http' && l.status === 404 || l.status === 400));
  for (const bad of ['Secret client', 'zzz', 'token=abc']) assert.ok(!text.includes(bad), `leaked ${bad}`);
  assert.ok(!c.lines.some((l) => l.route === '/health'), 'health checks are not logged');
});

test('job state changes are logged with ids and error codes, not parameters', async () => {
  const c = capture('debug');
  const engine = new Engine(openDb());
  const project = engine.createProject('Q', ['en']);
  const runner = new JobRunner(engine, { ok: async () => 1, boom: async () => { throw new EngineError('VALIDATION', 'nope jo@example.com'); } } as never);
  runner.logger = createLogger((l) => c.lines.push(JSON.parse(l)), { level: 'debug' });
  runner.enqueue('ok', { projectId: project, params: { secret: 'hunter2' } });
  runner.enqueue('boom', { projectId: project, params: {} });
  for (let i = 0; i < 200 && !c.lines.some((l) => l.state === 'failed'); i++) await delay(10);
  const states = c.lines.filter((l) => l.event === 'job.state').map((l) => `${l.kind}:${l.state}`);
  assert.ok(states.includes('ok:succeeded') && states.includes('boom:failed'), states.join());
  assert.equal(c.lines.find((l) => l.state === 'failed').code, 'VALIDATION');
  assert.ok(!JSON.stringify(c.lines).includes('hunter2'));
});

test('AI calls and research results are logged by ids and numbers only, never prompts or answers', async () => {
  const { metered } = await import('../src/ai-usage.ts');
  const { attachLogger } = await import('../src/logger.ts');
  const c = capture('debug');
  const engine = new Engine(openDb());
  attachLogger(engine, createLogger((l) => c.lines.push(JSON.parse(l)), { level: 'debug' }));
  const fake = { id: 'fake', async generateText(a: { prompt: string }) { if (a.prompt.includes('fail')) throw Object.assign(new Error('x'), { code: 'RATE_LIMITED' }); return 'the secret answer'; } } as never;
  const p = metered(engine, fake as { id: string; generateText: (a: { prompt: string }) => Promise<string> } as never, { stage: 'script' }) as { generateText: (a: { prompt: string }) => Promise<string> };
  await p.generateText({ prompt: 'my private prompt' });
  await p.generateText({ prompt: 'fail please' }).catch(() => {});
  const calls = c.lines.filter((l) => l.event === 'ai.call');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].ok, true);
  assert.equal(calls[1].ok, false);
  assert.equal(calls[1].code, 'RATE_LIMITED');
  assert.equal(calls[0].provider, 'fake');
  const text = JSON.stringify(c.lines);
  assert.ok(!text.includes('private prompt') && !text.includes('secret answer'));
});
