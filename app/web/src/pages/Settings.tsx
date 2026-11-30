import { useCallback, useEffect, useRef, useState } from 'react';
import { JobsSettingsCard } from '../stages/WorkQueue';
import { api } from '../api';
import { useAsync, useInterval } from '../hooks';
import { Btn, Card, Empty, ErrorBox, Field, Icon, Loading, Modal, Pill, Tabs, fmtBytes, useToast } from '../ui';

interface LLMProviderSummary {
  id: string;
  kind: string;
  name: string;
  terms: { freeTier: string };
  health?: { ok: boolean; detail: string };
}

interface JobSummary {
  id: string;
  kind: string;
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  created_at: string;
  error: { message: string; recovery?: string } | null;
  waiting_for_exit?: boolean;
  log?: { msg: string }[];
  superseded_by?: string | null;
  checkpoints?: {stage:string;state:string}[];
}

/** A small catalogue of popular Ollama models to pick from when downloading. Sizes are approximate. */
const OLLAMA_LIBRARY: { id: string; label: string; params: string; size: string; desc: string }[] = [
  { id: 'llama3.2', label: 'Llama 3.2', params: '3B', size: '~2.0 GB', desc: 'Fast, capable general chat and writing model. Good default for scripts and storyboards.' },
  { id: 'llama3.2:1b', label: 'Llama 3.2 (1B)', params: '1B', size: '~1.3 GB', desc: 'Smallest and fastest. Lower quality; useful on low-memory machines.' },
  { id: 'llama3.1', label: 'Llama 3.1', params: '8B', size: '~4.7 GB', desc: 'Stronger reasoning and longer context than 3.2. Needs more RAM.' },
  { id: 'qwen2.5', label: 'Qwen 2.5', params: '7B', size: '~4.7 GB', desc: 'Excellent multilingual model; strong at Chinese and other languages.' },
  { id: 'qwen2.5-coder', label: 'Qwen 2.5 Coder', params: '7B', size: '~4.7 GB', desc: 'Specialised for code. Not ideal for narrative scripts.' },
  { id: 'mistral', label: 'Mistral', params: '7B', size: '~4.1 GB', desc: 'Well-rounded open model, good at concise writing.' },
  { id: 'gemma2', label: 'Gemma 2', params: '9B', size: '~5.4 GB', desc: 'Google model with strong writing quality; heavier on memory.' },
  { id: 'phi3', label: 'Phi-3', params: '3.8B', size: '~2.3 GB', desc: 'Compact Microsoft model; decent quality for its size.' },
  { id: 'deepseek-r1', label: 'DeepSeek R1', params: '8B', size: '~4.9 GB', desc: 'Reasoning-focused model that shows its thinking. Slower.' },
  { id: 'llava', label: 'LLaVA', params: '7B', size: '~4.1 GB', desc: 'Vision model: can look at images. Not needed for text-only storyboards.' },
  { id: 'codellama', label: 'Code Llama', params: '7B', size: '~3.8 GB', desc: 'Code-specialised Llama variant.' },
  { id: 'nomic-embed-text', label: 'Nomic Embed', params: '137M', size: '~274 MB', desc: 'Embedding model for search/RAG. Not a chat model.' },
];

