import './isolate-root.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApi } from '../src/api.ts';
import { openDb } from '../src/db.ts';
import { Engine } from '../src/engine.ts';
import { LLMProviderRegistry } from '../src/providers/llm/registry.ts';
import { claudeProvider } from '../src/providers/llm/claude.ts';
import { ollamaProvider } from '../src/providers/llm/ollama.ts';
import { openAICompatibleProvider } from '../src/providers/llm/openai-compatible.ts';

// ---- a stand-in for the `claude` command ----
function claudeStub() {
  const dir = mkdtempSync(join(tmpdir(), 'wander-llm-claude-stub-'));
  const bin = join(dir, 'claude');
  writeFileSync(
    bin,
    `#!/bin/sh
D="$STUB_LLM_DIR"
if [ "$1" = "auth" ]; then
  if [ "$(cat "$D/auth" 2>/dev/null)" = "in" ]; then echo '{"loggedIn":true}'; else echo '{"loggedIn":false}'; fi
  exit 0
fi
n=$(( $(cat "$D/count" 2>/dev/null || echo 0) + 1 )); echo $n > "$D/count"
echo "$@" > "$D/args_$n"
cat > "$D/prompt_$n"
cat "$D/answer_$n"
`,
  );
  chmodSync(bin, 0o755);
  writeFileSync(join(dir, 'auth'), 'in');
  return {
    dir,
    bin,
    answer: (n: number, text: string) => writeFileSync(join(dir, `answer_${n}`), JSON.stringify({ is_error: false, result: text })),
    rawAnswer: (n: number, raw: string) => writeFileSync(join(dir, `answer_${n}`), raw),
    signedIn: (v: boolean) => writeFileSync(join(dir, 'auth'), v ? 'in' : 'out'),
    calls: () => Number(existsSync(join(dir, 'count')) ? readFileSync(join(dir, 'count'), 'utf8') : 0),
    readPrompt: (n: number) => readFileSync(join(dir, `prompt_${n}`), 'utf8'),
    env: () => process.env.STUB_LLM_DIR,
  };
}

