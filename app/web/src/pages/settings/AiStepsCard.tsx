import { useEffect, useMemo, useState } from 'react';
import { api } from '../../api';
import { Btn, Card, AiIcon } from '../../ui';
import { AiAdvanced } from './AiAdvanced';
import { ask } from '../../ask';

const STEPS: { id: string; label: string; what: string }[] = [
  { id: 'research', label: 'Research', what: 'Finding and fact-checking topics' },
  { id: 'script', label: 'Script', what: 'Writing and adapting the narration' },
  { id: 'storyboard', label: 'Storyboard and pictures', what: 'Scene breakdown and still artwork' },
  { id: 'direction', label: 'Animation direction', what: 'Camera, characters and the plan for each scene' },
  { id: 'motion', label: 'Motion correction', what: 'Fixing animated motion on request' },
  { id: 'animation', label: 'Animated artwork', what: 'Drawing artwork and motion' },
];
// Claude Code gives the app no model list it can read, so these are suggestions kept by hand (aliases Claude Code accepts, and the current
// model ids); "Other" lets anything else be typed. Nothing here is verified against the account until a job runs.
const CLAUDE_SUGGESTIONS: { id: string; name: string }[] = [
  { id: 'opus', name: 'Opus (latest alias)' },
  { id: 'sonnet', name: 'Sonnet (latest alias)' },
  { id: 'haiku', name: 'Haiku (latest alias)' },
  { id: 'claude-fable-5-2', name: 'Fable 5.2' },
  { id: 'claude-opus-5-5', name: 'Opus 5.5' },
  { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5' },
  { id: 'claude-haiku-5-5', name: 'Haiku 5.5' },
];
const OTHER = '__other__';
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

interface Row { model: string; reasoning: string; calls: string; seconds: string }
interface Config { videoModels?: Record<string, string>; aiBudgets?: Record<string, { max_calls?: number; max_seconds?: number } | null>; aiReasoning?: Record<string, string | null> }
interface Assign { profile: string; profiles: { id: string; label: string; summary: string }[]; stages: { stage: string; model: string | null; model_source: string; reasoning: string | null; reasoning_source: string }[]; notes: string[]; discovery?: { note: string } }
interface Bench { measured: { stage: string; provider: string; model: string | null; reasoning: string | null; calls: number; failed: number; success_rate: number; duration_ms: { median: number }; tokens: { reported_calls: number; unavailable_calls: number; input: number | null; output: number | null } }[] }
interface Compare { results: { reasoning: string | null; model: string | null; ms: number; ok: boolean; usable_scenes: number; first_pass: boolean; error: string | null }[]; note: string }
interface Usage { summary: { calls: number; failed: number; calls_without_tokens: number; by_stage: { stage: string; provider: string; model: string | null; calls: number; failed: number }[] } }

const fromConfig = (c: Config): Record<string, Row> => Object.fromEntries(STEPS.map((s) => [s.id, {
  model: c.videoModels?.[s.id] ?? '',
  reasoning: c.aiReasoning?.[s.id] ?? '',
  calls: String(c.aiBudgets?.[s.id]?.max_calls ?? ''),
  seconds: String(c.aiBudgets?.[s.id]?.max_seconds ?? ''),
}]));

/**
 * One place for how each step of a video uses AI: the optimisation profile, then per step the model, reasoning effort and limits,
 * saved together. Measured performance and the effort comparison sit in a collapsed section. Nothing here switches provider.
 */
export function AiStepsCard({ active }: { active: string | undefined }) {
  const [saved, setSaved] = useState<Record<string, Row> | null>(null);
  const [draft, setDraft] = useState<Record<string, Row>>({});
  const [assign, setAssign] = useState<Assign | null>(null);
  const [warn, setWarn] = useState<string[]>([]);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [bench, setBench] = useState<Bench | null>(null);
  const [usage, setUsage] = useState<Usage | null>(null);
  const [compare, setCompare] = useState<Compare | null>(null);
  const [comparing, setComparing] = useState(false);
  // The active provider's own model list, when it has one (Ollama: installed models, OpenRouter: free models, Codex). Claude Code has none, so that case stays a text box.
  const [models, setModels] = useState<{ id: string; name: string }[] | null>(null);
  const [typing, setTyping] = useState<Set<string>>(new Set()); // steps whose model is being typed instead of picked
  useEffect(() => {
    setModels(null);
    if (active && active !== 'claude') api.get<{ id: string; name: string }[]>(`/llm/providers/${active}/models`).then((m) => setModels(m.length ? m : null)).catch(() => setModels(null));
  }, [active]);

  const loadConfig = async () => {
    const c = await api.get<Config>('/llm/config');
    const rows = fromConfig(c);
    setSaved(rows); setDraft(rows);
  };
  const loadAssign = () => {
    api.get<Assign>('/ai/assignments').then(setAssign).catch(() => {});
    api.get<{ stages: { warning: string | null }[] }>('/ai/assignments/check').then((c) => setWarn(c.stages.flatMap((x) => (x.warning ? [x.warning] : [])))).catch(() => {});
  };
  useEffect(() => { if (active) { loadConfig().catch(() => {}); loadAssign(); api.get<Usage>('/ai/usage').then(setUsage).catch(() => {}); } }, [active]);
  // The header can switch the profile too. Only what is in effect is reloaded, so unsaved edits in the table are kept.
  useEffect(() => {
    if (!active) return;
    window.addEventListener('wander-llm-changed', loadAssign);
    return () => window.removeEventListener('wander-llm-changed', loadAssign);
  }, [active]);
  useEffect(() => { if (active) api.get<Bench>('/ai/benchmark').then(setBench).catch(() => {}); }, [active, comparing]);

  const dirty = useMemo(() => !!saved && STEPS.some((s) => (['model', 'reasoning', 'calls', 'seconds'] as const).some((k) => (draft[s.id]?.[k] ?? '').trim() !== saved[s.id][k])), [draft, saved]);
  const set = (id: string, k: keyof Row, v: string) => setDraft((d) => ({ ...d, [id]: { ...d[id], [k]: v } }));

  const save = async () => {
    setMsg(null);
    const num = (v: string) => (v.trim() === '' ? null : Number(v));
    const aiBudgets: Record<string, unknown> = {};
    for (const s of STEPS) {
      const calls = num(draft[s.id].calls), seconds = num(draft[s.id].seconds);
      if ([calls, seconds].some((n) => n !== null && (!Number.isInteger(n) || n < 1))) { setMsg({ kind: 'error', text: `${s.label}: limits must be whole numbers of at least 1, or blank for no limit.` }); return; }
      aiBudgets[s.id] = calls === null && seconds === null ? null : { ...(calls !== null ? { max_calls: calls } : {}), ...(seconds !== null ? { max_seconds: seconds } : {}) };
    }
    setSaving(true);
    try {
      await api.put('/llm/config', {
        videoModels: Object.fromEntries(STEPS.map((s) => [s.id, draft[s.id].model.trim()])),
        aiReasoning: Object.fromEntries(STEPS.map((s) => [s.id, draft[s.id].reasoning || null])),
        aiBudgets,
      });
      await loadConfig(); loadAssign();
      window.dispatchEvent(new Event('wander-llm-changed'));
      setMsg({ kind: 'ok', text: 'Saved. New drafts use these settings; a draft already waiting keeps what it was queued with and must be started again.' });
    } catch (e) { setMsg({ kind: 'error', text: e instanceof Error ? e.message : 'Could not save' }); } finally { setSaving(false); }
  };

  const setProfile = async (profile: string, clearEfforts = false) => {
    setMsg(null);
    try {
      await api.put('/llm/config', { aiProfile: profile, ...(clearEfforts ? { aiReasoning: Object.fromEntries(STEPS.map((s) => [s.id, null])) } : {}) });
      await loadConfig(); loadAssign();
      window.dispatchEvent(new Event('wander-llm-changed'));
      setMsg({ kind: 'ok', text: clearEfforts ? 'Applied the profile and cleared the per-step effort settings.' : 'Profile saved.' });
    } catch (e) { setMsg({ kind: 'error', text: e instanceof Error ? e.message : 'Could not save' }); }
  };

  const runCompare = async () => {
    if (!await ask({ title: 'Compare effort levels?', confirm: 'Run comparison', ai: true, message: 'Send the same small planning request (two short scenes) to the selected provider twice, once at low and once at high reasoning effort?\n\nIf the provider is Claude Code this uses your Claude plan. Nothing else is sent.' })) return;
    setComparing(true); setCompare(null);
    try { setCompare(await api.post('/ai/compare', { confirm: true, candidates: [{ reasoning: 'low' }, { reasoning: 'high' }] })); } catch (e) { setMsg({ kind: 'error', text: e instanceof Error ? e.message : 'The comparison failed' }); } finally { setComparing(false); }
  };

  if (!active) {
    return (
      <Card title="AI for each step" className="ai-steps-card">
        <p className="muted small" style={{ margin: 0 }}>Choose a provider above first. Then you can set a model, reasoning effort and limits for each step of a video.</p>
      </Card>
    );
  }
  const list = models ?? (active === 'claude' ? CLAUDE_SUGGESTIONS : null);
  const now = (id: string) => assign?.stages.find((x) => x.stage === id);
  const stepName = (id: string) => STEPS.find((s) => s.id === id)?.label ?? id;
  return (
    <Card title="AI for each step" className="ai-steps-card">
      <p className="muted small" style={{ marginTop: 0 }}>
        Each step of a video can use its own model, reasoning effort and limits. Blank means automatic. Limits are per project; the work stops with a message when one is reached and never switches provider.{active === 'claude' && ' The Claude model list is a set of suggestions kept by hand, not checked against your account.'}
      </p>

      {assign && (
        <div className="stack" style={{ marginBottom: 12 }}>
          <div className="row gap wrap" role="radiogroup" aria-label="Optimization profile">
            {assign.profiles.map((p) => (
              <label key={p.id} className="ai-profile" title={p.summary}>
                <input type="radio" name="ai-profile" checked={assign.profile === p.id} onChange={() => setProfile(p.id)} /> {p.label}
              </label>
            ))}
          </div>
          <p className="muted small" style={{ margin: 0 }}>{assign.profiles.find((p) => p.id === assign.profile)?.summary}</p>
          <div className="row gap wrap">
            <Btn small onClick={() => setProfile(assign.profile, true)} title="Use the profile's effort for every step (clears the per-step effort settings)">Apply recommended defaults</Btn>
            <Btn small kind="ghost" onClick={() => setProfile('balanced', true)} title="Back to Balanced with no per-step effort settings">Restore Balanced</Btn>
          </div>
        </div>
      )}

      <div className="ai-steps" role="group" aria-label="Model, effort and limits for each step">
        <div className="ai-step ai-step-head" aria-hidden="true"><span>Step</span><span>Model</span><span>Reasoning effort</span><span>Max requests</span><span>Max seconds</span></div>
        {STEPS.map((s) => {
          const n = now(s.id);
          const d = draft[s.id] ?? { model: '', reasoning: '', calls: '', seconds: '' };
          return (
            <div className="ai-step" key={s.id}>
              <div>
                <strong>{s.label}</strong>
                <div className="muted small">{s.what}</div>
              </div>
              <label>
                <span className="ai-lab">Model</span>
                {list && !typing.has(s.id) ? (
                  <select aria-label={`${s.label} model`} value={d.model} onChange={(e) => { if (e.target.value === OTHER) setTyping((t) => new Set(t).add(s.id)); else set(s.id, 'model', e.target.value); }}>
                    <option value="">Provider default{n?.model ? ` (${n.model})` : ''}</option>
                    {d.model && !list.some((m) => m.id === d.model) && <option value={d.model}>{d.model} (not in the list)</option>}
                    {list.map((m) => <option key={m.id} value={m.id}>{m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id}</option>)}
                    {active === 'claude' && <option value={OTHER}>Other (type a name)…</option>}
                  </select>
                ) : (
                  <input aria-label={`${s.label} model`} value={d.model} placeholder={n?.model ?? 'Provider default'} onChange={(e) => set(s.id, 'model', e.target.value)} />
                )}
                {n && n.model_source !== 'provider default' && <span className="muted small">Now: {n.model} ({n.model_source})</span>}
              </label>
              <label>
                <span className="ai-lab">Reasoning effort</span>
                <select aria-label={`${s.label} reasoning effort`} value={d.reasoning} onChange={(e) => set(s.id, 'reasoning', e.target.value)}>
                  <option value="">Automatic{n?.reasoning && !d.reasoning ? ` (${n.reasoning})` : ''}</option>
                  {EFFORTS.map((l) => <option key={l} value={l}>{l}</option>)}
                </select>
                {n && n.reasoning_source !== 'provider default' && <span className="muted small">From the {n.reasoning_source}</span>}
              </label>
              <label>
                <span className="ai-lab">Max requests</span>
                <input aria-label={`${s.label} most AI requests per project`} inputMode="numeric" placeholder="No limit" value={d.calls} onChange={(e) => set(s.id, 'calls', e.target.value)} />
              </label>
              <label>
                <span className="ai-lab">Max seconds</span>
                <input aria-label={`${s.label} most AI seconds per project`} inputMode="numeric" placeholder="No limit" value={d.seconds} onChange={(e) => set(s.id, 'seconds', e.target.value)} />
              </label>
            </div>
          );
        })}
      </div>
      {warn.map((w) => <p key={w} className="small ss-warn" role="status" style={{ margin: '8px 0 0' }}>{w}</p>)}
      {assign?.discovery && <p className="muted small" style={{ margin: '8px 0 0' }}>{assign.discovery.note}</p>}
      {assign?.notes.map((x) => <p key={x} className="muted small" style={{ margin: '4px 0 0' }}>{x}</p>)}

      <div className="row gap" style={{ marginTop: 12, alignItems: 'center' }}>
        <Btn kind="primary" disabled={!dirty || saving} onClick={save}>{saving ? 'Saving…' : 'Save changes'}</Btn>
        {dirty && <Btn kind="ghost" onClick={() => { if (saved) setDraft(saved); }}>Discard</Btn>}
        {dirty && <span className="muted small">Unsaved changes</span>}
      </div>
      {msg && <p className={`small ${msg.kind === 'error' ? 'ss-warn' : 'muted'}`} role={msg.kind === 'error' ? 'alert' : 'status'} style={{ margin: '8px 0 0' }}>{msg.text}</p>}

      <details style={{ marginTop: 16 }}>
        <summary style={{ cursor: 'pointer', fontWeight: 600 }}>Measured performance and effort comparison</summary>
        {!bench?.measured.length ? <p className="muted small">Nothing measured yet. Figures appear as AI work runs.</p> : (
          <div style={{ overflowX: 'auto' }}>
            <table className="table" aria-label="Measured AI performance">
              <thead><tr><th>Step</th><th>Setting</th><th>Requests</th><th>Succeeded</th><th>Median time</th><th>Tokens</th></tr></thead>
              <tbody>{bench.measured.map((r, i) => (
                <tr key={i}><td>{stepName(r.stage)}</td><td>{r.provider}{r.model ? ` · ${r.model}` : ''}{r.reasoning ? ` · ${r.reasoning}` : ''}</td><td>{r.calls}</td><td>{Math.round(r.success_rate * 100)}%</td><td>{(r.duration_ms.median / 1000).toFixed(1)} s</td><td>{r.tokens.reported_calls ? `${r.tokens.input ?? '?'} in / ${r.tokens.output ?? '?'} out` : 'unavailable'}</td></tr>
              ))}</tbody>
            </table>
          </div>
        )}
        <div className="row gap wrap" style={{ marginTop: 8, alignItems: 'center' }}>
          <Btn small disabled={comparing} onClick={runCompare}><AiIcon /> {comparing ? 'Comparing…' : 'Compare low and high effort…'}</Btn>
          <span className="muted small">Optional. Runs the same small request at each setting and reports what happened; one run each is a sample, not a verdict.</span>
        </div>
        {compare && (
          <ul className="te-findings">
            {compare.results.map((r, i) => <li key={i}><span className="grow">{r.reasoning ?? 'default'} effort: {r.ok ? `${r.usable_scenes} usable scene(s)${r.first_pass ? ' on the first try' : ' after a repair'}` : `failed (${r.error ?? 'unknown'})`} in {(r.ms / 1000).toFixed(1)} s</span></li>)}
          </ul>
        )}
        {compare && <p className="muted small">{compare.note}</p>}
        {usage && (
          <p className="muted small">
            Usage so far: {usage.summary.calls} request(s), {usage.summary.failed} failed.
            {usage.summary.calls_without_tokens ? ` ${usage.summary.calls_without_tokens} did not report token counts (shown as unavailable, not zero).` : ''}
            {usage.summary.by_stage.length ? ' ' + usage.summary.by_stage.map((g) => `${stepName(g.stage)}: ${g.calls} via ${g.provider}${g.model ? ` · ${g.model}` : ''}`).join('; ') : ''}
          </p>
        )}
      </details>

      <AiAdvanced provider={active} onRecommend={(rows) => setDraft((d) => Object.fromEntries(Object.entries(d).map(([id, row]) => [id, { ...row, ...rows[id] }])))} />
    </Card>
  );
}
