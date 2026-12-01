import { useEffect, useState } from 'react';
import { api } from '../../api';
import { Btn, Field, AiIcon } from '../../ui';
import { ask } from '../../ask';

interface Assignment { model?: string; reasoning?: string }
interface Policy { profile: string; global: Assignment; stages: Record<string, Assignment>; cache: boolean; maxRequests: number | null; maxReportedTokens: number | null; maxCostUsd: number | null; adaptive: boolean; allowAIRepair: boolean }
interface ProviderSettings { active: string; profiles: Record<string, Policy> }
interface Workflow { settings: { version: 1; providers: Record<string, ProviderSettings> }; stages: Record<string, string> }
interface Sample { provider: string; stage: string; model: string; reasoning: string | null }

const SWITCHES = [
  ['cache', 'Reuse the saved answer when the exact same request is made again'],
  ['adaptive', 'Skip the optional animation pre-refinement pass unless it is selected'],
  ['allowAIRepair', 'Let AI repair broken artwork syntax when the local repair fails (uses more of your plan or quota)'],
] as const;
const LIMITS = [
  ['maxRequests', 'Most requests per day'],
  ['maxReportedTokens', 'Most reported tokens per day'],
  ['maxCostUsd', 'Most reported cost per day (USD)'],
] as const;
// Where a measured sample from the request ledger goes among the six steps.
const STEP_OF: Record<string, string> = { research: 'research', script: 'script', artwork: 'storyboard', visualDirection: 'direction', motionCorrection: 'motion', animation: 'animation' };

const blank = (profile: string): Policy => ({ profile, global: {}, stages: {}, cache: profile === 'economy', maxRequests: null, maxReportedTokens: null, maxCostUsd: null, adaptive: profile === 'economy', allowAIRepair: false });
const chosen = (a: Assignment | undefined) => [a?.model, a?.reasoning === 'default' ? '' : a?.reasoning].filter(Boolean).join(' · ');

type Draft = Pick<Policy, 'cache' | 'adaptive' | 'allowAIRepair'> & Record<(typeof LIMITS)[number][0], string>;
const toDraft = (p: Policy): Draft => ({ cache: p.cache, adaptive: p.adaptive, allowAIRepair: p.allowAIRepair, maxRequests: String(p.maxRequests ?? ''), maxReportedTokens: String(p.maxReportedTokens ?? ''), maxCostUsd: String(p.maxCostUsd ?? '') });

/**
 * The provider-wide options of the "AI for each step" card: reuse, repair, daily limits and the model comparison. Models and effort are
 * chosen in the step table only. Choices saved on the earlier workflow screen still apply on the server, so they are listed here until removed.
 */