// ---- a fake fetch for Ollama / OpenAI-compatible ----
function fakeFetch(handlers: Record<string, (req: { body?: unknown; headers?: Record<string, string> | undefined }) => Response>): typeof fetch {
  return ((input: any, init?: any) => {
    const url = String(input);
    for (const [pattern, handler] of Object.entries(handlers)) {
      if (url.includes(pattern)) return handler(init ?? {});
    }
    return new Response(JSON.stringify({ error: { message: 'unhandled url: ' + url } }), { status: 404, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
}

// ---- registry ----

test('registry: lists, gets, and errors on unknown providers', () => {
  const r = new LLMProviderRegistry();
  r.register({ id: 'a', kind: 'claude', name: 'A', terms: { freeTier: 'f', requiresKey: false, commercialUse: 'c', privacy: 'p' }, async healthCheck() { return { ok: true, detail: 'ok' }; } });
  r.register({ id: 'b', kind: 'ollama', name: 'B', terms: { freeTier: 'f', requiresKey: false, commercialUse: 'c', privacy: 'p' }, async healthCheck() { return { ok: true, detail: 'ok' }; } });
  assert.deepEqual(r.list().map((p) => p.id), ['a', 'b']);
  assert.equal(r.get('a').name, 'A');
  assert.throws(() => r.get('nope'), /Unknown LLM provider/);
});

test('registry: setActive, active, activeIdOrNull, and text()', () => {
  const r = new LLMProviderRegistry();
  r.register({ id: 'a', kind: 'claude', name: 'A', terms: { freeTier: 'f', requiresKey: false, commercialUse: 'c', privacy: 'p' }, async generateText() { return 'x'; }, async healthCheck() { return { ok: true, detail: 'ok' } } });
  r.register({ id: 'b', kind: 'claude', name: 'B', terms: { freeTier: 'f', requiresKey: false, commercialUse: 'c', privacy: 'p' }, async generateText() { return 'y'; }, async healthCheck() { return { ok: true, detail: 'ok' } } });
  assert.equal(r.activeIdOrNull(), null);
  assert.equal(r.active(), null);
  r.setActive('a');
  assert.equal(r.activeIdOrNull(), 'a');
  assert.equal(r.active()!.id, 'a');
  assert.equal(r.text('a').id, 'a');
  assert.throws(() => r.setActive('nope'), /Unknown/);
  assert.throws(() => r.text('nope'), /Unknown/);
});

test('registry: text() rejects providers without generateText', () => {
  const r = new LLMProviderRegistry();
  r.register({ id: 'a', kind: 'claude', name: 'A', terms: { freeTier: 'f', requiresKey: false, commercialUse: 'c', privacy: 'p' }, async healthCheck() { return { ok: true, detail: 'ok' } } });
  assert.throws(() => r.text('a'), /does not support text generation/);
});

// ---- claude provider ----

test('claude: health check reports signed in / signed out / not installed', async () => {
  const s = claudeStub();
  process.env.STUB_LLM_DIR = s.dir;
  const p = claudeProvider(s.bin);
  let h = await p.healthCheck();
  assert.equal(h.ok, true);
  assert.match(h.detail, /signed in/);

  s.signedIn(false);
  h = await p.healthCheck();
  assert.equal(h.ok, false);
  assert.match(h.detail, /not signed in/);

  const missing = claudeProvider('/nonexistent/claude');
  h = await missing.healthCheck();
  assert.equal(h.ok, false);
  assert.match(h.detail, /not found/);
});

test('claude: generateText returns the answer and sends the prompt, no project data', async () => {
  const s = claudeStub();
  process.env.STUB_LLM_DIR = s.dir;
  s.answer(1, 'The script answer text');
  const p = claudeProvider(s.bin);
  const text = await p.generateText({ prompt: 'Write a script about X', model: 'claude-sonnet-4-0', temperature: 0.7 });
  assert.equal(text, 'The script answer text');
  assert.equal(s.calls(), 1);
  assert.match(s.readPrompt(1), /Write a script about X/);
  const args = readFileSync(join(s.dir, 'args_1'), 'utf8');
  assert.match(args, /--model claude-sonnet-4-0/);
  assert.match(args, /--temperature 0.7/);
  assert.ok(!args.includes('WebSearch') && !args.includes('WebFetch'), 'writing gets no tools');
});

test('claude: generateText fails clearly when not signed in, on error, empty answer', async () => {
  const s = claudeStub();
  process.env.STUB_LLM_DIR = s.dir;
  const p = claudeProvider(s.bin);

  s.signedIn(false);
  await assert.rejects(() => p.generateText({ prompt: 'hi' }), /not signed in/);
  s.signedIn(true);

  s.rawAnswer(1, JSON.stringify({ is_error: true, result: 'Rate limit reached' }));
  await assert.rejects(() => p.generateText({ prompt: 'hi' }), /reported an error: Rate limit reached/);

  s.answer(2, '   ');
  await assert.rejects(() => p.generateText({ prompt: 'hi' }), /empty answer/);
});

// ---- ollama provider ----

test('ollama: health check reachable and unreachable', async () => {
  const reachable = ollamaProvider(fakeFetch({
    '/api/tags': () => new Response(JSON.stringify({ models: [] })),
  }), 'http://localhost:11434');
  assert.equal((await reachable.healthCheck()).ok, true);

  const down = ollamaProvider(fakeFetch({
    '/api/tags': () => new Response(null, { status: 502 }),
  }), 'http://localhost:11434');
  const h = await down.healthCheck();
  assert.equal(h.ok, false);
  assert.match(h.detail, /HTTP 502/);
});

test('ollama: listModels and generateText', async () => {
  const calls: unknown[] = [];
  const fetch = fakeFetch({
    '/api/tags': () => new Response(JSON.stringify({ models: [{ name: 'qwen2.5:32b', model: 'qwen2.5:32b' }] })),
    '/api/generate': (req) => { calls.push(req.body); return new Response(JSON.stringify({ response: 'The generated answer' })); },
  });
  const p = ollamaProvider(fetch, 'http://localhost:11434');

  const models = await p.listModels!();
  assert.deepEqual(models.map(({id,name})=>({id,name})), [{ id: 'qwen2.5:32b', name: 'qwen2.5:32b' }]);
  assert.deepEqual(models[0].reasoning,[]);

  const text = await p.generateText({ prompt: 'Draw a scene', model: 'qwen2.5:32b', temperature: 0.5 });
  assert.equal(text, 'The generated answer');
  assert.equal(calls.length, 1);
  const body = JSON.parse(String(calls[0]));
  assert.equal(body.model, 'qwen2.5:32b');
  assert.equal(body.prompt, 'Draw a scene');
  assert.equal(body.stream, false);
  assert.equal(body.options.temperature, 0.5);
});

test('ollama: generateText requires a model', async () => {
  const p = ollamaProvider(fakeFetch({}));
  await assert.rejects(() => p.generateText({ prompt: 'hi' }), /requires a model/);
});

test('ollama: generateText surfaces HTTP errors and empty answers', async () => {
  const p = ollamaProvider(fakeFetch({
    '/api/generate': () => new Response(JSON.stringify({ error: 'model not found' }), { status: 404 }),
  }));
  await assert.rejects(() => p.generateText({ prompt: 'hi', model: 'x' }), /HTTP 404/);

  const empty = ollamaProvider(fakeFetch({
    '/api/generate': () => new Response(JSON.stringify({ response: '' })),
  }));
  await assert.rejects(() => empty.generateText({ prompt: 'hi', model: 'x' }), /empty answer/);
});

// ---- openai-compatible provider ----

test('openai-compatible: health check and generateText', async () => {
  const calls: unknown[] = [];
  const fetch = fakeFetch({
    '/models': (req) => { calls.push(req); return Response.json({ data: [] }); },
    '/chat/completions': (req) => { calls.push(req); return new Response(JSON.stringify({ choices: [{ message: { content: 'The answer' } }] })); },
  });
  const p = openAICompatibleProvider({ baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test', model: 'qwen-max', fetchFn: fetch });

  assert.equal((await p.healthCheck()).ok, true);
  const text = await p.generateText({ prompt: 'Hello' });
  assert.equal(text, 'The answer');
  assert.equal(calls.length, 2); // health check + generate
  const body = JSON.parse(String((calls[1] as { body?: unknown }).body));
  assert.equal(body.model, 'qwen-max');
  assert.equal(body.messages[0].content, 'Hello');
  assert.equal((calls[0] as { headers?: Record<string, string> }).headers?.authorization, 'Bearer sk-test');
});

test('openai-compatible: generateText overrides model and reports errors', async () => {
  const fetch = fakeFetch({
    '/chat/completions': () => new Response(JSON.stringify({ error: { message: 'bad key' } }), { status: 401, headers: { 'content-type': 'application/json' } }),
  });
  const p = openAICompatibleProvider({ baseUrl: 'https://api.example.com/v1', model: 'default', fetchFn: fetch });
  await assert.rejects(() => p.generateText({ prompt: 'hi', model: 'qwen' }), /bad key/);
});

// ---- API routes ----

function bootApi(opts: { providers?: Array<{ id: string; kind?: string; name: string; active?: boolean }> } = {}) {
  const registry = new LLMProviderRegistry();
  const make = (id: string) => ({
    id,
    kind: 'claude' as const,
    name: id,
    terms: { freeTier: 'f', requiresKey: false, commercialUse: 'c', privacy: 'p' },
    async generateText() { return 'answer'; },
    async healthCheck() { return { ok: true, detail: 'ok' } },
  });
  for (const p of (opts.providers ?? [{ id: 'claude', name: 'claude' }])) {
    registry.register(make(p.id));
    if (p.active) registry.setActive(p.id);
  }
  const engine = new Engine(openDb());
  const app = buildApi(engine, { root: mkdtempSync(join(tmpdir(), 'wander-llm-api-')) }, registry);
  const call = async (method: 'GET' | 'PUT' | 'POST', url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload: payload as any });
    return { status: r.statusCode, json: r.body ? JSON.parse(r.body) : null };
  };
  return { registry, call };
}

test('API: GET /llm/providers lists providers with active flag', async () => {
  const { call } = bootApi({ providers: [{ id: 'claude', name: 'claude', active: true }, { id: 'ollama', name: 'ollama' }] });
  const r = await call('GET', '/llm/providers');
  assert.equal(r.status, 200);
  const ids = (r.json as any[]).map((p) => p.id);
  assert.deepEqual(ids, ['claude', 'ollama']);
  const claude = (r.json as any[]).find((p) => p.id === 'claude');
  assert.equal(claude.active, true);
  assert.equal(claude.terms.freeTier, 'f');
});

test('API: GET /llm/active returns the active provider', async () => {
  const { call } = bootApi({ providers: [{ id: 'claude', name: 'claude', active: true }] });
  const r = await call('GET', '/llm/active');
  assert.equal(r.status, 200);
  assert.equal(r.json.active, 'claude');
});

test('API: PUT /llm/active switches provider and persists', async () => {
  const { registry, call } = bootApi({ providers: [{ id: 'claude', name: 'claude' }, { id: 'ollama', name: 'ollama' }] });
  const r = await call('PUT', '/llm/active', { providerId: 'ollama' });
  assert.equal(r.status, 200);
  assert.equal(r.json.active, 'ollama');
  assert.equal(registry.activeIdOrNull(), 'ollama');
});

test('API: PUT /llm/active with unknown provider is rejected', async () => {
  const { call } = bootApi({ providers: [{ id: 'claude', name: 'claude' }] });
  const r = await call('PUT', '/llm/active', { providerId: 'nope' });
  assert.equal(r.status, 404);
});

test('API: GET /llm/providers/:id/health returns provider health', async () => {
  const { call } = bootApi({ providers: [{ id: 'claude', name: 'claude' }] });
  const r = await call('POST', '/llm/providers/claude/health');
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
});

test('API: GET /llm/providers/:id/health 404s on unknown provider', async () => {
  const { call } = bootApi({ providers: [{ id: 'claude', name: 'claude' }] });
  const r = await call('GET', '/llm/providers/nope/health');
  assert.equal(r.status, 404);
});


test('cancelled compatible generation never sends a follow-up provider request', async () => {
  const controller = new AbortController();
  const requests: string[] = [];
  const provider = openAICompatibleProvider({
    baseUrl: 'https://example.test/v1', model: 'fixture',
    fetchFn: async (url, init) => {
      requests.push(String(url));
      controller.abort();
      init?.signal?.throwIfAborted();
      return Response.json({});
    },
  });
  await assert.rejects(provider.generateText({ prompt: 'Title', signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(requests, ['https://example.test/v1/chat/completions']);
});

test('text adapters send output token limits and return provider-reported usage', async () => {
  const { openRouterProvider } = await import('../src/providers/llm/openrouter.ts');
  const reports: unknown[] = [];
  const openAIResponse = { choices: [{ message: { content: 'answer' } }], usage: { prompt_tokens: 12, completion_tokens: 0, total_tokens: 12 } };
  const chatFetch = fakeFetch({ '/models/test/endpoints':()=>Response.json({data:{endpoints:[{provider_name:'fixture',pricing:{prompt:0,completion:0}}]}}), '/models':()=>Response.json({data:[{id:'test',pricing:{prompt:0,completion:0},architecture:{input_modalities:['text'],output_modalities:['text']}}]}), '/chat/completions': (req) => {
    assert.equal(JSON.parse(String(req.body)).max_tokens, 80);
    return Response.json(openAIResponse);
  } });
  const providers = [
    openAICompatibleProvider({ baseUrl: 'https://example.test/v1', apiKey: 'fixture', model: 'test', fetchFn: chatFetch }),
    openRouterProvider({ apiKey: 'fixture', model: 'test', fetchFn: chatFetch }),
    ollamaProvider(fakeFetch({ '/api/generate': (req) => {
      assert.equal(JSON.parse(String(req.body)).options.num_predict, 80);
      return Response.json({ response: 'answer', prompt_eval_count: 9, eval_count: 2 });
    } })),
  ];
  for (const provider of providers) {
    assert.equal(await provider.generateText({ prompt: 'Title', model: 'test', maxOutputTokens: 80, onUsage: usage => reports.push(usage) }), 'answer');
  }
  assert.deepEqual(reports, [
    { inputTokens: 12, outputTokens: 0, totalTokens: 12 },
    { inputTokens: 12, outputTokens: 0, totalTokens: 12 },
    { inputTokens: 9, outputTokens: 2, totalTokens:11 },
  ]);
});


// ---- OpenRouter free-only enforcement at dispatch (AI-DEF-06) ----
const catalogue = (extra: Record<string, unknown> = {}) => Response.json({ data: [
  { id: 'vendor/free-one:free', pricing: { prompt: '0', completion: '0' } },
  { id: 'vendor/paid-one', pricing: { prompt: '0.000001', completion: '0.000002' } },
  { id: 'vendor/half-free', pricing: { prompt: '0', completion: '0.000002' } },
  { id: 'vendor/no-price' },
  ...Object.entries(extra).map(([id, pricing]) => ({ id, pricing })),
] .map(m=>({...m,architecture:{input_modalities:['text'],output_modalities:['text']}})) });

test('openrouter refuses any model that is not verifiably free, before anything is sent', async () => {
  const { openRouterProvider } = await import('../src/providers/llm/openrouter.ts');
  const sent: string[] = [];
  const f = fakeFetch({ '/endpoints': () => Response.json({data:{endpoints:[{provider_name:'fixture',pricing:{prompt:0,completion:0}}]}}), '/models': () => catalogue(), '/chat/completions': (req) => { sent.push(String(req.body)); return Response.json({ choices: [{ message: { content: 'ok' } }] }); } });
  const p = openRouterProvider({ apiKey: 'k', fetchFn: f });
  assert.equal(await p.generateText({ prompt: 'hi', model: 'vendor/free-one:free' }), 'ok');
  assert.equal(JSON.parse(sent[0]).provider.allow_fallbacks, false, 'no routing to another endpoint');
  for (const [model, why] of [['vendor/paid-one', /not free/], ['vendor/half-free', /not free/], ['vendor/no-price', /not free/], ['vendor/unknown', /not in OpenRouter's current model list/]] as const) {
    await assert.rejects(p.generateText({ prompt: 'hi', model }), (e: Error) => why.test(e.message) && /Nothing was sent/.test(e.message), model);
  }
  assert.equal(sent.length, 1, 'only the free request was ever sent');
});

test('openrouter fails closed when pricing cannot be checked, and re-checks after the catalogue expires', async () => {
  const { openRouterProvider } = await import('../src/providers/llm/openrouter.ts');
  let down = true, chats = 0, lists = 0;
  const f = fakeFetch({ '/endpoints': () => Response.json({data:{endpoints:[{provider_name:'fixture',pricing:{prompt:0,completion:0}}]}}), '/models': () => { lists++; return down ? new Response('no', { status: 500 }) : catalogue(); }, '/chat/completions': () => { chats++; return Response.json({ choices: [{ message: { content: 'ok' } }] }); } });
  const p = openRouterProvider({ apiKey: 'k', fetchFn: f });
  await assert.rejects(p.generateText({ prompt: 'hi', model: 'vendor/free-one:free' }), /Could not verify/);
  assert.equal(chats, 0);
  down = false;
  await p.generateText({ prompt: 'hi', model: 'vendor/free-one:free' });
  await p.generateText({ prompt: 'hi', model: 'vendor/free-one:free' });
  assert.equal(lists, 3, 'with an expired catalogue every request re-checks the price (stale pricing is never trusted)');
  // a model that turns paid between requests is caught
  let paid = false;
  const g = openRouterProvider({ apiKey: 'k', fetchFn: fakeFetch({ '/endpoints': () => Response.json({data:{endpoints:[{provider_name:'fixture',pricing:{prompt:0,completion:0}}]}}), '/models': () => (paid ? catalogue() : catalogue({ 'vendor/flip': { prompt: 0, completion: 0 } })), '/chat/completions': () => Response.json({ choices: [{ message: { content: 'ok' } }] }) }) });
  await g.generateText({ prompt: 'hi', model: 'vendor/flip' });
  paid = true;
  await assert.rejects(g.generateText({ prompt: 'hi', model: 'vendor/flip' }), /not in OpenRouter's current model list|not free/);
});

test('openrouter rate limits: bounded waits and retries of the same free model, then an actionable stop', async () => {
  const { openRouterProvider } = await import('../src/providers/llm/openrouter.ts');
  const waits: number[] = [];
  let calls = 0, limitFor = 2;
  const f = fakeFetch({ '/endpoints': () => Response.json({data:{endpoints:[{provider_name:'fixture',pricing:{prompt:0,completion:0}}]}}), '/models': () => catalogue(), '/chat/completions': () => { calls++; return calls <= limitFor ? new Response('slow down', { status: 429, headers: { 'retry-after': '3' } }) : Response.json({ choices: [{ message: { content: 'ok' } }] }); } });
  const p = openRouterProvider({ apiKey: 'k', fetchFn: f, sleep: async (ms) => { waits.push(ms); } });
  assert.equal(await p.generateText({ prompt: 'hi', model: 'vendor/free-one:free' }), 'ok');
  assert.deepEqual(waits, [3000, 3000], 'waits as long as asked');
  calls = 0; limitFor = 99; waits.length = 0;
  await assert.rejects(p.generateText({ prompt: 'hi', model: 'vendor/free-one:free' }), (e: Error & { code?: string }) => e.code === 'RATE_LIMITED' && /will not switch to a paid one/.test(e.message));
  assert.equal(calls, 3, 'one try and two retries, never more');
  const long = openRouterProvider({ apiKey: 'k', fetchFn: fakeFetch({ '/endpoints': () => Response.json({data:{endpoints:[{provider_name:'fixture',pricing:{prompt:0,completion:0}}]}}), '/models': () => catalogue(), '/chat/completions': () => new Response('x', { status: 429, headers: { 'retry-after': '3600' } }) }), sleep: async (ms) => { waits.push(ms); } });
  waits.length = 0;
  await assert.rejects(long.generateText({ prompt: 'hi', model: 'vendor/free-one:free' }), /rate-limiting/);
  assert.ok(waits.every((w) => w <= 15_000), 'an hour-long request is capped at 15 s');
});
