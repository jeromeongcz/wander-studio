import { freeTextModel,verifyFreeRoute,freeRequest } from './free-only.ts';
import { readTokenUsage } from './token-usage.ts';
import type { TextLLMProvider, LLMProviderTerms, LLMHealthStatus } from './types.ts';
import { LLMProviderError } from './types.ts';

const BASE_URL = 'https://openrouter.ai/api/v1';

interface OpenRouterOptions {
  apiKey?: string;
  model?: string;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

function sseStreamText(res: Response, onChunk?: (chunk: string) => void,onUsage?: (usage:import('./types.ts').LLMTokenUsage)=>void,onExecution?:(info:{model:string})=>void): Promise<string> {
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
            const u=readTokenUsage((j as any).usage);if(u)onUsage?.(u);if(typeof (j as any).model==='string')onExecution?.({model:(j as any).model});
            const c = j.choices?.[0]?.delta?.content ?? '';
            if (c) { out += c; onChunk?.(c); }
          } catch (error) { if (error instanceof LLMProviderError) { void reader.cancel(); reject(error); return; } /* ignore malformed SSE line */ }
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
      const f=opts.fetchFn??fetch;
      const res=await f(`${base}/models`,{headers:{...(opts.apiKey?{authorization:`Bearer ${opts.apiKey}`}:{})},cache:'no-store'});
      if(!res.ok)throw new LLMProviderError('PROVIDER_ERROR','OpenRouter catalog unavailable');
      const json=await res.json() as any;
      return (json.data??[]).filter(freeTextModel).map((m:any)=>({id:m.id,name:m.name??m.id,reasoning:[],free:true,source:'OpenRouter live catalog',discoveredAt:new Date().toISOString()}));
    },
    async listImageModels(){ return []; },
    supportsTextTokenLimit: true,
    async generateText({ prompt, model, temperature, signal, onChunk, maxOutputTokens, onUsage,onExecution }) {
      signal?.throwIfAborted();
      const usedModel = model ?? opts.model;
      if (!usedModel) throw new LLMProviderError('VALIDATION', 'No model configured for OpenRouter');
      const start = Date.now();
      try {
        const f: typeof fetch = opts.fetchFn ?? (fetch as typeof fetch);
        const headers={ 'content-type':'application/json', ...(opts.apiKey?{authorization:`Bearer ${opts.apiKey}`}:{}) };
        const route=await verifyFreeRoute(f,base,usedModel,headers,signal);
        const res = await freeRequest(f,chatUrl, {
          method: 'POST',
          signal,
          headers: { 'content-type': 'application/json', ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}) },
          body: JSON.stringify({
            model: usedModel,
            provider:route,
            messages: [{ role: 'user', content: prompt }],
            stream: !!onChunk,
            ...(onChunk?{stream_options:{include_usage:true}}:{}),
            ...(maxOutputTokens !== undefined ? { max_tokens: maxOutputTokens } : {}),
            ...(temperature !== undefined ? { temperature } : {}),
          }),
        }, opts.sleep);
        if (!res.ok) {
          let detail = `OpenRouter returned HTTP ${res.status}`;
          try { const j = await res.json() as { error?: { message?: string } }; if (j.error?.message) detail = j.error.message; } catch { /* ignore */ }
          throw new LLMProviderError('PROVIDER_ERROR', detail);
        }
        const text = await sseStreamText(res, res.headers.get('content-type')?.includes('text/event-stream') ? onChunk : undefined,onUsage, info=>{if(info.model!==usedModel&&info.model!==usedModel.replace(/:free$/,''))throw new LLMProviderError('MODEL_UNAVAILABLE','OpenRouter returned a different model');onExecution?.(info);});
        if (onChunk && res.headers.get('content-type')?.includes('text/event-stream')) return text;
        const j = JSON.parse(text) as { usage?: unknown; choices?: Array<{ message?: { content?: string } }>; error?: { message?: string } };
        if (j.error?.message) throw new LLMProviderError('PROVIDER_ERROR', `OpenRouter: ${j.error.message}`);
        if(typeof (j as any).model==='string'){const actual=(j as any).model;if(actual!==usedModel&&actual!==usedModel.replace(/:free$/,''))throw new LLMProviderError('MODEL_UNAVAILABLE','OpenRouter returned a different model');onExecution?.({model:actual});}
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