export function SettingsPage() {
  const { push } = useToast();
  const jobs = useAsync(() => api.get<JobSummary[]>('/jobs'), []);
  const pf = useAsync(() => api.get<any>('/preflight'), []);
  const cache = useAsync(() => api.get<any>('/cache'), []);
  const tts = useAsync(() => api.get<any[]>('/tts/providers'), []);
  const whisper = useAsync(() => api.get<any>('/alignment/whisper'), []);
  const locales = useAsync(() => api.get<any[]>('/locales'), []);
  const i2v = useAsync(() => api.get<any[]>('/providers/image-to-video'), []);
  const stock = useAsync(() => api.get<any[]>('/providers'), []);
  const llmProviders = useAsync(() => api.get<LLMProviderSummary[]>('/llm/providers'), []);
  const [checkingCodex, setCheckingCodex] = useState(false);
  const activeLLM = useAsync(() => api.get<any>('/llm/active'), []);
  const reloadActiveLLM = activeLLM.reload;
  useEffect(() => {
    window.addEventListener('wander-llm-changed', reloadActiveLLM);
    return () => window.removeEventListener('wander-llm-changed', reloadActiveLLM);
  }, [reloadActiveLLM]);
  const templates = useAsync(() => api.get<any[]>('/templates'), []);
  useInterval(jobs.reload, 2500);

  // Ollama process status
  const [ollamaStatus, setOllamaStatus] = useState<{ running: boolean; installed: boolean; pid?: number } | null>(null);

  const checkOllamaStatus = useCallback(async () => {
    try {
      const s = await api.get<{ running: boolean; installed: boolean; pid?: number; health?: any }>('/llm/providers/ollama/status');
      setOllamaStatus({ running: s.running, installed: s.installed, pid: s.pid });
    } catch { setOllamaStatus({ running: false, installed: false }); }
  }, []);

  const startOllama = async () => {
    try {
      const s = await api.post<{ running: boolean; pid?: number; warning?: string }>('/llm/providers/ollama/start');
      setOllamaStatus({ running: s.running, installed: true, pid: s.pid });
      await llmProviders.reload();
      await activeLLM.reload();
      push('ok', 'Ollama started');
    } catch (e) {
      push('error', `Start failed: ${(e as Error).message}`);
    }
  };

  const stopOllama = async () => {
    try {
      await api.post('/llm/providers/ollama/stop');
      setOllamaStatus({ running: false, installed: true });
      await llmProviders.reload();
      push('ok', 'Ollama stopped');
    } catch (e) {
      push('error', `Stop failed: ${(e as Error).message}`);
    }
  };

  const signInClaude = async () => {
    try {
      await api.post('/llm/providers/claude/signin');
      await llmProviders.reload();
      await activeLLM.reload();
      push('ok', 'Claude Code sign-in started');
    } catch (e) {
      push('error', `Sign in failed: ${(e as Error).message}`);
    }
  };

  const checkCodex = async () => {
    setCheckingCodex(true);
    try {
      const health = await api.post<{ ok: boolean; detail: string }>('/llm/providers/codex/health');
      llmProviders.reload();
      push(health.ok ? 'ok' : 'warn', health.detail);
    } catch (e) {
      push('error', `Codex status check failed: ${(e as Error).message}`);
    } finally {
      setCheckingCodex(false);
    }
  };

  const installOllama = async () => {
    try {
      const s = await api.post<{ installed: boolean }>('/llm/providers/ollama/install');
      setOllamaStatus({ running: false, installed: s.installed });
      await llmProviders.reload();
      await activeLLM.reload();
      push('ok', 'Ollama installed');
    } catch (e) {
      push('error', `Install failed: ${(e as Error).message}`);
    }
  };

  // Live health polling for the active provider (every 30s)
  useInterval(async () => {
    const active = activeLLM.data?.active;
    if (!active) return;
    try {
      await api.post(`/llm/providers/${active}/health`);
      activeLLM.reload();
      llmProviders.reload();
    } catch { /* silent: health poll failures are shown in the card */ }
    try {
      await checkOllamaStatus();
    } catch { /* silent */ }
  }, 30000);

  useEffect(() => {
    void checkOllamaStatus();
  }, [checkOllamaStatus]);

  const [loc, setLoc] = useState({ code: '', name: '', bcp47: '', default_wpm: 140 });
  const [tab, setTab] = useState<'jobs' | 'system' | 'voices' | 'languages' | 'providers' | 'templates' | 'ai-provider'>('ai-provider');
  const [sel, setSel] = useState<string[]>([]);

  // AI Provider state
  const [ollamaModels, setOllamaModels] = useState<Array<{ id: string; name: string }>>([]);
  const [selectedModel, setSelectedModel] = useState<string | null>(activeLLM.data?.selectedModel ?? null);
  const [switching, setSwitching] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [modalProvider, setModalProvider] = useState<{ id: string; name: string } | null>(null);
  const [codexModel, setCodexModel] = useState('');
  const codexPickerOpen = modalOpen && modalProvider?.id === 'codex';
  const codexModels = useAsync(() => codexPickerOpen
    ? api.get<Array<{ id: string; name: string }>>('/llm/providers/codex/models')
    : Promise.resolve([]), [codexPickerOpen]);
  const [configOpen, setConfigOpen] = useState(false);
  const [ollamaHostInput, setOllamaHostInput] = useState(activeLLM.data?.active === 'ollama' ? '' : '');
  const [apiBaseUrlInput, setApiBaseUrlInput] = useState('');
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [apiModelInput, setApiModelInput] = useState(activeLLM.data?.selectedModel ?? '');
  const [defaultToFreeFirst, setDefaultToFreeFirst] = useState(activeLLM.data?.defaultToFreeFirst ?? false);
  const [fallbackProviderId, setFallbackProviderId] = useState(activeLLM.data?.fallback ?? null);

  // OpenRouter free models state
  const [openRouterModels, setOpenRouterModels] = useState<Array<{ id: string; name: string }>>([]);
  const [openRouterImageModels, setOpenRouterImageModels] = useState<Array<{ id: string; name: string }>>([]);
  const [openRouterApiKey, setOpenRouterApiKey] = useState('');
  const [openRouterModelInput, setOpenRouterModelInput] = useState('');
  const [openRouterImageModelInput, setOpenRouterImageModelInput] = useState('');
  const [savingOpenRouter, setSavingOpenRouter] = useState(false);
  const [fetchingOpenRouterModels, setFetchingOpenRouterModels] = useState(false);
  const [openRouterKeySaved, setOpenRouterKeySaved] = useState(false);

  // Video production models (Research, Script, Storyboard) - for Claude/OpenRouter
  const [videoModelsInput, setVideoModelsInput] = useState({ research: '', script: '', storyboard: '', direction: '' });

  // Restore hosts/models and credential presence; saved secrets stay on the server.
  useEffect(() => {
    let cancelled = false;
    api.get<any>('/llm/config').then((c) => {
      if (cancelled) return;
      if (c.ollamaHost) setOllamaHostInput(c.ollamaHost);
      if (c.openaiCompatible) {
        setApiBaseUrlInput(c.openaiCompatible.baseUrl || '');
        setApiKeyInput('');
        setApiModelInput(c.openaiCompatible.model || '');
      }
      if (c.openrouter) {
        setOpenRouterApiKey('');
        setOpenRouterModelInput(c.openrouter.model || c.selectedModel || '');
        setOpenRouterImageModelInput(c.openrouter.imageModel || '');
        setOpenRouterKeySaved(Boolean(c.openrouter.hasApiKey));
      }
      const models = { research: '', script: '', storyboard: '', direction: '', ...c.videoModels };
      setVideoModelsInput(models);
      if (c.selectedModel) setSelectedModel(c.selectedModel);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [activeLLM.data?.active]);

  const loadOpenRouterModels = async () => {
    try {
      const models = await api.get<Array<{ id: string; name: string }>>('/llm/providers/openrouter/models');
      setOpenRouterModels(models);
    } catch { /* openrouter not configured yet */ }
  };

  // Auto-load the fetched OpenRouter models once the saved key is available (so they survive a refresh)
  useEffect(() => {
    if (openRouterKeySaved && openRouterModels.length === 0) loadOpenRouterModels();
  }, [openRouterKeySaved]);

  const loadOpenRouterImageModels = async () => {
    try {
      const models = await api.get<Array<{ id: string; name: string }>>('/llm/providers/openrouter/image-models');
      setOpenRouterImageModels(models);
    } catch { /* openrouter not configured yet */ }
  };

  // Auto-load the fetched OpenRouter image models once the saved key is available
  useEffect(() => {
    if (openRouterKeySaved && openRouterImageModels.length === 0) loadOpenRouterImageModels();
  }, [openRouterKeySaved]);

  // Persist the chosen OpenRouter model so it is still selected after a refresh
  const persistOpenRouterModel = async (modelId: string) => {
    setOpenRouterModelInput(modelId);
    if (!openRouterApiKey.trim() && !openRouterKeySaved) return;
    try {
      await api.put('/llm/config', { openrouter: { apiKey: openRouterApiKey.trim(), model: modelId } });
      await activeLLM.reload();
      window.dispatchEvent(new Event('wander-llm-changed'));
    } catch { /* ignore */ }
  };

  const persistOpenRouterImageModel = async (modelId: string) => {
    setOpenRouterImageModelInput(modelId);
    if (!openRouterApiKey.trim() && !openRouterKeySaved) return;
    try {
      await api.put('/llm/config', { openrouter: { apiKey: openRouterApiKey.trim(), imageModel: modelId } });
      await activeLLM.reload();
      window.dispatchEvent(new Event('wander-llm-changed'));
    } catch { /* ignore */ }
  };

  const [limitStage, setLimitStage] = useState<'research' | 'script' | 'storyboard' | 'direction' | 'motion' | 'animation'>('direction');
  const [allLimits, setAllLimits] = useState<any>({ aiBudgets: {}, aiReasoning: {} });
  const dirLimits = { reasoning: allLimits.aiReasoning?.[limitStage] ?? '', calls: String(allLimits.aiBudgets?.[limitStage]?.max_calls ?? ''), seconds: String(allLimits.aiBudgets?.[limitStage]?.max_seconds ?? '') };
  const [draftLimits, setDraftLimits] = useState<{ reasoning?: string; calls?: string; seconds?: string }>({});
  const shown = { ...dirLimits, ...draftLimits };
  const setDirLimits = (v: { reasoning: string; calls: string; seconds: string }) => setDraftLimits(v);
  const [aiUsage, setAiUsage] = useState<{ summary: { calls: number; failed: number; calls_without_tokens: number; input_tokens: number; output_tokens: number; by_stage: { stage: string; provider: string; model: string | null; calls: number; failed: number }[] } } | null>(null);
  const [limitsMsg, setLimitsMsg] = useState('');
  const [assign, setAssign] = useState<{ profile: string; profiles: { id: string; label: string; summary: string; stages: { stage: string; reasoning: string | null; why: string }[] }[]; stages: { stage: string; model: string | null; model_source: string; reasoning: string | null; reasoning_source: string }[]; notes: string[]; discovery?: { note: string } } | null>(null);
  const [bench, setBench] = useState<{ measured: { stage: string; provider: string; model: string | null; reasoning: string | null; calls: number; failed: number; success_rate: number; duration_ms: { median: number }; tokens: { reported_calls: number; unavailable_calls: number; input: number | null; output: number | null } }[]; notes: string[] } | null>(null);
  const [compare, setCompare] = useState<{ results: { reasoning: string | null; model: string | null; ms: number; ok: boolean; usable_scenes: number; first_pass: boolean; error: string | null }[]; note: string } | null>(null);
  const [comparing, setComparing] = useState(false);
  useEffect(() => { api.get<any>('/ai/benchmark').then(setBench).catch(() => {}); }, [activeLLM.data?.active, comparing]);
  const runCompare = async () => {
    if (!confirm('Send the same small planning request (two short scenes) to the selected provider twice, once at low and once at high reasoning effort?\n\nIf the provider is Claude Code this uses your Claude plan. Nothing else is sent.')) return;
    setComparing(true); setCompare(null);
    try { setCompare(await api.post('/ai/compare', { confirm: true, candidates: [{ reasoning: 'low' }, { reasoning: 'high' }] })); } catch (e) { setLimitsMsg(e instanceof Error ? e.message : 'The comparison failed'); } finally { setComparing(false); }
  };
  const [modelWarn, setModelWarn] = useState<string[]>([]);
  const loadAssign = () => { api.get<any>('/ai/assignments').then(setAssign).catch(() => {}); api.get<{ stages: { warning: string | null }[] }>('/ai/assignments/check').then((c) => setModelWarn(c.stages.flatMap((x) => (x.warning ? [x.warning] : [])))).catch(() => {}); };
  useEffect(() => { loadAssign(); }, [activeLLM.data?.active, limitsMsg]);
  const setProfile = async (profile: string, clearStages = false) => {
    try {
      await api.put('/llm/config', { aiProfile: profile, ...(clearStages ? { aiReasoning: Object.fromEntries(['research', 'script', 'storyboard', 'direction', 'motion', 'animation'].map((x) => [x, null])) } : {}) });
      setLimitsMsg(clearStages ? 'Applied the profile and cleared the per-stage effort settings.' : 'Profile saved.');
      const c = await api.get<any>('/llm/config'); setAllLimits({ aiBudgets: c.aiBudgets ?? {}, aiReasoning: c.aiReasoning ?? {} }); setDraftLimits({});
      window.dispatchEvent(new Event('wander-llm-changed'));
    } catch (e) { setLimitsMsg(e instanceof Error ? e.message : 'Could not save'); }
  };
  useEffect(() => {
    api.get<any>('/llm/config').then((c) => setAllLimits({ aiBudgets: c.aiBudgets ?? {}, aiReasoning: c.aiReasoning ?? {} })).catch(() => {});
    api.get<any>('/ai/usage').then(setAiUsage).catch(() => {});
  }, [activeLLM.data?.active]);
  const saveDirLimits = async () => {
    setLimitsMsg('');
    const num = (v: string) => (v.trim() === '' ? null : Number(v));
    const calls = num(shown.calls), seconds = num(shown.seconds);
    if ([calls, seconds].some((n) => n !== null && (!Number.isInteger(n) || n < 1))) { setLimitsMsg('Limits must be whole numbers of at least 1, or blank for no limit.'); return; }
    try {
      await api.put('/llm/config', { aiReasoning: { [limitStage]: shown.reasoning || null }, aiBudgets: { [limitStage]: calls === null && seconds === null ? null : { ...(calls !== null ? { max_calls: calls } : {}), ...(seconds !== null ? { max_seconds: seconds } : {}) } } });
      setDraftLimits({}); api.get<any>('/llm/config').then((c) => setAllLimits({ aiBudgets: c.aiBudgets ?? {}, aiReasoning: c.aiReasoning ?? {} })).catch(() => {});
      setLimitsMsg('Saved. New drafts use these limits; a draft already waiting keeps the old reasoning level and must be started again.');
    } catch (e) { setLimitsMsg(e instanceof Error ? e.message : 'Could not save'); }
  };

  const persistVideoModels = async () => {
    try {
      await api.put('/llm/config', { videoModels: videoModelsInput });
      await activeLLM.reload();
      window.dispatchEvent(new Event('wander-llm-changed'));
    } catch { /* ignore */ }
  };

  const fetchOpenRouterModels = async () => {
    setFetchingOpenRouterModels(true);
    try {
      // Persist the typed key first so the server-side provider can use it
      if (openRouterApiKey.trim()) {
        await api.put('/llm/config', { openrouter: { apiKey: openRouterApiKey.trim(), model: openRouterModelInput.trim() } });
        setOpenRouterKeySaved(true);
      }
      const models = await api.get<Array<{ id: string; name: string }>>('/llm/providers/openrouter/models');
      setOpenRouterModels(models);
      push('ok', `Fetched ${models.length} free models from OpenRouter`);
    } catch (e) {
      push('error', `Fetch failed: ${(e as Error).message}`);
    } finally {
      setFetchingOpenRouterModels(false);
    }
  };

  const saveOpenRouterConfig = async () => {
    const apiKey = openRouterApiKey.trim();
    if (!apiKey) return;
    const model = openRouterModelInput.trim();
    setSavingOpenRouter(true);
    try {
      await api.put('/llm/config', { openrouter: { apiKey, model } });
      await activeLLM.reload();
      await llmProviders.reload();
      await loadOpenRouterModels();
      setSavingOpenRouter(false);
      setOpenRouterKeySaved(true);
      push('ok', 'OpenRouter configured');
    } catch (e) {
      setSavingOpenRouter(false);
      push('error', `OpenRouter config failed: ${(e as Error).message}`);
    }
  };

  const updateOpenRouterKey = async () => {
    const apiKey = openRouterApiKey.trim();
    if (!apiKey) return;
    const model = openRouterModelInput.trim();
    setSavingOpenRouter(true);
    try {
      await api.put('/llm/config', { openrouter: { apiKey, model } });
      await activeLLM.reload();
      await llmProviders.reload();
      await loadOpenRouterModels();
      setSavingOpenRouter(false);
      push('ok', 'OpenRouter key updated');
    } catch (e) {
      setSavingOpenRouter(false);
      push('error', `OpenRouter key update failed: ${(e as Error).message}`);
    }
  };

  const selectOpenRouterModel = async (modelId: string) => {
    if (!openRouterApiKey.trim() && !openRouterKeySaved) {
      push('error', 'Please enter your OpenRouter API key first');
      return;
    }
    setSwitching('openrouter');
    try {
      await api.put('/llm/config', { openrouter: { apiKey: openRouterApiKey.trim(), model: modelId } });
      await api.put('/llm/active', { providerId: 'openrouter', selectedModel: modelId });
      await activeLLM.reload();
      await llmProviders.reload();
      await loadOpenRouterModels();
      setOpenRouterModelInput(modelId);
      window.dispatchEvent(new Event('wander-llm-changed'));
      push('ok', `Switched to OpenRouter: ${modelId}`);
    } catch (e) {
      push('error', `Switch failed: ${(e as Error).message}`);
    } finally {
      setSwitching(null);
    }
  };

  const selectable = (jobs.data ?? []).filter((j) => j.state !== 'queued' && j.state !== 'running' && !j.waiting_for_exit);
  const allSel = selectable.length > 0 && selectable.every((j) => sel.includes(j.id));
  const toggleAll = () => setSel(allSel ? [] : selectable.map((j) => j.id));
  const toggle = (id: string) => setSel(sel.includes(id) ? sel.filter((x) => x !== id) : [...sel, id]);
  const deleteSelected = async () => {
    if (!sel.length) return;
    if (!confirm(`Delete ${sel.length} job${sel.length === 1 ? '' : 's'}? Their saved recovery stages will also be removed. This cannot be undone.`)) return;
    for (const id of sel) await api.del(`/jobs/${id}`);
    setSel([]);
    jobs.reload();
  };

  // Helpers
  const activeId = activeLLM.data?.active ?? null;
  const providers = llmProviders.data ?? [];
  const isActive = (id: string) => id === activeId;
  const providerStatusColor = (p: LLMProviderSummary) => {
    const h = p.health;
    if (!h) return 'neutral';
    return h.ok ? 'good' : 'bad';
  };

  const loadOllamaModels = async () => {
    try {
      const models = await api.get<Array<{ id: string; name: string }>>('/llm/providers/ollama/models');
      setOllamaModels(models);
      // If the saved Ollama model no longer exists (e.g. typed by hand), clear it so generation doesn't fail
      const active = activeLLM.data;
      if (active?.active === 'ollama' && selectedModel && models.length > 0 && !models.some((m) => m.id === selectedModel)) {
        setSelectedModel(null);
        api.put('/llm/active', { selectedModel: null }).then(() => {
          activeLLM.reload();
          window.dispatchEvent(new Event('wander-llm-changed'));
        }).catch(() => {});
      }
    } catch { /* ollama not reachable */ }
  };

  // Load the installed Ollama models automatically (so the dropdown isn't empty until Refresh is clicked)
  useEffect(() => {
    loadOllamaModels();
  }, [llmProviders.data]);

  // Pull/download a model from Ollama
  const [pullInput, setPullInput] = useState('');
  const [pulling, setPulling] = useState(false);
  const [pullProgress, setPullProgress] = useState<{ status: string; completed?: number; total?: number; percent?: number } | null>(null);
  const [pullLog, setPullLog] = useState<string[]>([]);
  const pullLogRef = useRef<HTMLPreElement | null>(null);
  useEffect(() => {
    const el = pullLogRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [pullLog]);

  const pullOllamaModel = async () => {
    const model = pullInput.trim();
    if (!model) return;
    setPulling(true);
    setPullProgress({ status: 'starting' });
    setPullLog([`$ ollama pull ${model}`]);
    try {
      const res = await fetch('/llm/providers/ollama/pull/stream', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model }),
      });
      if (!res.ok || !res.body) throw new Error(`Pull failed (HTTP ${res.status})`);
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let failed = false;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const parts = buf.split('\n');
        buf = parts.pop() ?? '';
        for (const line of parts) {
          if (!line.startsWith('data: ')) continue;
          let ev: any;
          try { ev = JSON.parse(line.slice(6)); } catch { continue; }
          if (ev.type === 'progress') {
            setPullProgress(ev);
            const pct = ev.percent !== undefined ? ` ${ev.percent}%` : '';
            const bytes = ev.completed && ev.total ? ` (${(ev.completed / 1e9).toFixed(1)}/${(ev.total / 1e9).toFixed(1)} GB)` : '';
            setPullLog((l) => [...l, `${ev.status}${pct}${bytes}`].slice(-300));
          } else if (ev.type === 'error') {
            failed = true;
            setPullLog((l) => [...l, `error: ${ev.message}`]);
          } else if (ev.type === 'done') {
            setPullLog((l) => [...l, 'success']);
          }
        }
      }
      if (failed) throw new Error('Pull failed');
      setPullProgress({ status: 'success' });
      setPullInput('');
      await loadOllamaModels();
      await activeLLM.reload();
      await llmProviders.reload();
      push('ok', `Model "${model}" downloaded`);
    } catch (e) {
      setPullProgress({ status: 'error' });
      setPullLog((l) => [...l, `error: ${(e as Error).message}`]);
      push('error', `Pull failed: ${(e as Error).message}`);
    } finally {
      setPulling(false);
    }
  };

  // Delete a model from Ollama (always requires confirmation)
  const [deleteInput, setDeleteInput] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [deleteConfirmModel, setDeleteConfirmModel] = useState<string | null>(null);

  const requestDeleteOllamaModel = (model: string) => {
    setDeleteConfirmModel(model);
  };

  const cancelDeleteOllamaModel = () => {
    setDeleteConfirmModel(null);
  };

  const confirmDeleteOllamaModel = async () => {
    const model = deleteConfirmModel;
    if (!model) return;
    setDeleteConfirmModel(null);
    setDeleting(true);
    try {
      await api.del(`/llm/providers/ollama/delete?model=${encodeURIComponent(model)}`);
      setDeleteInput('');
      await loadOllamaModels();
      await activeLLM.reload();
      await llmProviders.reload();
      push('ok', `Model "${model}" deleted`);
    } catch (e) {
      push('error', `Delete failed: ${(e as Error).message}`);
    } finally {
      setDeleting(false);
    }
  };

  const switchProvider = (p: { id: string; name: string }) => {
    if (p.id === 'codex') setCodexModel(activeId === 'codex' ? activeLLM.data?.selectedModel ?? '' : '');
    setModalProvider(p);
    setModalOpen(true);
  };

  // Save the chosen model for a provider without changing the active provider
  const applyModel = async (providerId: string) => {
    setSwitching(providerId);
    try {
      await api.put('/llm/active', { providerId, selectedModel: selectedModel ?? undefined });
      await activeLLM.reload();
      await llmProviders.reload();
      window.dispatchEvent(new Event('wander-llm-changed'));
      push('ok', `Model saved for ${providerId}`);
    } catch (e) {
      push('error', `Save failed: ${(e as Error).message}`);
    } finally {
      setSwitching(null);
    }
  };

  const confirmSwitch = async () => {
    if (!modalProvider) return;
    const changingCodexModel = modalProvider.id === 'codex' && activeId === 'codex';
    setSwitching(modalProvider.id);
    setModalOpen(false);
    try {
      // Only keep the selected model if it belongs to the provider being switched to
      let model: string | null = activeId === 'codex' ? null : selectedModel ?? null;
      if (modalProvider.id === 'codex') model = codexModel || null;
      if (model && modalProvider.id === 'ollama' && !ollamaModels.some((m) => m.id === model)) model = null;
      if (model && modalProvider.id === 'openrouter' && !openRouterModels.some((m) => m.id === model)) model = null;
      await api.put('/llm/active', { providerId: modalProvider.id, selectedModel: model });
      await activeLLM.reload();
      await llmProviders.reload();
      setSelectedModel(model);
      window.dispatchEvent(new Event('wander-llm-changed'));
      push('ok', changingCodexModel ? 'Codex model saved' : `Global AI provider switched to ${modalProvider.name}`);
    } catch (e) {
      push('error', `Switch failed: ${(e as Error).message}`);
    } finally {
      setSwitching(null);
      setModalProvider(null);
    }
  };

  const saveConfig = async () => {
    try {
      const body: any = {};
      if (ollamaHostInput) body.ollamaHost = ollamaHostInput;
      if (apiBaseUrlInput) {
        body.openaiCompatible = { baseUrl: apiBaseUrlInput, apiKey: apiKeyInput || undefined, model: apiModelInput || '' };
      }
      if (apiModelInput) body.selectedModel = apiModelInput;
      if (defaultToFreeFirst !== undefined) body.defaultToFreeFirst = defaultToFreeFirst;
      await api.put('/llm/config', body);
      await activeLLM.reload();
      await llmProviders.reload();
      push('ok', 'Provider configuration saved');
      setConfigOpen(false);
    } catch (e) {
      push('error', `Save failed: ${(e as Error).message}`);
    }
  };

  return (
    <>
      <div style={{ paddingBlock: 24 }}>
        <h1 style={{ marginBottom: 16 }}>Settings</h1>
        <Tabs
          items={[
            { id: 'ai-provider', label: 'AI Provider' },
            { id: 'templates', label: 'Templates' },
            { id: 'jobs', label: 'Jobs' },
            { id: 'system', label: 'System' },
            { id: 'providers', label: 'Providers' },
            { id: 'languages', label: 'Languages' },
            { id: 'voices', label: 'Voices' },
          ]}
          value={tab}
          onChange={setTab}
        />

        {tab === 'ai-provider' && (
          <>
            <h2 style={{ marginBottom: 16 }}>AI Provider</h2>
            <p className="muted small" style={{ marginBottom: 24 }}>
              Choose which LLM provider powers research, script writing, and storyboards. Only the active provider is used — no automatic fallback.
            </p>

            {/* Provider cards */}
            <Card title="Available Providers" className="available-providers">
              <div className="provider-grid">
                {providers.filter((p) => p.id !== 'openrouter').map((p) => {
                  const active = isActive(p.id);
                  const ok = p.health?.ok ?? false;
                  const isOllama = p.id === 'ollama';
                  const isClaude = p.id === 'claude';
                  const isCodex = p.id === 'codex';
                  const isOpenAI = p.id === 'openai-compatible';
                  return (
                    <Card key={p.id} className={`provider-card${active ? ' provider-card-active' : ''}`}>
                      <div className="row gap wrap provider-card-header">
                        <div>
                          <div className="row gap wrap" style={{ alignItems: 'baseline' }}>
                            <strong style={{ fontSize: 15 }}>{p.name}</strong>
                            {active && <span style={{ color: 'var(--good)', fontWeight: 600, fontSize: 12 }}>● ACTIVE</span>}
                          </div>
                          <div className="muted small">{p.kind} · {p.terms.freeTier}</div>
                        </div>
                        <div>
                          <Pill tone={providerStatusColor(p)}>{isCodex && !p.health ? 'Not checked' : ok ? 'Available' : 'Unavailable'}</Pill>
                          {!ok && isOllama && ollamaStatus && (
                            <div className="muted small" style={{ marginTop: 4 }}>
                              {ollamaStatus.running ? 'Running' : 'Stopped'} · {ollamaStatus.installed ? 'Installed' : 'Not installed'}
                            </div>
                          )}
                        </div>
                      </div>

                      {isCodex && <p className="muted small">{p.health?.detail ?? 'Sign in from a terminal with codex login, then check status here.'}</p>}
                      {isCodex && active && <p className="muted small">Model · {activeLLM.data?.selectedModel ?? 'Codex default'}</p>}

                      {isClaude && !ok && (
                        <div style={{ marginTop: 8 }}>
                          <Btn small kind="primary" onClick={signInClaude} disabled={switching !== null}>
                            <Icon name="key" small /> Sign in to Claude
                          </Btn>
                        </div>
                      )}

                      {isOllama && !ollamaStatus?.installed && (
                        <div style={{ marginTop: 8 }}>
                          <Btn small kind="primary" onClick={installOllama} disabled={switching !== null}>
                            <Icon name="download" small /> Install Ollama
                          </Btn>
                        </div>
                      )}

                      <div className="row gap wrap provider-card-actions">
                        <Btn small
                          disabled={switching !== null || (active && !isCodex)}
                          onClick={() => switchProvider({ id: p.id, name: p.name })}
                        >
                          {switching === p.id ? 'Saving…' : active ? (isCodex ? 'Change model' : 'Active') : 'Use this Provider'}
                        </Btn>
                        {isOllama && ok && (
                          <div style={{ fontSize: 12 }}><Btn small onClick={loadOllamaModels}>
                            <Icon name="refresh" small />
                          </Btn></div>
                        )}
                        {isOpenAI && (
                          <div style={{ fontSize: 12 }}><Btn small kind="ghost" onClick={() => setConfigOpen(true)}>
                            Configure
                          </Btn></div>
                        )}
                        {isCodex && <Btn small kind="ghost" onClick={checkCodex} disabled={checkingCodex}>{checkingCodex ? 'Checking…' : 'Check status'}</Btn>}
                      </div>
                    </Card>
                  );
                })}
                {/* OpenRouter detailed card */}
                {(() => {
                  const activeOR = isActive('openrouter');
                  const hasNewKey = !!openRouterApiKey.trim();
                  const hasKey = openRouterKeySaved || hasNewKey;
                  const currentModel = activeLLM.data?.active === 'openrouter' ? activeLLM.data?.selectedModel : null;
                  return (
                    <Card className={`provider-card${activeOR ? ' provider-card-active' : ''}`}>
                      <div className="row gap wrap provider-card-header" style={{ marginBottom: 6 }}>
                        <div>
                          <div className="row gap wrap" style={{ alignItems: 'baseline' }}>
                            <strong style={{ fontSize: 15 }}>OpenRouter</strong>
                            {activeOR && <span style={{ color: 'var(--good)', fontWeight: 600, fontSize: 12 }}>● ACTIVE</span>}
                          </div>
                          <div className="muted small">openrouter · free models</div>
                        </div>
                        <div>
                          <Pill tone={hasKey ? 'good' : 'neutral'}>{hasKey ? 'Configured' : 'Needs key'}</Pill>
                          <div className="muted small" style={{ marginTop: 2 }}>{openRouterModels.length} free model{openRouterModels.length === 1 ? '' : 's'}</div>
                        </div>
                      </div>

                      {/* Step 1: API Key */}
                      <Field label="API key">
                        <input type="password" value={openRouterApiKey} onChange={(e) => setOpenRouterApiKey(e.target.value)} placeholder="sk-or-…" disabled={savingOpenRouter} />
                      </Field>

                      {/* Step 2: Fetch Models */}
                      {hasKey && (
                        <div className="row gap wrap" style={{ marginTop: 8, alignItems: 'center' }}>
                          <Btn small onClick={fetchOpenRouterModels} disabled={savingOpenRouter || fetchingOpenRouterModels}>
                            {fetchingOpenRouterModels ? 'Fetching…' : openRouterModels.length === 0 ? 'Fetch free models' : 'Refresh models'}
                          </Btn>
                          {openRouterModels.length > 0 && <span className="muted small">{openRouterModels.length} models available</span>}
                        </div>
                      )}

                      {/* Step 3: Model Selection & Status */}
                      {openRouterModels.length > 0 && (
                        <div style={{ marginTop: 12 }}>
                          {/* Current Selection Status */}
                          <div className="form" style={{ marginBottom: 12, padding: 10, background: 'rgba(0,0,0,0.02)', borderRadius: 6, border: '1px solid var(--muted)' }}>
                            <div className="row gap" style={{ alignItems: 'center', marginBottom: 6 }}>
                              <strong style={{ fontSize: 13 }}>Selected Model</strong>
                              {currentModel && activeOR && <Pill tone="good">ACTIVE</Pill>}
                            </div>
                            <div style={{ fontSize: 14, fontWeight: 500, fontFamily: 'monospace', color: currentModel ? 'var(--fg)' : 'var(--muted)' }}>
                              {currentModel ? currentModel : activeOR ? '(none selected)' : '— not active —'}
                            </div>
                            {!currentModel && activeOR && <div className="muted small" style={{ marginTop: 4 }}>No model selected for active provider. Choose one below.</div>}
                          </div>

                          {/* Model Picker */}
                          <Field label="Choose a model">
                            <select value={openRouterModelInput} onChange={(e) => setOpenRouterModelInput(e.target.value)} disabled={switching !== null}>
                              <option value="">— choose a model —</option>
                              {openRouterModels.map((m) => (
                                <option key={m.id} value={m.id}>{m.name}</option>
                              ))}
                            </select>
                          </Field>

                          {/* Actions for text model */}
                          <div className="row gap" style={{ marginTop: 8, flexWrap: 'wrap' }}>
                            {!activeOR && hasKey && openRouterModelInput && (
                              <Btn small kind="primary" disabled={switching !== null} onClick={() => selectOpenRouterModel(openRouterModelInput)}>
                                {switching === 'openrouter' ? 'Switching…' : 'Use this Provider'}
                              </Btn>
                            )}
                            {activeOR && hasKey && openRouterModelInput && openRouterModelInput !== currentModel && (
                              <Btn small kind="primary" disabled={switching !== null} onClick={() => selectOpenRouterModel(openRouterModelInput)}>
                                {switching === 'openrouter' ? 'Switching…' : 'Use this Provider'}
                              </Btn>
                            )}
                            {activeOR && hasKey && currentModel && (
                              <Btn small kind="ghost" disabled={switching !== null} onClick={() => setOpenRouterModelInput('')}>
                                Clear selection
                              </Btn>
                            )}
                            {!openRouterKeySaved && hasNewKey && (
                              <Btn small onClick={saveOpenRouterConfig} disabled={savingOpenRouter || !hasKey}>
                                {savingOpenRouter ? 'Saving…' : 'Save key'}
                              </Btn>
                            )}
                            {openRouterKeySaved && hasNewKey && (
                              <Btn small kind="ghost" onClick={updateOpenRouterKey} disabled={savingOpenRouter || !hasKey}>
                                {savingOpenRouter ? 'Updating…' : 'Update key'}
                              </Btn>
                            )}
                          </div>

                          {/* Step 4: Image Model Selection */}
                          {openRouterImageModels.length > 0 && (
                            <div style={{ marginTop: 12 }}>
                              {/* Current Image Model Status */}
                              <div className="form" style={{ marginBottom: 12, padding: 10, background: 'rgba(0,0,0,0.02)', borderRadius: 6, border: '1px solid var(--muted)' }}>
                                <div className="row gap" style={{ alignItems: 'center', marginBottom: 6 }}>
                                  <strong style={{ fontSize: 13 }}>Selected Image Model</strong>
                                  {openRouterImageModelInput && <Pill tone="good">SET</Pill>}
                                </div>
                                <div style={{ fontSize: 14, fontWeight: 500, fontFamily: 'monospace', color: openRouterImageModelInput ? 'var(--fg)' : 'var(--muted)' }}>
                                  {openRouterImageModelInput || '(none selected)'}
                                </div>
                              </div>

                              {/* Image Model Picker */}
                              <Field label="Choose an image model">
                                <select value={openRouterImageModelInput} onChange={(e) => setOpenRouterImageModelInput(e.target.value)} disabled={switching !== null}>
                                  <option value="">— choose an image model —</option>
                                  {openRouterImageModels.map((m) => (
                                    <option key={m.id} value={m.id}>{m.name}</option>
                                  ))}
                                </select>
                              </Field>

                              {/* Actions */}
                              <div className="row gap" style={{ marginTop: 8, flexWrap: 'wrap' }}>
                                {hasKey && openRouterImageModelInput && (
                                  <Btn small kind="primary" disabled={switching !== null} onClick={() => persistOpenRouterImageModel(openRouterImageModelInput)}>
                                    {switching === 'openrouter' ? 'Saving…' : 'Save image model'}
                                  </Btn>
                                )}
                                {openRouterImageModelInput && (
                                  <Btn small kind="ghost" disabled={switching !== null} onClick={() => setOpenRouterImageModelInput('')}>
                                    Clear selection
                                  </Btn>
                                )}
                              </div>
                            </div>
                          )}

                          {!hasKey && <span className="muted small" style={{ marginTop: 8, display: 'block' }}>Enter your API key above, then fetch models to choose one.</span>}
                        </div>
                      )}
                    </Card>
                  );
                })()}
              </div>

              {activeLLM.data?.active && (
                <div className="scene" style={{ marginTop: 16, border: '1px solid var(--muted)', borderRadius: 8, padding: 12 }}>
                  <div className="row gap" style={{ marginBottom: 8, alignItems: 'center' }}>
                    <strong style={{ fontSize: 15 }}>Video Production Models</strong>
                    <span className="muted small">Per-stage model overrides for Research, Script, Storyboard and Animation Direction</span>
                  </div>
                  <div className="form" style={{ marginTop: 8 }}>
                    {([['research', 'Research model'], ['script', 'Script model'], ['storyboard', 'Storyboard and artwork model'], ['direction', 'Animation Direction model']] as const).map(([stage, label]) => (
                      <Field key={stage} label={label} hint="Use the model ID from the active provider. Leave blank to use its selected model.">
                        <input value={videoModelsInput[stage]} onChange={(e) => setVideoModelsInput({ ...videoModelsInput, [stage]: e.target.value })} disabled={switching !== null} />
                      </Field>
                    ))}
                    <div className="row gap" style={{ marginTop: 8 }}>
                      <Btn small kind="primary" disabled={switching !== null} onClick={persistVideoModels}>
                        {switching !== null ? 'Saving…' : 'Save video models'}
                      </Btn>
                      {(videoModelsInput.research || videoModelsInput.script || videoModelsInput.storyboard) && (
                        <Btn small kind="ghost" disabled={switching !== null} onClick={() => setVideoModelsInput({ research: '', script: '', storyboard: '', direction: '' })}>
                          Clear all
                        </Btn>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {activeLLM.data?.active && (
                <div className="scene" style={{ marginTop: 16, border: '1px solid var(--muted)', borderRadius: 8, padding: 12 }}>
                  <div className="row gap" style={{ marginBottom: 8, alignItems: 'center' }}>
                    <strong style={{ fontSize: 15 }}>Workflow model &amp; reasoning defaults, and limits</strong>
                    <select aria-label="Limits for" value={limitStage} onChange={(e) => { setLimitStage(e.target.value as typeof limitStage); setDraftLimits({}); }}><option value="research">Research</option><option value="script">Script</option><option value="storyboard">Storyboard and artwork</option><option value="direction">Animation Direction</option><option value="motion">Motion correction</option><option value="animation">Animated artwork and motion</option></select>
                    <span className="muted small">Per project and stage. The work stops with a message when a limit is reached; it never switches provider.</span>
                  </div>
                  {assign && (
                    <div className="stack" aria-label="Workflow profile" style={{ marginBottom: 12 }}>
                      <div className="row gap wrap" role="radiogroup" aria-label="Optimization profile">
                        {assign.profiles.map((p) => (
                          <label key={p.id} className="row gap" title={p.summary}><input type="radio" name="ai-profile" checked={assign.profile === p.id} onChange={() => setProfile(p.id)} /> {p.label}</label>
                        ))}
                      </div>
                      <p className="muted small" style={{ margin: 0 }}>{assign.profiles.find((p) => p.id === assign.profile)?.summary}</p>
                      <div className="row gap wrap">
                        <Btn small onClick={() => setProfile(assign.profile, true)} title="Use the profile's effort for every stage (clears the per-stage effort settings)">Apply recommended defaults</Btn>
                        <Btn small kind="ghost" onClick={() => setProfile('balanced', true)} title="Back to Balanced with no per-stage effort settings">Restore recommended defaults</Btn>
                      </div>
                      <div style={{ overflowX: 'auto' }}>
                        <table className="table" aria-label="What each stage uses now">
                          <thead><tr><th>Stage</th><th>Model</th><th>Reasoning effort</th></tr></thead>
                          <tbody>
                            {assign.stages.map((r) => (
                              <tr key={r.stage}>
                                <td>{({ research: 'Research and fact-checking', script: 'Script writing', storyboard: 'Scene breakdown, storyboard and pictures', direction: 'Animation direction', motion: 'Motion correction', animation: 'Animated artwork and motion' } as Record<string, string>)[r.stage] ?? r.stage}</td>
                                <td>{r.model ?? 'provider default'} <span className="muted small">({r.model_source})</span></td>
                                <td>{r.reasoning ?? 'provider default'} <span className="muted small">({r.reasoning_source})</span></td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      {modelWarn.map((w) => <p key={w} className="small ss-warn" role="status" style={{ margin: 0 }}>{w}</p>)}
                      {assign.discovery && <p className="muted small" style={{ margin: 0 }}>{assign.discovery.note}</p>}
                      {assign.notes.map((n) => <p key={n} className="muted small" style={{ margin: 0 }}>{n}</p>)}
                    </div>
                  )}
                  <div className="form">
                    <Field label="Reasoning effort" hint="Sent only to providers that support it (Claude Code does). Blank uses the provider default.">
                      <select aria-label="Reasoning effort" value={shown.reasoning} onChange={(e) => setDirLimits({ ...shown, reasoning: e.target.value })}>
                        <option value="">Provider default</option>
                        {['low', 'medium', 'high', 'xhigh', 'max'].map((l) => <option key={l} value={l}>{l}</option>)}
                      </select>
                    </Field>
                    <Field label="Most AI requests per project" hint="Each request covers up to 4 scenes. Blank = no limit.">
                      <input aria-label="Most AI requests per project" inputMode="numeric" value={shown.calls} onChange={(e) => setDirLimits({ ...shown, calls: e.target.value })} />
                    </Field>
                    <Field label="Most AI seconds per project" hint="Total time the provider spent answering. Blank = no limit.">
                      <input aria-label="Most AI seconds per project" inputMode="numeric" value={shown.seconds} onChange={(e) => setDirLimits({ ...shown, seconds: e.target.value })} />
                    </Field>
                    <div className="row gap" style={{ marginTop: 8 }}><Btn small kind="primary" onClick={saveDirLimits}>Save limits</Btn></div>
                    {limitsMsg && <p className="muted small" role="status">{limitsMsg}</p>}
                    <h4 style={{ margin: '12px 0 4px' }}>Measured AI performance</h4>
                    {!bench?.measured.length ? <p className="muted small" style={{ margin: 0 }}>Nothing measured yet. Figures appear as AI work runs.</p> : (
                      <div style={{ overflowX: 'auto' }}>
                        <table className="table" aria-label="Measured AI performance">
                          <thead><tr><th>Stage</th><th>Setting</th><th>Requests</th><th>Succeeded</th><th>Median time</th><th>Tokens</th></tr></thead>
                          <tbody>{bench.measured.map((r, i) => (
                            <tr key={i}><td>{r.stage}</td><td>{r.provider}{r.model ? ` · ${r.model}` : ''}{r.reasoning ? ` · ${r.reasoning}` : ''}</td><td>{r.calls}</td><td>{Math.round(r.success_rate * 100)}%</td><td>{(r.duration_ms.median / 1000).toFixed(1)}s</td><td>{r.tokens.reported_calls ? `${r.tokens.input} in / ${r.tokens.output} out` : 'unavailable'}{r.tokens.unavailable_calls && r.tokens.reported_calls ? ` (${r.tokens.unavailable_calls} unreported)` : ''}</td></tr>
                          ))}</tbody>
                        </table>
                      </div>
                    )}
                    <div className="row gap wrap" style={{ marginTop: 6 }}>
                      <Btn small disabled={comparing} onClick={runCompare}>{comparing ? 'Comparing…' : 'Compare low and high effort…'}</Btn>
                      <span className="muted small">Optional. Runs the same small request at each setting and reports what happened; one run each is a sample, not a ranking.</span>
                    </div>
                    {compare && <ul className="te-findings">{compare.results.map((r, i) => <li key={i}><span className="grow">{r.reasoning ?? 'default'} effort{r.model ? ` · ${r.model}` : ''}: {(r.ms / 1000).toFixed(1)}s, {r.ok ? `${r.usable_scenes} usable scene plan(s)${r.first_pass ? ', usable first time' : ', needed repair or was partial'}` : `failed${r.error ? ' (' + r.error + ')' : ''}`}</span></li>)}</ul>}
                    {aiUsage && (
                      <p className="muted small" style={{ marginTop: 8 }}>
                        Usage so far: {aiUsage.summary.calls} request(s), {aiUsage.summary.failed} failed.{' '}
                        {aiUsage.summary.calls_without_tokens ? `${aiUsage.summary.calls_without_tokens} did not report token counts (shown as unavailable, not zero).` : `${aiUsage.summary.input_tokens + aiUsage.summary.output_tokens} tokens reported.`}
                        {aiUsage.summary.by_stage.length ? ' ' + aiUsage.summary.by_stage.map((g) => `${g.stage}: ${g.calls} via ${g.provider}${g.model ? ` (${g.model})` : ''}`).join('; ') : ''}
                      </p>
                    )}
                  </div>
                </div>
              )}

            </Card>

            {/* Fallback provider selection */}
            {providers.length > 1 && (
              <div className="form" style={{ marginTop: 16 }}>
                <Field label="Fallback provider (manual retry only)">
                  <select value={fallbackProviderId ?? ''} onChange={(e) => setFallbackProviderId(e.target.value || null)}>
                    <option value="">None</option>
                    {providers.map((p) => (
                      <option key={p.id} value={p.id}>{p.name}</option>
                    ))}
                  </select>
                  <span className="muted small">If the active provider fails, you can manually retry with the fallback. No automatic fallback is ever used.</span>
                </Field>
              </div>
            )}

            {/* Configuration panel */}
            <Card title="Provider Configuration">
              <Btn small onClick={() => setConfigOpen(!configOpen)}>
                {configOpen ? 'Hide' : 'Show'} configuration
              </Btn>
              {configOpen && (
                <div className="form" style={{ marginTop: 12 }}>
                  <Field label="Ollama host">
                    <input value={ollamaHostInput || 'http://localhost:11434'} onChange={(e) => setOllamaHostInput(e.target.value)} placeholder="http://localhost:11434" />
                    <span className="muted small">Ollama runs fully on your machine; no key or network needed.</span>
                  </Field>
                  <Field label="OpenAI-compatible base URL">
                    <input value={apiBaseUrlInput} onChange={(e) => setApiBaseUrlInput(e.target.value)} placeholder="https://api.example.com/v1" />
                    <span className="muted small">For Qwen, DeepSeek, Gemini, or any OpenAI-compatible endpoint you control.</span>
                  </Field>
                  <Field label="OpenAI-compatible API key">
                    <input type="password" value={apiKeyInput} onChange={(e) => setApiKeyInput(e.target.value)} placeholder="sk-…" />
                  </Field>
                  <Field label="OpenAI-compatible model override">
                    <input value={apiModelInput} onChange={(e) => setApiModelInput(e.target.value)} placeholder="qwen-2.5-coder-32b" />
                  </Field>
                  <div className="row gap" style={{ marginTop: 10 }}>
                    <Btn kind="ghost" onClick={() => setConfigOpen(false)}>Cancel</Btn>
                    <Btn onClick={saveConfig} disabled={savingOpenRouter}>Save</Btn>
                  </div>
                </div>
              )}
            </Card>

            {/* Warning banner when switching away from Claude */}
            {activeId && activeId !== 'claude' && providers.some((p: any) => p.id === 'claude') && (
              <div className="notice warn" style={{ marginTop: 12 }}>
                <strong>You are not using Claude.</strong> Script writing, research, and storyboard drawing use <strong>{providers.find((p) => p.id === activeId)?.name}</strong>. Your Claude plan is not touched. Switch back to Claude anytime in this panel.
              </div>
            )}
          </>
        )}

        {tab === 'templates' && (
          <>
            <div className="row gap" style={{ marginBottom: 16, alignItems: 'center', justifyContent: 'space-between' }}>
              <h2>Templates</h2>
              <Btn onClick={() => api.post('/templates/seed').then(() => { templates.reload(); push('ok', 'Default templates seeded'); })}>Seed defaults</Btn>
            </div>
            {templates.loading && <Loading />}
            {templates.error && <ErrorBox error={templates.error} />}
            {templates.data && templates.data.length === 0 && !templates.loading && (
              <Empty>
                <div style={{ textAlign: 'center' }}>No templates<div className="row gap" style={{ justifyContent: 'center', marginTop: 8 }}><Btn onClick={() => api.post('/templates/seed').then(() => templates.reload())}>Seed defaults</Btn></div></div>
              </Empty>
            )}
            {templates.data && templates.data.length > 0 && (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 12 }}>
                {templates.data.map((t: any) => (
                  <Card key={t.id} title={t.name} actions={<Btn small kind="ghost" onClick={() => api.del(`/templates/${t.id}`).then(() => { templates.reload(); push('ok', 'Template deleted'); })}>Delete</Btn>} className="card-full-height">
                    <div className="muted small" style={{ marginBottom: 8 }}>{t.id}</div>
                  </Card>
                ))}
              </div>
            )}
          </>
        )}

        {tab === 'jobs' && (
          <>
            <div className="row gap" style={{ marginBottom: 16, alignItems: 'center', justifyContent: 'space-between' }}>
              <h2>Jobs</h2>
              <div className="row gap">
                {allSel ? (
                  <Btn small kind="ghost" onClick={toggleAll}>Deselect all</Btn>
                ) : (
                  <Btn small kind="ghost" onClick={toggleAll} disabled={selectable.length === 0}>Select all</Btn>
                )}
                <Btn small kind="danger" onClick={deleteSelected} disabled={!sel.length}>Delete selected</Btn>
              </div>
            </div>
            {jobs.loading && <Loading />}
            {jobs.error && <ErrorBox error={jobs.error} />}
            {jobs.data && jobs.data.length === 0 && !jobs.loading && (
              <Empty>
                <div style={{ textAlign: 'center' }}>No jobs</div>
              </Empty>
            )}
            {jobs.data && jobs.data.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {jobs.data.map((j) => {
                  const usage = j.log?.filter(entry => entry.msg.startsWith('Token usage · ')) ?? [];
                  const createdAt = new Date(j.created_at);
                  return (
                    <Card key={j.id} title="" className="card-padded">
                      <div className="row gap wrap" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
                        <div className="row gap wrap" style={{ gap: 12, alignItems: 'center' }}>
                          <input type="checkbox" checked={sel.includes(j.id)} disabled={j.state === 'queued' || j.state === 'running' || j.waiting_for_exit} onChange={() => toggle(j.id)} />
                          <strong>{j.kind.replace(/_/g, ' ')}</strong>
                          <span className="muted small">{j.id.slice(0, 12)}…</span>
                          <Pill tone={j.state === 'succeeded' ? 'good' : j.state === 'failed' ? 'bad' : j.state === 'running' ? 'warn' : 'neutral'}>{j.state}</Pill>
                          {Number.isFinite(createdAt.getTime()) ? (
                            <time className="muted small" dateTime={j.created_at}>{createdAt.toLocaleString()}</time>
                          ) : <span className="muted small">Date unavailable</span>}
                        </div>
                        {j.state === 'failed' && j.error?.message && <span className="muted small">{j.error.message}</span>}
                        {j.waiting_for_exit && <p className="notice warn">Waiting for the active operation to exit. The next heavy job will wait.</p>}
                        {usage.length > 0 && <details><summary>Reported token usage</summary><ul>{usage.map((entry, i) => <li key={i}>{entry.msg.slice('Token usage · '.length)}</li>)}</ul></details>}
                        {j.error?.recovery && <p className="muted small">{j.error.recovery}</p>}
                        <div className="row gap wrap">
                          {(j.state === 'queued' || j.state === 'running') && <Btn small onClick={async () => { await api.post(`/jobs/${j.id}/cancel`); jobs.reload(); }}>Cancel</Btn>}
                          {['failed', 'cancelled'].includes(j.state) && !j.waiting_for_exit && !j.superseded_by && j.kind !== 'animated_svg_generate' && <Btn small onClick={async () => { await api.post(`/jobs/${j.id}/retry`); jobs.reload(); }}>Resume saved stages</Btn>}
                          {j.kind === 'animated_svg_generate' && ['failed', 'cancelled'].includes(j.state) && <span className="hint">Resume from this scene in Storyboard to confirm the provider and references.</span>}
                        </div>
                        {!!j.checkpoints?.length && <details><summary>{j.checkpoints.filter((s: any) => s.state === 'complete').length} saved stage(s)</summary>
                          {j.checkpoints.map((s: any) => <div key={s.stage} className="row gap wrap"><code>{s.stage}</code><span>{s.state}</span>
                            {['failed', 'cancelled'].includes(j.state) && !j.waiting_for_exit && !j.superseded_by && j.kind !== 'animated_svg_generate' && <Btn small onClick={async () => {
                              if (!confirm('Repair this stage and all following stages? Earlier saved stages will be kept.')) return;
                              await api.post(`/jobs/${j.id}/retry`, {fromStage:s.stage}); jobs.reload();
                            }}>Repair from here</Btn>}
                          </div>)}
                        </details>}

                      </div>
                    </Card>
                  );
                })}
              </div>
            )}
          </>
        )}

        {tab === 'system' && (
          <>
            <h2 style={{ marginBottom: 16 }}>System</h2>
            <Card title="Preflight">
              {pf.loading && <Loading />}
              {pf.error && <ErrorBox error={pf.error} />}
              {pf.data && (
                <div className="form">
                  <div className="row gap" style={{ marginBottom: 8, alignItems: 'center' }}>
                    <strong>FFmpeg</strong>
                    <Pill tone={pf.data.ffmpeg ? 'good' : 'bad'}>{pf.data.ffmpeg ? 'Found' : 'Missing'}</Pill>
                    {pf.data.ffmpeg && <span className="muted small">{pf.data.ffmpegVersion}</span>}
                  </div>
                  <div className="row gap" style={{ marginBottom: 8, alignItems: 'center' }}>
                    <strong>libass</strong>
                    <Pill tone={pf.data.libass ? 'good' : 'bad'}>{pf.data.libass ? 'Found' : 'Missing'}</Pill>
                  </div>
                  <div className="row gap" style={{ marginBottom: 8, alignItems: 'center' }}>
                    <strong>Fonts dir</strong>
                    <Pill tone={pf.data.fontsDir ? 'good' : 'bad'}>{pf.data.fontsDir ? 'Found' : 'Missing'}</Pill>
                    {pf.data.fontsDir && <span className="muted small">{pf.data.fontsCount} fonts</span>}
                  </div>
                  <div className="row gap" style={{ alignItems: 'center' }}>
                    <strong>Writable root</strong>
                    <Pill tone={pf.data.writableRoot ? 'good' : 'bad'}>{pf.data.writableRoot ? 'Yes' : 'No'}</Pill>
                  </div>
                </div>
              )}
            </Card>

            <Card title="Cache" className="card-margin-top">
              {cache.loading && <Loading />}
              {cache.error && <ErrorBox error={cache.error} />}
              {cache.data && (
                <div className="form">
                  <p className="muted small" style={{ margin: 0 }}>Rebuildable renders, mixes and previews. Removing them only costs re-render time; your projects and approved assets are never touched.</p>
                  <div className="row gap" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
                    <strong>Total size</strong>
                    <span>{fmtBytes(cache.data.total_bytes ?? 0)}</span>
                  </div>
                  {(cache.data.dirs ?? []).map((d: { name: string; files: number; bytes: number }) => (
                    <div key={d.name} className="row gap small muted" style={{ justifyContent: 'space-between' }}><span>{d.name}</span><span>{d.files} file{d.files === 1 ? '' : 's'} · {fmtBytes(d.bytes)}</span></div>
                  ))}
                  <Field label="Keep the cache under (MB)" hint="Blank means no limit. Oldest files go first; files from the last 15 minutes and anything being written are never removed, and nothing is removed while a render runs.">
                    <input aria-label="Cache limit in MB" inputMode="numeric" defaultValue={cache.data.limit_bytes ? Math.round(cache.data.limit_bytes / 1048576) : ''} key={String(cache.data.limit_bytes)}
                      onBlur={(e) => { const v = e.target.value.trim(); api.put('/cache/limit', { max_mb: v === '' ? null : Number(v) }).then(() => { cache.reload(); push('ok', v === '' ? 'Cache limit removed' : 'Cache limit saved'); }).catch((err) => push('error', err instanceof Error ? err.message : 'Could not save')); }} />
                  </Field>
                  {cache.data.busy && <p className="small muted" role="status" style={{ margin: 0 }}>A render is running, so clearing is paused.</p>}
                  <Btn small kind="danger" disabled={!!cache.data.busy} onClick={() => api.post('/cache/prune', { max_bytes: 0 }).then((r: any) => { cache.reload(); push('ok', r?.skipped ? String(r.skipped) : `Freed ${fmtBytes(r?.freed_bytes ?? 0)}`); })}>Clear cache</Btn>
                </div>
              )}
            </Card>

            <JobsSettingsCard />

            <Card title="Disk" className="card-margin-top">
              {pf.data && (
                <div className="form">
                  <div className="row gap" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
                    <strong>Free space</strong>
                    <span>{pf.data.diskFreeGb?.toFixed(1) ?? '?'} GB</span>
                  </div>
                  <div className="row gap" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
                    <strong>Total space</strong>
                    <span>{pf.data.diskTotalGb?.toFixed(1) ?? '?'} GB</span>
                  </div>
                </div>
              )}
            </Card>
          </>
        )}

        {tab === 'providers' && (
          <>
            <h2 style={{ marginBottom: 16 }}>Media Providers</h2>
            <Card title="Image-to-Video Providers">
              {i2v.loading && <Loading />}
              {i2v.error && <ErrorBox error={i2v.error} />}
              {i2v.data && i2v.data.length === 0 && !i2v.loading && (
              <Empty>
                <div style={{ textAlign: 'center' }}>No providers</div>
              </Empty>
            )}
              {i2v.data && i2v.data.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {i2v.data.map((p: any) => (
                    <Card key={p.id} title={p.name} className="card-padded">
                      <div className="muted small" style={{ marginBottom: 8 }}>{p.kind} · {p.id}</div>
                    </Card>
                  ))}
                </div>
              )}
            </Card>

            <Card title="Stock Media Providers" className="card-margin-top">
              {stock.loading && <Loading />}
              {stock.error && <ErrorBox error={stock.error} />}
              {stock.data && stock.data.length === 0 && !stock.loading && (
              <Empty>
                <div style={{ textAlign: 'center' }}>No providers</div>
              </Empty>
            )}
              {stock.data && stock.data.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {stock.data.map((p: any) => (
                    <Card key={p.id} title={p.name} className="card-padded">
                      <div className="muted small" style={{ marginBottom: 8 }}>{p.kind} · {p.id}</div>
                    </Card>
                  ))}
                </div>
              )}
            </Card>
          </>
        )}

        {tab === 'languages' && (
          <>
            <div className="row gap" style={{ marginBottom: 16, alignItems: 'center', justifyContent: 'space-between' }}>
              <h2>Languages</h2>
              <Btn onClick={() => api.post('/locales/seed').then(() => { locales.reload(); push('ok', 'Default locales seeded'); })}>Seed defaults</Btn>
            </div>
            {locales.loading && <Loading />}
            {locales.error && <ErrorBox error={locales.error} />}
            {locales.data && locales.data.length === 0 && !locales.loading && (
              <Empty>
                <div style={{ textAlign: 'center' }}>No locales<div className="row gap" style={{ justifyContent: 'center', marginTop: 8 }}><Btn onClick={() => api.post('/locales/seed').then(() => locales.reload())}>Seed defaults</Btn></div></div>
              </Empty>
            )}
            {locales.data && locales.data.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {locales.data.map((l: any) => (
                  <Card key={l.id} title={l.name} className="card-padded">
                    <div className="row gap" style={{ alignItems: 'center', marginBottom: 8 }}>
                      <span className="muted small">{l.bcp47}</span>
                      <Pill tone="neutral">{l.defaultWpm} wpm</Pill>
                    </div>
                    <div className="row gap" style={{ justifyContent: 'flex-end' }}>
                      <Btn small kind="ghost" onClick={() => api.put(`/locales/${l.id}`, { default_wpm: l.default_wpm }).then(() => { locales.reload(); push('ok', 'Locale updated'); })}>Update</Btn>
                    </div>
                  </Card>
                ))}
              </div>
            )}
          </>
        )}

        {tab === 'voices' && (
          <>
            <h2 style={{ marginBottom: 16 }}>TTS Voices</h2>
            {tts.loading && <Loading />}
            {tts.error && <ErrorBox error={tts.error} />}
            {tts.data && tts.data.length === 0 && !tts.loading && (
              <Empty>
                <div style={{ textAlign: 'center' }}>No providers</div>
              </Empty>
            )}
            {tts.data && tts.data.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                {tts.data.map((p: any) => (
                  <Card key={p.id} title={p.name} className="card-padded">
                    {p.voices && p.voices.length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        {p.voices.map((v: any) => (
                          <div key={v.id} className="scene" style={{ padding: 8, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                            <div className="row gap" style={{ gap: 12, alignItems: 'center' }}>
                              <strong>{v.name}</strong>
                              <span className="muted small">{v.gender ?? ''} {v.locale ?? ''}</span>
                            </div>
                            <div className="row gap">
                              <Btn small kind="ghost" onClick={() => api.post(`/tts/test`, { provider: p.id, voice: v.id, text: 'Hello, this is a test.' }).then(() => push('ok', 'Test sent'))}>Test</Btn>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </Card>
                ))}
              </div>
            )}
          </>
        )}
      </div>

      {tab === 'ai-provider' && modalOpen && (
        <Modal title={codexPickerOpen ? 'Choose a Codex model' : `Switch AI provider to ${modalProvider?.name}`} onClose={() => { setModalOpen(false); setModalProvider(null); }}>
          {codexPickerOpen ? (
            <>
              <Field label="Model">
                <select value={codexModel} onChange={(e) => setCodexModel(e.target.value)} disabled={codexModels.loading}>
                  <option value="">Codex default</option>
                  {codexModel && !codexModels.data?.some((model) => model.id === codexModel) && <option value={codexModel}>{codexModel}</option>}
                  {codexModels.data?.map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}
                </select>
              </Field>
              {codexModels.loading && <Loading what="Loading Codex models" />}
              {codexModels.error && <ErrorBox error={codexModels.error} retry={codexModels.reload} />}
            </>
          ) : (
            <p className="muted small" style={{ marginTop: 0 }}>
              This will change the global provider used for Research, Script, and Storyboard.
            </p>
          )}
          <div className="row gap" style={{ marginTop: 16, justifyContent: 'flex-end' }}>
            <Btn kind="ghost" onClick={() => { setModalOpen(false); setModalProvider(null); }}>Cancel</Btn>
            <Btn kind="primary" onClick={confirmSwitch} disabled={switching !== null}>
              {switching ? 'Saving…' : codexPickerOpen && activeId === 'codex' ? 'Save model' : 'Use this Provider'}
            </Btn>
          </div>
        </Modal>
      )}
    </>
  );
}
