import { WORKFLOW_STAGES, PROFILES, validateWorkflow, validateAssignment, resolveAssignment, sameWorkflow, type WorkflowStage } from '../workflow.ts';
import { publicProviderConfig } from '../redact.ts';
import { join } from 'node:path';
import { EngineError } from '../engine.ts';
import { ollamaProvider } from '../providers/llm/ollama.ts';
import { startOllama, stopOllama, ollamaProcessRunning, ollamaProcPid, isOllamaInstalled, installOllama } from '../providers/llm/ollama-process.ts';
import { openAICompatibleProvider } from '../providers/llm/openai-compatible.ts';
import { openRouterProvider } from '../providers/llm/openrouter.ts';
import { isProviderEndpoint, writeLLMSettings, checkBudgets, checkReasoning, AI_PROFILES, AI_STAGES } from '../llm-settings.ts';
import type { LLMSettings } from '../providers/llm/types.ts';
import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.ts';
import type { Studio } from '../services.ts';
import type { LLMProviderRegistry } from '../providers/llm/registry.ts';
import { body } from './common.ts';

export interface LlmRouteContext { studio: Studio; registry: LLMProviderRegistry; /** the registry the caller supplied, if any (routes report NOT_READY without one) */ llm: LLMProviderRegistry | undefined; config: Partial<AppConfig>; }

