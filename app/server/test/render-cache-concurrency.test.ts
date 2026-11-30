import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { RenderCache } from '../src/render/render-cache.ts';

const make = () => { const dir = mkdtempSync(join(tmpdir(), 'wander-cache-')); return { dir, done: () => rmSync(dir, { recursive: true, force: true }) }; };
const cancelled = () => Object.assign(new Error('Cancelled'), { code: 'CANCELLED' });

test('concurrent requests for one cache key build once and all get the same verified file', async () => {
  const t = make();
  try {
    const cache = new RenderCache();
    const out = join(t.dir, 'clip.mp4');
    let builds = 0;
    const slow = async (tmp: string) => { builds++; await delay(60); writeFileSync(tmp, 'rendered-bytes'); };
    const results = await Promise.all([1, 2, 3, 4].map(() => cache.ensure(out, slow)));
    assert.equal(builds, 1, 'one build, not four');
    assert.equal(new Set(results.map((r) => r.hash)).size, 1);
    assert.equal(results.filter((r) => !r.cached).length, 1, 'one request built it, the others reused it');
    assert.equal(readFileSync(out, 'utf8'), 'rendered-bytes');
    assert.deepEqual(readdirSync(t.dir).filter((f) => f.includes('.tmp')), [], 'no temporary files are left');
    // a later request is a plain cache hit
    assert.equal((await cache.ensure(out, async () => { builds++; })).cached, true);
    assert.equal(builds, 1);
  } finally { t.done(); }
});

test('different keys build in parallel, not one after the other', async () => {
  const t = make();
  try {
    const cache = new RenderCache();
    const started: number[] = [];
    const build = (n: number) => async (tmp: string) => { started.push(n); await delay(80); writeFileSync(tmp, `clip-${n}`); };
    const t0 = Date.now();
    await Promise.all([cache.ensure(join(t.dir, 'a.mp4'), build(1)), cache.ensure(join(t.dir, 'b.mp4'), build(2))]);
    assert.ok(Date.now() - t0 < 150, `both ran at once (${Date.now() - t0} ms)`);
    assert.deepEqual(started.sort(), [1, 2]);
  } finally { t.done(); }
});

test('if the request that was building is cancelled, a waiting one takes over; a waiting one that is cancelled itself just leaves', async () => {
  const t = make();
  try {
    const cache = new RenderCache();
    const out = join(t.dir, 'clip.mp4');
    const leader = new AbortController();
    let builds = 0;
    const build = async (tmp: string) => { builds++; await delay(80); writeFileSync(tmp, 'bytes'); };
    const a = cache.ensure(out, async (tmp) => { builds++; await delay(40); leader.signal.throwIfAborted(); writeFileSync(tmp, 'never'); }, leader.signal);
    const waiterAbort = new AbortController();
    const b = cache.ensure(out, build);
    const c = cache.ensure(out, build, waiterAbort.signal);
    leader.abort(cancelled());
    waiterAbort.abort(cancelled());
    await assert.rejects(a);
    await assert.rejects(c);
    const got = await b;
    assert.equal(readFileSync(out, 'utf8'), 'bytes');
    assert.equal(got.cached, false, 'the waiting request rebuilt it after the leader was cancelled');
    assert.deepEqual(readdirSync(t.dir).filter((f) => f.includes('.tmp')), []);
  } finally { t.done(); }
});

test('an interrupted build publishes nothing and a real failure is reported to every waiter, then the next request starts clean', async () => {
  const t = make();
  try {
    const cache = new RenderCache();
    const out = join(t.dir, 'clip.mp4');
    const failing = async (tmp: string) => { writeFileSync(tmp, 'half'); await delay(30); throw new Error('encoder crashed'); };
    const [x, y] = await Promise.allSettled([cache.ensure(out, failing), cache.ensure(out, failing)]);
    assert.equal(x.status, 'rejected'); assert.equal(y.status, 'rejected');
    assert.deepEqual(readdirSync(t.dir), [], 'no partial output, no manifest');
    const ok = await cache.ensure(out, async (tmp) => { writeFileSync(tmp, 'good'); });
    assert.equal(ok.cached, false);
    assert.equal(readFileSync(out, 'utf8'), 'good');
  } finally { t.done(); }
});

test('the cache size limit is validated, saved, reported, and cleared', async () => {
  const { buildApi } = await import('../src/api.ts');
  const { Engine } = await import('../src/engine.ts');
  const { openDb } = await import('../src/db.ts');
  const t = make();
  try {
    const app = buildApi(new Engine(openDb()), { root: t.dir });
    const put = (max_mb: unknown) => app.inject({ method: 'PUT', url: '/cache/limit', payload: { max_mb } });
    assert.equal((await put(10)).statusCode, 422);
    assert.equal((await put('big')).statusCode, 422);
    const ok = (await put(500)).json();
    assert.equal(ok.limit_bytes, 500 * 1024 * 1024);
    assert.equal((await app.inject({ url: '/cache' })).json().limit_bytes, 500 * 1024 * 1024);
    assert.equal((await put(null)).json().limit_bytes, null);
    assert.equal((await app.inject({ url: '/cache' })).json().limit_bytes, null);
  } finally { t.done(); }
});
