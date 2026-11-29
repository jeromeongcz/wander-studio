import { readTokenUsage } from './token-usage.ts';
import type { TextLLMProvider, LLMProviderTerms, LLMHealthStatus } from './types.ts';
import { LLMProviderError } from './types.ts';

const BASE_URL = 'https://openrouter.ai/api/v1';

interface OpenRouterOptions {
  apiKey?: string;
  model?: string;
  fetchFn?: typeof fetch;
}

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
      const start = Date.now();
      try {
        const f: typeof fetch = opts.fetchFn ?? (fetch as typeof fetch);
        const res = await f(chatUrl, {
          method: 'POST',
          signal,
          headers: { 'content-type': 'application/json', ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}) },
          body: JSON.stringify({
            model: usedModel,
            messages: [{ role: 'user', content: prompt }],
            stream: !!onChunk,
            ...(maxOutputTokens !== undefined ? { max_tokens: maxOutputTokens } : {}),
            ...(temperature !== undefined ? { temperature } : {}),
          }),
        });
        if (!res.ok) {
          let detail = `OpenRouter returned HTTP ${res.status}`;
          try { const j = await res.json() as { error?: { message?: string } }; if (j.error?.message) detail = j.error.message; } catch { /* ignore */ }
          const retryAfter=res.headers.get('retry-after'),seconds=retryAfter===null?NaN:Number(retryAfter);
          const retryAfterMs=Number.isFinite(seconds)?seconds*1000:retryAfter?Date.parse(retryAfter)-Date.now():undefined;
          throw new LLMProviderError(res.status===429?'RATE_LIMITED':'PROVIDER_ERROR',detail,{retryAfterMs});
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