/** LLM providers (the global AI switcher): selection, settings, models, profiles, budgets, usage, benchmarks. */
export function registerLlmRoutes(app: FastifyInstance, { studio, registry, llm, config }: LlmRouteContext): void {
  // ---- LLM providers (Global AI Switcher) ----
  app.get('/llm/providers', async () => {
    if (!llm) throw new EngineError('NOT_READY', 'LLM provider registry is not configured');
    return llm.list().map((p) => {
      const h = llm.healthStatus(p.id);
      return {
        id: p.id,
        kind: p.kind,
        name: p.name,
        terms: p.terms,
        active: p.id === llm.activeIdOrNull(),
        fallback: p.id === llm.fallbackIdOrNull(),
        canListModels: typeof p.listModels === 'function',
        health: h ? { ok: h.ok, detail: h.detail, latencyMs: h.latencyMs, lastError: h.lastError } : undefined,
      };
    });
  });
  app.post('/llm/providers/:id/health', async (req) => {
    if (!llm) throw new EngineError('NOT_READY', 'LLM provider registry is not configured');
    const h = await llm.get((req.params as { id: string }).id).healthCheck();
    llm.setHealth((req.params as { id: string }).id, h);
    return h;
  });
  app.get('/llm/providers/:id/models', async (req) => {
    if (!llm) throw new EngineError('NOT_READY', 'LLM provider registry is not configured');
    const p = llm.get((req.params as { id: string }).id);
    if (!('listModels' in p)) throw new EngineError('NOT_READY', `Provider "${p.id}" does not list models`);
    const models=await p.listModels!();
    studio.ai.catalogs.set(p.id,models);
    return models;
  });
  app.get('/llm/providers/:id/image-models', async (req) => {
    if (!llm) throw new EngineError('NOT_READY', 'LLM provider registry is not configured');
    const p = llm.get((req.params as { id: string }).id);
    if (!('listImageModels' in p)) throw new EngineError('NOT_READY', `Provider "${p.id}" does not list image models`);
    return p.listImageModels!();
  });
  app.post('/llm/providers/:id/pull', async (req) => {
    if (!llm) throw new EngineError('NOT_READY', 'LLM provider registry is not configured');
    const p = llm.get((req.params as { id: string }).id);
    if (p.kind !== 'ollama' || typeof p.pullModel !== 'function') throw new EngineError('NOT_READY', `Provider "${p.id}" does not support model pulls`);
    const b = body(req);
    if (typeof b.model !== 'string' || !b.model.trim()) throw new EngineError('VALIDATION', 'model is required');
    await p.pullModel({ model: b.model.trim() });
    return { ok: true, model: b.model.trim() };
  });
  app.post('/llm/providers/:id/pull/stream', async (req, reply) => {
    if (!llm) throw new EngineError('NOT_READY', 'LLM provider registry is not configured');
    const p = llm.get((req.params as { id: string }).id);
    if (p.kind !== 'ollama' || typeof p.pullModel !== 'function') throw new EngineError('NOT_READY', `Provider "${p.id}" does not support model pulls`);
    const b = body(req);
    if (typeof b.model !== 'string' || !b.model.trim()) throw new EngineError('VALIDATION', 'model is required');
    const model = b.model.trim();
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const send = (obj: unknown) => reply.raw.write(`data: ${JSON.stringify(studio.diagnostic(obj))}\n\n`);
    send({ type: 'progress', status: `pulling ${model}`, percent: 0 });
    try {
      await p.pullModel({ model, onProgress: (pr) => send({ type: 'progress', ...pr }) });
      send({ type: 'done', model });
    } catch (e) {
      send({ type: 'error', message: (e as Error).message });
    }
    reply.raw.end();
  });
  app.delete('/llm/providers/:id/delete', async (req) => {
    if (!llm) throw new EngineError('NOT_READY', 'LLM provider registry is not configured');
    const p = llm.get((req.params as { id: string }).id);
    if (p.kind !== 'ollama' || typeof p.deleteModel !== 'function') throw new EngineError('NOT_READY', `Provider "${p.id}" does not support model deletes`);
    const { model } = req.query as { model?: string };
    if (typeof model !== 'string' || !model.trim()) throw new EngineError('VALIDATION', 'model is required');
    await p.deleteModel({ model: model.trim() });
    return { ok: true, model: model.trim() };
  });
  app.get('/llm/workflow', async()=>({settings:studio.ai.settings??{version:1,providers:{}},stages:WORKFLOW_STAGES,profiles:PROFILES,provider:registry.activeIdOrNull(),selectedModel:config.selectedLLMModel??null,activeJobs:studio.jobs.list().filter(j=>['queued','running'].includes(j.state)).map(j=>({id:j.id,kind:j.kind,state:j.state})),health:registry.allHealth(),...studio.ai.status()}));
  app.put('/llm/workflow',async req=>{
    const b=body(req);if(b.consent!==true)throw new EngineError('VALIDATION','Explicitly confirm workflow assignment changes');
    const settings=validateWorkflow(b.settings);
    for(const [provider,value] of Object.entries(settings.providers)){
      registry.get(provider);
      if(sameWorkflow(value,studio.ai.settings?.providers[provider]))continue; // unchanged entries were checked when saved
      const catalog=studio.ai.catalogs.get(provider)??[];
      for(const p of Object.values(value.profiles))if(p)for(const assignment of [p.global,...Object.keys(p.stages).map(stage=>resolveAssignment(p,stage as WorkflowStage))])if(assignment){
        if(assignment.model&&!catalog.some(m=>m.id===assignment.model))throw new EngineError('MODEL_UNAVAILABLE','Refresh available models before saving exact workflow assignments');
        validateAssignment(assignment,catalog,true);
      }
    }
    await writeLLMSettings({workflow:settings},()=>{config.workflow=settings;studio.config.workflow=settings;studio.ai.settings=settings;});
    return {settings};
  });
  app.post('/llm/requests/:id/feedback',async req=>{studio.ai.feedback((req.params as {id:string}).id,body(req).event);return {ok:true};});
  app.post('/llm/benchmarks',async req=>studio.ai.benchmark(id=>registry.text(id),body(req)));
  app.get('/llm/benchmarks',async()=>studio.engine.db.prepare('SELECT * FROM ai_benchmarks ORDER BY created_at DESC LIMIT 20').all());
  app.get('/llm/recommendations',async()=>{
    const samples=studio.engine.db.prepare(`SELECT r.provider,r.model,r.reasoning,r.stage,AVG(r.duration_ms) AS durationMs,AVG(json_extract(r.usage_json,'$.totalTokens')) AS reportedTokens,AVG(r.cost_usd) AS reportedCostUsd,COUNT(*) AS samples FROM ai_requests r WHERE r.status='succeeded' AND r.model IS NOT NULL AND NOT EXISTS(SELECT 1 FROM ai_feedback bad WHERE bad.request_id=r.id AND bad.event='validation_failure') AND EXISTS(SELECT 1 FROM ai_feedback f WHERE f.request_id=r.id AND f.event='approved') GROUP BY r.provider,r.model,r.reasoning,r.stage ORDER BY durationMs`).all();
    return {samples,notice:'Only measured requests with explicit approval are shown. No automatic assignment changes or unmeasured cost/quality claims.'};
  });
  app.get('/llm/active', async () => {
    if (!llm) throw new EngineError('NOT_READY', 'LLM provider registry is not configured');
    return {
      active: llm.activeIdOrNull(),
      fallback: llm.fallbackIdOrNull(),
      defaultToFreeFirst: config.defaultToFreeFirst ?? false,
      selectedModel: config.selectedLLMModel ?? null,
    };
  });
  app.put('/llm/active', async (req) => {
    if (!llm) throw new EngineError('NOT_READY', 'LLM provider registry is not configured');
    const b = body(req);
    if (b.providerId !== undefined && typeof b.providerId !== 'string') throw new EngineError('VALIDATION', 'providerId must be a string');
    if (b.fallbackProviderId !== undefined && typeof b.fallbackProviderId !== 'string') throw new EngineError('VALIDATION', 'fallbackProviderId must be a string');
    if (b.selectedModel !== undefined && typeof b.selectedModel !== 'string' && b.selectedModel !== null) throw new EngineError('VALIDATION', 'selectedModel must be a string or null');
    if (b.defaultToFreeFirst !== undefined && typeof b.defaultToFreeFirst !== 'boolean') throw new EngineError('VALIDATION', 'defaultToFreeFirst must be a boolean');

    // Auto-start Ollama if switching to it
    if (b.providerId === 'ollama') {
      const host = config.ollamaHost ?? 'http://localhost:11434';
      await startOllama(host);
      // Wait briefly for Ollama to become healthy
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 200));
        try {
          const p = llm.get('ollama');
          const h = await p.healthCheck();
          llm.setHealth('ollama', h);
          if (h.ok) break;
        } catch { /* keep waiting */ }
      }
    }

    const settings: Partial<LLMSettings> = {};
    if (b.providerId !== undefined) {
      // Validate provider exists before applying
      try { llm.get(b.providerId); } catch { throw new EngineError('NOT_FOUND', `Unknown LLM provider "${b.providerId}"`); }
      settings.activeProvider = b.providerId;
    }
    if (b.fallbackProviderId !== undefined) {
      // Validate fallback provider exists
      if (b.fallbackProviderId) {
        try { llm.get(b.fallbackProviderId); } catch { throw new EngineError('NOT_FOUND', `Unknown LLM provider "${b.fallbackProviderId}"`); }
      }
      settings.fallbackProvider = b.fallbackProviderId;
    }
    if (b.selectedModel !== undefined) settings.selectedModel = b.selectedModel;
    if (b.defaultToFreeFirst !== undefined) settings.defaultToFreeFirst = b.defaultToFreeFirst;

    if (settings.activeProvider) llm.text(settings.activeProvider);
    if (settings.fallbackProvider) llm.text(settings.fallbackProvider);
    await writeLLMSettings(() => {
      if (settings.activeProvider && settings.activeProvider !== llm.activeIdOrNull() && settings.selectedModel === undefined) {
        settings.selectedModel = null;
      }
      if (config.videoModels && config.videoModelsProvider !== undefined) settings.videoModelsProvider = config.videoModelsProvider;
      return settings;
    }, (saved) => {
      llm.applySettings(saved);
      if (saved.selectedModel !== undefined) {
        config.selectedLLMModel = saved.selectedModel;
        studio.config.selectedLLMModel = saved.selectedModel;
      }
      if (saved.defaultToFreeFirst !== undefined) {
        config.defaultToFreeFirst = saved.defaultToFreeFirst;
        studio.config.defaultToFreeFirst = saved.defaultToFreeFirst;
      }
    });
    return {
      active: llm.activeIdOrNull(),
      fallback: llm.fallbackIdOrNull(),
      defaultToFreeFirst: settings.defaultToFreeFirst ?? config.defaultToFreeFirst ?? false,
      selectedModel: settings.selectedModel ?? config.selectedLLMModel ?? undefined,
    };
  });
  const publicConfig = () => ({
    ollamaHost: config.ollamaHost,
    openaiCompatible: publicProviderConfig(config.openaiCompatible),
    openrouter: publicProviderConfig(config.openrouter),
    videoModels: config.videoModelsProvider === undefined || config.videoModelsProvider === llm?.activeIdOrNull() ? config.videoModels : undefined,
    selectedModel: config.selectedLLMModel ?? null,
    aiBudgets: config.aiBudgets ?? {},
    aiReasoning: config.aiReasoning ?? {},
    aiProfile: config.aiProfile ?? 'balanced',
  });
  app.put('/llm/config', async (req) => {
    if (!llm) throw new EngineError('NOT_READY', 'LLM provider registry is not configured');
    const b = body(req);
    await writeLLMSettings(() => {
      const settings: Partial<LLMSettings> = {};
      const record = (v: unknown, label: string): Record<string, any> => {
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new EngineError('VALIDATION', `${label} must be an object`);
        return v as Record<string, any>;
      };
      const endpoint = (v: unknown): string => {
        if (!isProviderEndpoint(v)) throw new EngineError('VALIDATION', 'Use an HTTP or HTTPS endpoint without credentials, query, or fragment');
        return v.trim();
      };
      if (b.ollamaHost !== undefined) settings.ollamaHost = endpoint(b.ollamaHost);
      if (b.openaiCompatible !== undefined) {
        const oc = record(b.openaiCompatible, 'openaiCompatible');
        if (oc.apiKey !== undefined && typeof oc.apiKey !== 'string') throw new EngineError('VALIDATION', 'apiKey must be a string');
        if (oc.model !== undefined && typeof oc.model !== 'string') throw new EngineError('VALIDATION', 'model must be a string');
        const baseUrl = endpoint(oc.baseUrl);
        const previous = config.openaiCompatible;
        const sameOrigin = previous && URL.canParse(previous.baseUrl) && new URL(previous.baseUrl).origin === new URL(baseUrl).origin;
        settings.openaiCompatible = {
          baseUrl,
          apiKey: oc.apiKey?.trim() || (sameOrigin ? previous.apiKey : undefined),
          model: oc.model ?? previous?.model ?? '',
        };
      }
      if (b.openrouter !== undefined) {
        const or = record(b.openrouter, 'openrouter');
        for (const key of ['apiKey', 'model', 'imageModel']) {
          if (or[key] !== undefined && typeof or[key] !== 'string') throw new EngineError('VALIDATION', `openrouter.${key} must be a string`);
        }
        settings.openrouter = { apiKey: or.apiKey || config.openrouter?.apiKey, model: or.model ?? config.openrouter?.model ?? '', imageModel: or.imageModel ?? config.openrouter?.imageModel ?? '' };
      }
      if (b.videoModels !== undefined) {
        const vm = record(b.videoModels, 'videoModels');
        for (const [key, value] of Object.entries(vm)) {
          if (!AI_STAGES.includes(key) || typeof value !== 'string') throw new EngineError('VALIDATION', 'Invalid video model override');
        }
        const provider = llm.activeIdOrNull();
        const previous = config.videoModelsProvider === undefined || config.videoModelsProvider === provider ? config.videoModels : undefined;
        settings.videoModels = { ...previous, ...vm };
        settings.videoModelsProvider = provider;
      }
      if (b.aiProfile !== undefined) {
        if (typeof b.aiProfile !== 'string' || !(AI_PROFILES as readonly string[]).includes(b.aiProfile)) throw new EngineError('VALIDATION', `A profile is one of: ${AI_PROFILES.join(', ')}.`);
        settings.aiProfile = b.aiProfile;
      }
      // Budgets and reasoning are replaced per stage; null clears a stage.
      for (const key of ['aiBudgets', 'aiReasoning'] as const) {
        if (b[key] === undefined) continue;
        const incoming = record(b[key], key);
        const merged: Record<string, any> = { ...(config[key] ?? {}) };
        for (const [stage, v] of Object.entries(incoming)) { if (v === null) delete merged[stage]; else merged[stage] = v; }
        try { (key === 'aiBudgets' ? checkBudgets : checkReasoning)(merged); } catch (e) { throw new EngineError('VALIDATION', (e as Error).message); }
        (settings as any)[key] = merged;
      }
      return settings;
    }, (settings) => {
      Object.assign(config, settings);
      Object.assign(studio.config, settings);
      if (settings.ollamaHost !== undefined) llm.replace('ollama', ollamaProvider(fetch, settings.ollamaHost));
      if (settings.openaiCompatible) llm.replace('openai-compatible', openAICompatibleProvider({ ...settings.openaiCompatible, fetchFn: fetch }));
      if (settings.openrouter) llm.replace('openrouter', openRouterProvider({ ...settings.openrouter, fetchFn: fetch }));
    });
    return publicConfig();
  });
  app.get('/llm/config', async () => publicConfig());
  app.get('/llm/providers/ollama/status', async () => {
    const running = ollamaProcessRunning();
    const installed = isOllamaInstalled();
    let health;
    if (running && llm) {
      try {
        const p = llm.get('ollama');
        health = await p.healthCheck();
        llm.setHealth('ollama', health);
      } catch { health = { ok: false, detail: 'Ollama process running but not responding' }; }
    }
    return { running, installed, pid: ollamaProcPid(), health };
  });
  app.post('/llm/providers/ollama/start', async (req) => {
    if (!llm) throw new EngineError('NOT_READY', 'LLM provider registry is not configured');
    if (ollamaProcessRunning()) return { running: true, pid: ollamaProcPid() };
    const host = config.ollamaHost ?? 'http://localhost:11434';
    await startOllama(host);
    // wait up to ~10s for ollama to become healthy
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 200));
      try {
        const p = llm.get('ollama');
        const h = await p.healthCheck();
        llm.setHealth('ollama', h);
        if (h.ok) return { running: true, pid: ollamaProcPid() };
      } catch { /* keep waiting */ }
    }
    return { running: ollamaProcessRunning(), pid: ollamaProcPid(), warning: 'Ollama started but not yet responding' };
  });
  app.post('/llm/providers/ollama/install', async () => {
    if (isOllamaInstalled()) return { installed: true };
    await installOllama();
    return { installed: true };
  });
  app.post('/llm/providers/ollama/stop', async () => {
    stopOllama();
    return { running: false };
  });
  app.post('/llm/providers/claude/signin', async (req) => {
    if (!llm) throw new EngineError('NOT_READY', 'LLM provider registry is not configured');
    const p = llm.get('claude');
    if (p.signIn) {
      const h = await p.signIn();
      llm.setHealth('claude', h);
      return { ok: true, detail: h.detail, lastError: h.lastError };
    }
    // Fallback for providers without signIn method
    const h = await p.healthCheck();
    llm.setHealth('claude', h);
    return { ok: true, detail: h.detail, lastError: h.lastError };
  });

}
