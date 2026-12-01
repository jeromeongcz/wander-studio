import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { mkdtemp, readFile, rm, stat, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isPrivateHost, publicURL, resolvePublicAddress, fetchPublic } from '../src/public-network.ts';
import { redact } from '../src/redact.ts';
import { LLMProviderRegistry } from '../src/providers/llm/registry.ts';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';

const root = await mkdtemp(join(tmpdir(), 'wander-security-'));
process.env.WANDER_ROOT = root;
const { readLLMSettings, writeLLMSettings } = await import('../src/llm-settings.ts');
const { buildApi } = await import('../src/api.ts');
test.after(async () => { await rm(root, { recursive: true, force: true }); });

test('untrusted URLs reject private IPv4, IPv6, mapped and encoded addresses and credentials', () => {
  for (const host of ['localhost.', 'sub.localhost', '10.0.0.1', '100.64.1.2', '169.254.169.254', '172.31.2.3', '192.168.0.1', '224.0.0.1', '[::]', '[::1]', '[fd00::1]', '[fe80::1]', '[::ffff:c0a8:101]']) assert.equal(isPrivateHost(host), true, host);
  for (const url of ['https://2130706433/', 'https://0x7f000001/', 'https://127.1/', 'https://[::ffff:127.0.0.1]/', 'https://user:password@example.com/', 'file:///etc/passwd']) assert.throws(() => publicURL(url), Error, url);
  assert.equal(publicURL('https://example.com/').hostname, 'example.com');
  assert.equal(isPrivateHost('2606:4700:4700::1111'), false);
});

test('DNS checks every answer and rejects mixed public/private responses before connection', async () => {
  await assert.rejects(resolvePublicAddress('example.com', async () => [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }]), /private address/);
  await assert.rejects(resolvePublicAddress('example.com', async () => [{ address: '::ffff:7f00:1', family: 6 }]), /private address/);
  assert.deepEqual(await resolvePublicAddress('example.com', async () => [{ address: '93.184.216.34', family: 4 }]), { address: '93.184.216.34', family: 4 });
  let calls = 0;
  const transport = (async () => { calls++; return new Response('ok'); }) as typeof fetch;
  await assert.rejects(fetchPublic('https://[::1]/', { signal: AbortSignal.timeout(100) }, transport));
  const ac = new AbortController(); ac.abort();
  await assert.rejects(fetchPublic('https://example.com/', { signal: ac.signal }, transport));
  assert.equal(calls, 0);
});

test('structured credentials, bearer tokens, URL credentials and known secret values are redacted', () => {
  const data = redact({ apiKey: 'secret', nested: [{ Authorization: 'Bearer abc', message: 'provider said secret-value https://a:b@host/?token=xyz' }] }, ['secret-value']);
  assert.equal(data.apiKey, '[REDACTED]');
  assert.equal(JSON.stringify(data).includes('secret-value'), false);
  assert.equal(JSON.stringify(data).includes('a:b@'), false);
  assert.equal(JSON.stringify(data).includes('xyz'), false);
});

test('provider failure never invokes fallback and saved unknown selection clears stale provider', async () => {
  const r = new LLMProviderRegistry(); let fallbackCalls = 0;
  const base = { kind: 'claude' as const, name: 'fixture', terms: { freeTier: '', requiresKey: false, commercialUse: '', privacy: '' }, async healthCheck() { return { ok: true, detail: '' }; } };
  r.register({ ...base, id: 'a', async generateText() { throw new Error('provider failed'); } });
  r.register({ ...base, id: 'b', async generateText() { fallbackCalls++; return 'unexpected'; } });
  r.setActive('a'); r.setFallback('b');
  await assert.rejects(r.generateText({ prompt: 'test' }), /provider failed/);
  assert.equal(fallbackCalls, 0);
  r.applySettings({ activeProvider: 'removed', fallbackProvider: 'removed' });
  assert.equal(r.active(), null); assert.equal(r.fallback(), null);
});

test('concurrent settings patches survive restart with restrictive permissions and no temporary files', async () => {
  await Promise.all([
    writeLLMSettings({ activeProvider: 'openrouter', openrouter: { apiKey: 'saved-secret', model: 'model-a' } }),
    writeLLMSettings({ videoModels: { storyboard: 'story-model' } }),
    writeLLMSettings({ selectedModel: 'selected' }),
  ]);
  const saved = await readLLMSettings();
  assert.equal(saved.openrouter?.apiKey, 'saved-secret');
  assert.equal(saved.videoModels?.storyboard, 'story-model');
  assert.equal(saved.activeProvider, 'openrouter');
  assert.equal(saved.selectedModel, 'selected');
  if (process.platform !== 'win32') assert.equal((await stat(join(root, 'data', 'llm-settings.json'))).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(join(root, 'data')), ['llm-settings.json']);
});