export function AiAdvanced({ provider, onRecommend }: {
  provider: string;
  onRecommend: (rows: Record<string, { model: string; reasoning: string }>) => void;
}) {
  const [data, setData] = useState<Workflow | null>(null);
  const [models, setModels] = useState<{ id: string; name: string }[] | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [prompt, setPrompt] = useState('');
  const [rubric, setRubric] = useState('');
  const [kind, setKind] = useState('still');
  const [choices, setChoices] = useState<string[]>([]);
  const [result, setResult] = useState<{ results: { model: string; requestId?: string }[] } | null>(null);

  const policyIn = (w: Workflow) => {
    const entry = w.settings.providers[provider];
    const name = entry?.active ?? 'balanced';
    return entry?.profiles[name] ?? blank(name);
  };
  const load = async () => {
    const w = await api.get<Workflow>('/llm/workflow');
    setData(w); setDraft(toDraft(policyIn(w)));
  };
  const fail = (e: unknown) => setMsg({ kind: 'error', text: e instanceof Error ? e.message : 'Could not save' });
  useEffect(() => { setData(null); setMsg(null); setChoices([]); setResult(null); load().catch(fail); }, [provider]);

  // The comparison only accepts models the provider itself lists.
  useEffect(() => { setModels(null); api.get<{ id: string; name: string }[]>(`/llm/providers/${provider}/models`).then((m) => setModels(m.length ? m : null)).catch(() => {}); }, [provider]);

  if (!data || !draft) return msg ? <p className="small ss-warn" role="alert">{msg.text}</p> : null;
  const policy = policyIn(data);
  const dirty = JSON.stringify(draft) !== JSON.stringify(toDraft(policy));
  const old = [
    ...(chosen(policy.global) ? [`All steps: ${chosen(policy.global)}`] : []),
    ...Object.entries(policy.stages).flatMap(([stage, a]) => (chosen(a) ? [`${data.stages[stage] ?? stage}: ${chosen(a)}`] : [])),
  ];

  const put = async (entry: ProviderSettings, done: string) => {
    setMsg(null);
    try {
      // the server checks saved model choices against the provider's current list, so load it first
      if (old.length) await api.get(`/llm/providers/${provider}/models`).catch(() => {});
      await api.put('/llm/workflow', { settings: { version: 1, providers: { ...data.settings.providers, [provider]: entry } }, consent: true });
      await load();
      setMsg({ kind: 'ok', text: done });
      window.dispatchEvent(new Event('wander-llm-changed'));
    } catch (e) { fail(e); }
  };

  const save = async () => {
    const limits = {} as Pick<Policy, 'maxRequests' | 'maxReportedTokens' | 'maxCostUsd'>;
    for (const [key, label] of LIMITS) {
      const n = draft[key].trim() === '' ? null : Number(draft[key]);
      if (n !== null && !(n > 0 && (key === 'maxCostUsd' || Number.isInteger(n)))) { setMsg({ kind: 'error', text: `${label}: use a number above zero${key === 'maxCostUsd' ? '' : ' without decimals'}, or leave it blank.` }); return; }
      limits[key] = n;
    }
    if (!await ask({ title: 'Apply these options?', confirm: 'Apply', message: `Apply these options to new ${provider} requests?` })) return;
    const entry = data.settings.providers[provider];
    const next: Policy = { ...policy, cache: draft.cache, adaptive: draft.adaptive, allowAIRepair: draft.allowAIRepair, ...limits };
    await put({ active: next.profile, profiles: { ...entry?.profiles, [next.profile]: next } }, 'Advanced options saved.');
  };

  const removeOld = async () => {
    if (!await ask({ title: 'Remove earlier choices?', confirm: 'Remove', danger: true, message: `Remove the earlier ${provider} model and effort choices? The step table above will then decide. Limits and options are kept.` })) return;
    const entry = data.settings.providers[provider];
    const profiles = Object.fromEntries(Object.entries(entry.profiles).map(([name, p]) => [name, { ...p, global: {}, stages: {} }]));
    await put({ ...entry, profiles }, 'Removed. The step table now decides the model and effort.');
  };

  const recommend = async () => {
    setMsg(null);
    try {
      const r = await api.get<{ samples: Sample[]; notice: string }>('/llm/recommendations');
      const rows: Record<string, { model: string; reasoning: string }> = {};
      for (const s of r.samples) {
        const step = STEP_OF[s.stage];
        if (s.provider === provider && step && !rows[step]) rows[step] = { model: s.model, reasoning: s.reasoning && s.reasoning !== 'default' ? s.reasoning : '' };
      }
      const count = Object.keys(rows).length;
      if (count) onRecommend(rows);
      setMsg({ kind: 'ok', text: count ? `Filled ${count} step(s) in the table from approved results. Review them, then choose Save changes.` : r.notice });
    } catch (e) { fail(e); }
  };

  const compare = async () => {
    if (!await ask({ title: 'Compare models?', confirm: 'Run comparison', ai: true, message: `Send ${choices.length} real requests with the same prompt to ${provider}? Saved settings and assets are kept.` })) return;
    setMsg(null);
    try { setResult(await api.post('/llm/benchmarks', { consent: true, prompt, kind, rubric, candidates: choices.map((model) => ({ provider, model, reasoning: 'default' })) })); } catch (e) { fail(e); }
  };

  const feedback = async (id: string, event: 'approved' | 'rejected') => {
    try { await api.post(`/llm/requests/${id}/feedback`, { event }); setMsg({ kind: 'ok', text: event === 'approved' ? 'Recorded your approval.' : 'Recorded your rejection.' }); } catch (e) { fail(e); }
  };

  return (
    <>
      {old.length > 0 && (
        <div className="stack" role="status" style={{ marginTop: 12 }}>
          <p className="small ss-warn" style={{ margin: 0 }}>Choices saved on the earlier workflow screen still override the table above: {old.join('; ')}.</p>
          <div><Btn small onClick={removeOld}>Remove these overrides</Btn></div>
        </div>
      )}
      <details style={{ marginTop: 16 }}>
        <summary style={{ cursor: 'pointer', fontWeight: 600 }}>Advanced: reuse, repair and daily limits</summary>
        <p className="muted small">These apply to every step that uses {provider}.</p>
        <div className="stack">
          {SWITCHES.map(([key, label]) => (
            <label key={key} className="small" style={{ display: 'block' }}><input type="checkbox" checked={draft[key]} onChange={(e) => setDraft({ ...draft, [key]: e.target.checked })} /> {label}</label>
          ))}
          <div className="row gap wrap">
            {LIMITS.filter(([key]) => key !== 'maxCostUsd' || provider === 'openrouter' || draft.maxCostUsd !== '').map(([key, label]) => (
              <Field key={key} label={label}><input inputMode="decimal" placeholder="No limit" value={draft[key]} onChange={(e) => setDraft({ ...draft, [key]: e.target.value })} /></Field>
            ))}
          </div>
          <p className="muted small" style={{ margin: 0 }}>Daily limits reset at midnight UTC. Token and cost limits count only what the provider reports; use a request limit when it reports nothing.</p>
          <div className="row gap wrap">
            <Btn disabled={!dirty} onClick={save}>Save advanced options</Btn>
            <Btn kind="ghost" onClick={recommend}>Fill steps from approved results</Btn>
          </div>
        </div>
      </details>
      <details style={{ marginTop: 8 }}>
        <summary style={{ cursor: 'pointer', fontWeight: 600 }}>Compare models</summary>
        {!models ? <p className="muted small">This provider has no model list the app can read, so there is nothing to compare here.</p> : (
          <div className="stack">
            <Field label="Prompt sent to each model"><textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} /></Field>
            <Field label="How you will judge the results"><textarea value={rubric} onChange={(e) => setRubric(e.target.value)} /></Field>
            <Field label="Kind of output"><select value={kind} onChange={(e) => setKind(e.target.value)}><option>still</option><option>layered</option><option>text</option></select></Field>
            <div className="row gap wrap" role="group" aria-label="Models to compare (two to four)">
              {models.map((m) => <label key={m.id} className="small"><input type="checkbox" checked={choices.includes(m.id)} onChange={(e) => setChoices(e.target.checked ? [...choices, m.id] : choices.filter((x) => x !== m.id))} /> {m.name || m.id}</label>)}
            </div>
            <div><Btn small disabled={choices.length < 2 || choices.length > 4 || !prompt || !rubric} onClick={compare}><AiIcon /> Run comparison</Btn></div>
            {result && (
              <>
                <pre>{JSON.stringify(result, null, 2)}</pre>
                {result.results.filter((r) => r.requestId).map((r) => (
                  <div key={r.requestId} className="row gap"><span>{r.model}</span><Btn small onClick={() => feedback(r.requestId!, 'approved')}>Meets rubric: approve</Btn><Btn small kind="ghost" onClick={() => feedback(r.requestId!, 'rejected')}>Reject</Btn></div>
                ))}
              </>
            )}
          </div>
        )}
      </details>
      {msg && <p className={`small ${msg.kind === 'error' ? 'ss-warn' : 'muted'}`} role={msg.kind === 'error' ? 'alert' : 'status'}>{msg.text}</p>}
    </>
  );
}
