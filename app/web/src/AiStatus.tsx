import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import { useInterval } from './hooks';

interface Assignments { profile: string; profiles: { id: string; label: string; summary: string }[]; stages: { stage: string; model: string | null; reasoning: string | null; model_source: string; reasoning_source: string }[] }
interface RunningJob { id: string; kind: string; state: string; project_id: string; params?: { ai?: { provider?: string; model?: string | null; reasoning?: string } } }
const STAGE_OF: Record<string, string> = { draft_direction: 'direction', ai_correct_motion: 'motion', sketch_scenes: 'storyboard', animated_svg_generate: 'animation', research_topics: 'research', write_script: 'script' };
const STAGE_LABEL: Record<string, string> = { research: 'Research', script: 'Script', storyboard: 'Storyboard pictures', direction: 'Animation direction', motion: 'Motion correction', animation: 'Animated artwork' };

/**
 * The header's provider indicator, extended (not duplicated): idle it shows the provider and the optimization profile (and "Free only"
 * for OpenRouter); while AI work runs it shows the real execution details from the running jobs' pinned settings; a menu offers quick
 * profile switching, what every stage uses, running jobs, usage and a link to Settings. Everything shown is read from the server.
 */
export function AiStatus({ provider, model }: { provider: string; model: string | null }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<Assignments | null>(null);
  const [jobs, setJobs] = useState<RunningJob[]>([]);
  const [usage, setUsage] = useState<{ calls: number; failed: number; calls_without_tokens: number } | null>(null);
  const [health, setHealth] = useState<{ ok: boolean; detail: string } | null>(null);
  const [error, setError] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const load = () => {
    api.get<Assignments>('/ai/assignments').then(setData).catch(() => {});
    api.get<RunningJob[]>('/jobs?state=running').then((j) => setJobs(j.filter((x) => x.params?.ai))).catch(() => {});
  };
  useEffect(() => { load(); const h = () => load(); window.addEventListener('wander-llm-changed', h); return () => window.removeEventListener('wander-llm-changed', h); }, [provider]);
  useInterval(() => { api.get<RunningJob[]>('/jobs?state=running').then((j) => setJobs(j.filter((x) => x.params?.ai))).catch(() => {}); }, open ? 3000 : 6000);
  useEffect(() => {
    if (!open) return;
    api.get<{ summary: { calls: number; failed: number; calls_without_tokens: number } }>('/ai/usage').then((u) => setUsage(u.summary)).catch(() => {});
    api.post<{ ok: boolean; detail: string }>(`/llm/providers/${provider}/health`).then(setHealth).catch((e) => setHealth({ ok: false, detail: e instanceof Error ? e.message : 'Could not check' }));
    const off = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', off);
    return () => document.removeEventListener('mousedown', off);
  }, [open, provider]);
  const profile = data?.profiles.find((p) => p.id === data.profile);
  const live = jobs[0];
  const liveAi = live?.params?.ai;
  const label = live ? `${liveAi?.provider ?? provider} · ${STAGE_LABEL[STAGE_OF[live.kind]] ?? live.kind.replace(/_/g, ' ')}${liveAi?.model ? ` · ${liveAi.model}` : ''}${liveAi?.reasoning ? ` · ${liveAi.reasoning}` : ''}${jobs.length > 1 ? ` (+${jobs.length - 1})` : ''}`
    : `${provider}${model ? ` · ${model}` : ''}${profile ? ` · ${profile.label}` : ''}${provider === 'openrouter' ? ' · Free only' : ''}`;
  const switchProfile = async (id: string) => {
    setError('');
    try { await api.put('/llm/config', { aiProfile: id }); window.dispatchEvent(new Event('wander-llm-changed')); load(); } catch (e) { setError(e instanceof Error ? e.message : 'Could not switch'); }
  };
  const stepName = (id: string) => STAGE_LABEL[id] ?? id;
  return (
    <div className="ai-status" ref={box} style={{ position: 'relative' }}>
      <button className="ai-label" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(!open)} title="AI provider, profile and what is running"
        style={{ border: '1px solid var(--line)', cursor: 'pointer', font: 'inherit' }}>
        {live && <span aria-hidden style={{ marginRight: 4 }}>●</span>}{label}
      </button>
      {open && (
        <div className="notif-panel ai-menu" role="dialog" aria-label="AI status">
          <div className="ai-menu-head">
            <div className="grow">
              <strong>{provider}</strong>
              <div className="muted small">{model ?? 'Provider default model'}{provider === 'openrouter' ? ' · free models only' : ''}</div>
            </div>
            <span className={`ai-health ${health ? (health.ok ? 'ok' : 'bad') : ''}`}>{health ? (health.ok ? 'Connected' : 'Problem') : 'Checking…'}</span>
          </div>
          {health && !health.ok && <p className="small ss-warn" role="status" style={{ margin: '0 0 8px' }}>{health.detail}</p>}

          {data && (
            <section>
              <h4>Profile</h4>
              <div className="row gap wrap" role="radiogroup" aria-label="Optimization profile">
                {data.profiles.map((p) => <label key={p.id} className="ai-profile" title={p.summary}><input type="radio" name="hdr-profile" checked={data.profile === p.id} onChange={() => switchProfile(p.id)} />{p.label}</label>)}
              </div>
            </section>
          )}
          {error && <p className="small ss-warn" role="alert">{error}</p>}

          <section>
            <h4>Running now</h4>
            {jobs.length === 0 ? <p className="muted small" style={{ margin: 0 }}>No AI work is running.</p> : (
              <ul className="small" style={{ margin: 0, paddingLeft: 16 }}>{jobs.map((j) => <li key={j.id}>{stepName(STAGE_OF[j.kind]) ?? j.kind.replace(/_/g, ' ')}: {j.params?.ai?.provider} {j.params?.ai?.model ?? 'default model'}{j.params?.ai?.reasoning ? ` · ${j.params.ai.reasoning} effort` : ''}</li>)}</ul>
            )}
          </section>

          <section>
            <h4>Each step uses</h4>
            <table className="ai-menu-table" aria-label="What each step uses now">
              <thead><tr><th>Step</th><th>Model</th><th>Effort</th></tr></thead>
              <tbody>{(data?.stages ?? []).map((s) => <tr key={s.stage}><td>{stepName(s.stage)}</td><td>{s.model ?? 'default'}</td><td>{s.reasoning ?? 'default'}</td></tr>)}</tbody>
            </table>
          </section>

          <div className="ai-menu-foot">
            <span className="muted small">{usage ? `${usage.calls} request${usage.calls === 1 ? '' : 's'} so far${usage.failed ? `, ${usage.failed} failed` : ''}${usage.calls_without_tokens ? '; token counts unavailable' : ''}` : ''}</span>
            <a className="btn btn-sm" href="#/settings" onClick={() => setOpen(false)}>Change in Settings</a>
          </div>
        </div>
      )}
    </div>
  );
}