test('settings API omits secrets, preserves stored keys on model edits and validates before mutation', async () => {
  const db = openDb(); const registry = new LLMProviderRegistry();
  const config = { root, openrouter: { apiKey: 'saved-secret', model: 'original' }, videoModels: { storyboard: 'original-board' } };
  const app = buildApi(new Engine(db), config, registry);
  try {
    let response = await app.inject({ method: 'GET', url: '/llm/config' });
    assert.equal(response.json().openrouter.hasApiKey, true);
    assert.equal(response.body.includes('saved-secret'), false);
    response = await app.inject({ method: 'PUT', url: '/llm/config', payload: { openrouter: { model: 'new-model', apiKey: '' }, videoModels: { storyboard: 'new-board' } } });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.body.includes('saved-secret'), false);
    assert.equal(config.openrouter.apiKey, 'saved-secret');
    assert.equal((await readLLMSettings()).openrouter?.model, 'new-model');
    response = await app.inject({ method: 'PUT', url: '/llm/config', payload: { openrouter: { model: 'must-not-save' }, videoModels: { script: 7 } } });
    assert.equal(response.statusCode, 422);
    assert.equal(config.openrouter.model, 'new-model');
    assert.equal((await readLLMSettings()).openrouter?.model, 'new-model');
  } finally { await app.close(); db.close(); }
});

test('corrupt settings fail closed without overwriting credentials; queue recovers after file repair', async () => {
  const file = join(root, 'data', 'llm-settings.json');
  const valid = await readFile(file, 'utf8');
  await writeFile(file, '{broken');
  await assert.rejects(writeLLMSettings({ selectedModel: 'wrong' }), /restore or repair/);
  assert.equal(await readFile(file, 'utf8'), '{broken');
  await writeFile(file, valid);
  await writeLLMSettings({ selectedModel: 'repaired' });
  assert.equal((await readLLMSettings()).selectedModel, 'repaired');
});

test('job diagnostics redact known credentials before persisting logs and failure details', async () => {
  const { JobRunner } = await import('../src/jobs.ts');
  const db = openDb(); const engine = new Engine(db);
  const projectId = engine.createProject('Credential diagnostics', ['en']);
  const runner = new JobRunner(engine, { work: async (ctx) => { ctx.log('token=known-secret'); throw new Error('provider rejected known-secret'); } }, (value) => redact(value, ['known-secret']));
  try {
    const job = runner.enqueue('work', { projectId }); await runner.idle();
    assert.equal(runner.get(job.id).state, 'failed');
    const row = db.prepare('SELECT log_json, error FROM jobs WHERE id = ?').get(job.id);
    assert.equal(JSON.stringify(row).includes('known-secret'), false);
    assert.equal(JSON.stringify(row).includes('[REDACTED]'), true);
  } finally { db.close(); }
});

test('concurrent video model patches preserve both edits and the existing model', async () => {
  const db = openDb();
  const app = buildApi(new Engine(db), { root, videoModels: { storyboard: 'original-board' } }, new LLMProviderRegistry());
  try {
    const results = await Promise.all([
      app.inject({ method: 'PUT', url: '/llm/config', payload: { videoModels: { research: 'research-model' } } }),
      app.inject({ method: 'PUT', url: '/llm/config', payload: { videoModels: { script: 'script-model' } } }),
    ]);
    for (const result of results) assert.equal(result.statusCode, 200, result.body);
    const expected = { storyboard: 'original-board', research: 'research-model', script: 'script-model' };
    assert.deepEqual((await app.inject({ url: '/llm/config' })).json().videoModels, expected);
    assert.deepEqual((await readLLMSettings()).videoModels, expected);
  } finally { await app.close(); db.close(); }
});

test('saved compatible provider keys stay bound to their original origin', async () => {
  const db = openDb();
  const app = buildApi(new Engine(db), { root }, new LLMProviderRegistry());
  const update = (baseUrl: string, apiKey?: string) => app.inject({
    method: 'PUT', url: '/llm/config', payload: { openaiCompatible: { baseUrl, apiKey, model: 'fixture' } },
  });
  try {
    assert.equal((await update('https://first.example.test/v1', 'first-fixture-key')).json().openaiCompatible.hasApiKey, true);
    assert.equal((await update('https://first.example.test/v2')).json().openaiCompatible.hasApiKey, true);
    assert.equal((await update('https://second.example.test/v1')).json().openaiCompatible.hasApiKey, false);
    assert.equal((await readLLMSettings()).openaiCompatible?.apiKey, undefined);
    assert.equal((await update('https://second.example.test/v1', 'replacement-fixture-key')).json().openaiCompatible.hasApiKey, true);
  } finally { await app.close(); db.close(); }
});

