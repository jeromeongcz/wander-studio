import { useEffect, useState } from 'react';
import { api } from '../../api';
import { Btn, Field } from '../../ui';

/** Per-stage reasoning effort and request limits, the optimisation profile, what each stage uses now, measured performance and the optional effort comparison. */
export function AiLimitsPanel({ active }: { active: string | undefined }) {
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
  useEffect(() => { api.get<any>('/ai/benchmark').then(setBench).catch(() => {}); }, [active, comparing]);
  const runCompare = async () => {
    if (!confirm('Send the same small planning request (two short scenes) to the selected provider twice, once at low and once at high reasoning effort?\n\nIf the provider is Claude Code this uses your Claude plan. Nothing else is sent.')) return;
    setComparing(true); setCompare(null);
    try { setCompare(await api.post('/ai/compare', { confirm: true, candidates: [{ reasoning: 'low' }, { reasoning: 'high' }] })); } catch (e) { setLimitsMsg(e instanceof Error ? e.message : 'The comparison failed'); } finally { setComparing(false); }
  };
  const [modelWarn, setModelWarn] = useState<string[]>([]);
  const loadAssign = () => { api.get<any>('/ai/assignments').then(setAssign).catch(() => {}); api.get<{ stages: { warning: string | null }[] }>('/ai/assignments/check').then((c) => setModelWarn(c.stages.flatMap((x) => (x.warning ? [x.warning] : [])))).catch(() => {}); };
  useEffect(() => { loadAssign(); }, [active, limitsMsg]);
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
  }, [active]);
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
  return (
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
  );
}
