import { readTokenUsage } from './token-usage.ts';
import type { TextLLMProvider, LLMProviderTerms, LLMHealthStatus } from './types.ts';
import { LLMProviderError } from './types.ts';

const BASE_URL = 'https://openrouter.ai/api/v1';

interface OpenRouterOptions {
  apiKey?: string;
  model?: string;
  fetchFn?: typeof fetch;
  /** test hooks: how long a catalogue answer stays valid, and how a rate-limit wait is slept */
  catalogueMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Rate-limit waits are bounded: at most this many retries, each at most this long. After that the request stops with an actionable error. */
const RETRIES = 2, MAX_WAIT_MS = 15_000;

function sseStreamText(res: Response, onChunk?: (chunk: string) => void): Promise<string> {
  if (!res.body || !onChunk) {
    return res.text();
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let out = '';
  let buf = '';
  return new Promise((resolve, reject) => {
    function pump() {
      reader.read().then(({ done, value }) => {
        if (done) { resolve(out); return; }
        buf += decoder.decode(value, { stream: true });
        let lines: string[];
        [lines, buf] = splitSSE(buf);
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const payload = line.slice(6);
          if (payload === '[DONE]') continue;
          try {
            const j = JSON.parse(payload) as { choices?: Array<{ delta?: { content?: string } }> };
            const c = j.choices?.[0]?.delta?.content ?? '';
            if (c) { out += c; onChunk?.(c); }
          } catch { /* ignore malformed SSE line */ }
        }
        pump();
      }).catch(reject);
    }
    pump();
  });
}

function splitSSE(buf: string): [string[], string] {
  const parts = buf.split('\n');
  const last = parts.pop() ?? '';
  const lines = parts.filter((l) => l.trim() !== '');
  return [lines, last];
}

export function openRouterProvider(opts: OpenRouterOptions): TextLLMProvider {
  const base = BASE_URL.replace(/\/+$/, '');
  const chatUrl = `${base}/chat/completions`;
  const hasKey = !!opts.apiKey;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  // Free-only enforcement at dispatch (AI-DEF-06): the model must be listed by OpenRouter right now with a zero price for both
  // prompt and completion. An unlisted, paid, unknown-priced or unverifiable model is refused: never sent, never retried elsewhere.
  let catalogue: { at: number; free: Map<string, boolean> } | null = null;
  async function assertFree(model: string, signal?: AbortSignal): Promise<void> {
    if (!catalogue || Date.now() - catalogue.at >= (opts.catalogueMs ?? 10 * 60_000)) {
      let res: Response;
      try { res = await (opts.fetchFn ?? (fetch as typeof fetch))(`${base}/models`, { method: 'GET', signal, headers: { ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}) } }); }
      catch (e) { throw new LLMProviderError('PROVIDER_ERROR', `Could not verify that "${model}" is free (${(e as Error).message}). Nothing was sent. Try again when OpenRouter is reachable.`); }
      if (!res.ok) throw new LLMProviderError('PROVIDER_ERROR', `Could not verify that "${model}" is free (OpenRouter answered HTTP ${res.status}). Nothing was sent.`);
      const j = await res.json() as { data?: { id?: string; pricing?: { prompt?: number | string; completion?: number | string; request?: number | string; image?: number | string } }[] };
      const free = new Map<string, boolean>();
      for (const m of j.data ?? []) if (m.id) free.set(m.id, [m.pricing?.prompt, m.pricing?.completion, m.pricing?.request ?? 0, m.pricing?.image ?? 0].every((v) => v !== undefined && Number(v) === 0));
      catalogue = { at: Date.now(), free };
    }
    const verdict = catalogue.free.get(model);
    if (verdict === undefined) throw new LLMProviderError('VALIDATION', `"${model}" is not in OpenRouter's current model list, so it cannot be confirmed free. Nothing was sent. Choose a model from the free list in Settings.`);
    if (!verdict) throw new LLMProviderError('VALIDATION', `"${model}" is not free on OpenRouter right now. This app never uses paid models and does not fall back to one. Nothing was sent. Choose a free model in Settings.`);
  }
  const terms: LLMProviderTerms = {
    freeTier: 'Free models via OpenRouter; no direct charge from this app',
    requiresKey: hasKey,
    commercialUse: 'Per OpenRouter and each model’s license terms',
    privacy: 'Prompt text is sent to OpenRouter; review OpenRouter’s privacy policy',
    termsUrl: 'https://openrouter.ai/terms',
  };

  async function health(): Promise<LLMHealthStatus> {
    const start = Date.now();
    try {
      const f: typeof fetch = opts.fetchFn ?? (fetch as typeof fetch);
      const res = await f(`${base}/models`, {
        method: 'GET',
        headers: { ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}) },
      });
      if (!res.ok) {
        return { ok: false, detail: `OpenRouter returned HTTP ${res.status}`, latencyMs: Date.now() - start, lastError: `HTTP ${res.status}`, checkedAt: new Date().toISOString() };
      }
      return { ok: true, detail: 'OpenRouter reachable', latencyMs: Date.now() - start, checkedAt: new Date().toISOString() };
    } catch (e) {
      return { ok: false, detail: `OpenRouter not reachable: ${(e as Error).message}`, latencyMs: Date.now() - start, lastError: (e as Error).message, checkedAt: new Date().toISOString() };
    }
  }

  return {
    id: 'openrouter',
    kind: 'openrouter',
    name: 'OpenRouter (free models)',
    terms,
    async healthCheck() {
      return health();
    },
    async listModels() {
      // Only return live free models from OpenRouter API. No static fallback.
      // Strictly free: pricing.prompt === 0 AND pricing.completion === 0
      if (!opts.apiKey) return [];
      try {
        const f: typeof fetch = opts.fetchFn ?? (fetch as typeof fetch);
        const res = await f(`${base}/models`, {
          method: 'GET',
          headers: { authorization: `Bearer ${opts.apiKey}` },
        });
        if (!res.ok) return [];
        const j = await res.json() as { data?: Array<{ id?: string; name?: string; pricing?: { prompt?: number | string; completion?: number | string }; architecture?: { output_modalities?: string[]; input_modalities?: string[] } }> };
        return (j.data ?? [])
          .filter((m) => {
            const promptPrice = Number(m.pricing?.prompt ?? 1);
            const completionPrice = Number(m.pricing?.completion ?? 1);
            return promptPrice === 0 && completionPrice === 0;
          })
          // text/chat only: must accept text input and produce text output (excludes image/audio/music models)
          .filter((m) => {
            const out = m.architecture?.output_modalities;
            const inp = m.architecture?.input_modalities;
            if (out && !out.includes('text')) return false;
            if (inp && !inp.includes('text')) return false;
            return true;
          })
          .map((m) => ({ id: m.id ?? '', name: m.name ?? m.id ?? '' }))
          .filter((m) => m.id);
      } catch {
        return [];
      }
    },
    async listImageModels() {
      // Only return live free IMAGE models from OpenRouter API. No static fallback.
      // Strictly free: pricing.prompt === 0 AND pricing.completion === 0
      if (!opts.apiKey) return [];
      try {
        const f: typeof fetch = opts.fetchFn ?? (fetch as typeof fetch);
        const res = await f(`${base}/models`, {
          method: 'GET',
          headers: { authorization: `Bearer ${opts.apiKey}` },
        });
        if (!res.ok) return [];
        const j = await res.json() as { data?: Array<{ id?: string; name?: string; pricing?: { prompt?: number | string; completion?: number | string }; architecture?: { output_modalities?: string[]; input_modalities?: string[] } }> };
        return (j.data ?? [])
          .filter((m) => {
            const promptPrice = Number(m.pricing?.prompt ?? 1);
            const completionPrice = Number(m.pricing?.completion ?? 1);
            return promptPrice === 0 && completionPrice === 0;
          })
          // image models: must produce image output
          .filter((m) => {
            const out = m.architecture?.output_modalities;
            return out && out.includes('image');
          })
          .map((m) => ({ id: m.id ?? '', name: m.name ?? m.id ?? '' }))
          .filter((m) => m.id);
      } catch {
        return [];
      }
    },
    supportsTextTokenLimit: true,
    async generateText({ prompt, model, temperature, signal, onChunk, maxOutputTokens, onUsage }) {
      signal?.throwIfAborted();
      const usedModel = model ?? opts.model;
      if (!usedModel) throw new LLMProviderError('VALIDATION', 'No model configured for OpenRouter');
      await assertFree(usedModel, signal);
      const start = Date.now();
      try {
        const f: typeof fetch = opts.fetchFn ?? (fetch as typeof fetch);
        const send = () => f(chatUrl, {
          method: 'POST',
          signal,
          headers: { 'content-type': 'application/json', ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}) },
          body: JSON.stringify({
            model: usedModel,
            // only this model: no routing to another one, and no provider fallbacks that could land on a paid endpoint
            provider: { allow_fallbacks: false },
            messages: [{ role: 'user', content: prompt }],
            stream: !!onChunk,
            ...(maxOutputTokens !== undefined ? { max_tokens: maxOutputTokens } : {}),
            ...(temperature !== undefined ? { temperature } : {}),
          }),
        });
        let res = await send();
        // rate limits: a bounded wait and retry of the SAME free model, then stop
        for (let attempt = 0; attempt < RETRIES && (res.status === 429 || res.status === 503); attempt++) {
          const asked = Number(res.headers.get('retry-after'));
          const wait = Math.min(MAX_WAIT_MS, Number.isFinite(asked) && asked > 0 ? asked * 1000 : 2000 * (attempt + 1));
          await sleep(wait);
          signal?.throwIfAborted();
          res = await send();
        }
        if (res.status === 429 || res.status === 503) throw new LLMProviderError('RATE_LIMITED', `OpenRouter is rate-limiting "${usedModel}" (HTTP ${res.status}) after ${RETRIES} bounded retries. Wait a few minutes or choose another free model; the app will not switch to a paid one.`);
        if (!res.ok) {
          let detail = `OpenRouter returned HTTP ${res.status}`;
          try { const j = await res.json() as { error?: { message?: string } }; if (j.error?.message) detail = j.error.message; } catch { /* ignore */ }
          throw new LLMProviderError('PROVIDER_ERROR', detail);
        }
        const text = await sseStreamText(res, res.headers.get('content-type')?.includes('text/event-stream') ? onChunk : undefined);
        if (onChunk && res.headers.get('content-type')?.includes('text/event-stream')) return text;
        const j = JSON.parse(text) as { usage?: unknown; choices?: Array<{ message?: { content?: string } }>; error?: { message?: string } };
        if (j.error?.message) throw new LLMProviderError('PROVIDER_ERROR', `OpenRouter: ${j.error.message}`);
        const usage = readTokenUsage(j.usage);
        if (usage) onUsage?.(usage);
        const content = j.choices?.[0]?.message?.content ?? text;
        if (!content.trim()) throw new LLMProviderError('PROVIDER_ERROR', 'OpenRouter returned an empty answer');
        return content;
      } catch (e) {
        if (e instanceof LLMProviderError) throw e;
        signal?.throwIfAborted();
        throw new LLMProviderError('PROVIDER_ERROR', (e as Error).message);
      }
    },
  };
}