test('stage model overrides are scoped to the selected provider and can be cleared', async () => {
  const db = openDb();
  const registry = new LLMProviderRegistry();
  for (const id of ['first', 'second']) registry.register({
    id, kind: 'claude', name: id, terms: { freeTier: '', requiresKey: false, commercialUse: '', privacy: '' },
    async healthCheck() { return { ok: true, detail: '' }; },
    async generateText() { return ''; },
  });
  registry.setActive('first');
  const app = buildApi(new Engine(db), { root, selectedLLMModel: 'global-model' }, registry);
  try {
    assert.equal((await app.inject({ method: 'PUT', url: '/llm/config', payload: { videoModels: { research: 'first-research-model' } } })).statusCode, 200);
    const changed = await app.inject({ method: 'PUT', url: '/llm/active', payload: { providerId: 'second' } });
    assert.equal(changed.statusCode, 200);
    const current = (await app.inject({ url: '/llm/config' })).json();
    assert.equal(current.selectedModel, null);
    assert.equal(current.videoModels, undefined);
    await app.inject({ method: 'PUT', url: '/llm/active', payload: { providerId: 'first', selectedModel: 'global-model' } });
    assert.equal((await app.inject({ url: '/llm/config' })).json().videoModels.research, 'first-research-model');
    await app.inject({ method: 'PUT', url: '/llm/config', payload: { videoModels: { research: '' } } });
    assert.equal((await readLLMSettings()).videoModels?.research, '');
  } finally { await app.close(); db.close(); }
});

test('running progress is already safe in SQLite before the terminal status replaces it', async () => {
  const { JobRunner } = await import('../src/jobs.ts');
  const db = openDb();
  const engine = new Engine(db);
  let stored: unknown;
  const runner = new JobRunner(engine, { sample: async (ctx) => {
    ctx.progress(0.25, 'Sampling fixture-key');
    stored = db.prepare('SELECT message FROM jobs WHERE id = ?').get(ctx.job.id)?.message;
  } }, (value) => redact(value, ['fixture-key']));
  try {
    runner.enqueue('sample', { projectId: engine.createProject('Sample', ['en']) });
    await runner.idle();
    assert.equal(stored, 'Sampling [REDACTED]');
  } finally { db.close(); }
});

test('invalid persisted field types and endpoints preserve the original file until repaired', async () => {
  const file = join(root, 'data', 'llm-settings.json');
  const saved = await readFile(file, 'utf8');
  try {
    for (const value of [{ activeProvider: {} }, { defaultToFreeFirst: 'false' },
      { openrouter: { model: 4 } }, { openaiCompatible: { baseUrl: 'fixture', model: '' } },
      { videoModels: { research: [] } }, { ollamaHost: false }, { unexpected: true }]) {
      const before = JSON.stringify(value);
      await writeFile(file, before);
      await assert.rejects(readLLMSettings(), /restore or repair/);
      await assert.rejects(writeLLMSettings({ selectedModel: 'fixture' }), /restore or repair/);
      assert.equal(await readFile(file, 'utf8'), before);
    }
  } finally { await writeFile(file, saved); }
  assert.deepEqual(await readLLMSettings(), JSON.parse(saved));
});

test('project content round-trips verbatim while provider diagnostics omit credentials', async () => {
  const db = openDb();
  const registry = new LLMProviderRegistry();
  const fixture = 'paper-lantern';
  registry.register({ id: 'fixture', kind: 'claude', name: 'Fixture',
    terms: { freeTier: '', requiresKey: false, commercialUse: '', privacy: '' },
    async healthCheck() { return { ok: false, detail: fixture }; },
    async generateText() { return ''; } });
  const app = buildApi(new Engine(db), { root, openrouter: { apiKey: fixture, model: '' } }, registry);
  try {
    const name = 'Bearer of the paper-lantern';
    const created = await app.inject({ method: 'POST', url: '/api/projects', payload: { name } });
    assert.equal(created.statusCode, 201);
    const project = await app.inject({ url: '/api/projects/' + created.json().id });
    assert.equal(project.json().name, name);
    const health = await app.inject({ method: 'POST', url: '/api/llm/providers/fixture/health' });
    assert.equal(health.statusCode, 200);
    assert.equal(health.json().detail, '[REDACTED]');
  } finally { await app.close(); db.close(); }
});

test('special-purpose prefixes are classified locally and ambiguous DNS answers fail closed', async () => {
  for (const address of ['192.0.2.23', '198.51.100.8', '203.0.113.9', '2001:0db8::7', '3fff:ffe::4']) {
    assert.equal(isPrivateHost(address), true, address);
  }
  await assert.rejects(resolvePublicAddress('fixture.invalid', async () => [{ address: 'not-an-address', family: 4 }]));
  await assert.rejects(resolvePublicAddress('fixture.invalid', async () => [{ address: '93.184.216.34', family: 6 }]));
});

test('citation redirects reapply address policy with a synthetic transport', async () => {
  const { checkLinks } = await import('../src/research/links.ts');
  const source = 'https://fixture.invalid/citation';
  const calls: string[] = [];
  const results = await checkLinks([source], async (url) => {
    calls.push(String(url));
    return Response.redirect('https://192.0.2.21/fixture');
  });
  assert.deepEqual(calls, [source]);
  assert.equal(results.get(source)?.status, 'dead');
});

test('a test run without a temporary root is refused before it can write the real AI settings', () => {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_TEST_CONTEXT: 'child-v8' };
  delete env.WANDER_ROOT;
  const module = new URL('../src/llm-settings.ts', import.meta.url).href;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(module)}); await m.writeLLMSettings({});`], { env, encoding: 'utf8' });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Refusing to write the real AI settings file/);
});
