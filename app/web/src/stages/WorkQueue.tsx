import { useState } from 'react';
import { api } from '../api';
import { useAsync, useInterval } from '../hooks';
import { Btn, Card, Field, Pill, useToast, AiIcon, AI_JOB_KINDS } from '../ui';

interface Job { id: string; kind: string; state: string; progress?: number; message?: string | null; paused?: boolean; priority?: number; created_at?: string; error?: { message?: string } | null; params?: { ai?: { provider?: string; model?: string | null; reasoning?: string } } }
const NAME: Record<string, string> = { sketch_scenes: 'Draw scene pictures', animated_svg_generate: 'Animated artwork or motion', animated_svg_render: 'Render a scene clip', render_composition: 'Render the video', batch_render: 'Batch render', qc_render: 'Quality check', draft_direction: 'Draft animation plans (AI)', ai_correct_motion: 'Correct motion (AI)', research_topics: 'Research topics (AI)', align_captions: 'Align captions', synthesize_narration: 'Narration' };
const tone = (s: string) => (s === 'succeeded' ? 'good' : s === 'failed' ? 'bad' : s === 'running' ? 'info' : 'neutral') as 'good' | 'bad' | 'info' | 'neutral';

/**
 * This project's background work in one list: progress, pause and resume for waiting work, moving work to the front, cancelling one job,
 * and retrying a failed one. Starting work still needs the same confirmations as anywhere else, and nothing here approves anything.
 */
export function WorkQueueCard({ projectId }: { projectId: string }) {
  const { push, fail } = useToast();
  const jobs = useAsync(() => api.get<Job[]>(`/jobs?project_id=${projectId}`), [projectId]);
  useInterval(() => jobs.reload(), 4000);
  const [showDone, setShowDone] = useState(false);
  const all = jobs.data ?? [];
  const active = all.filter((j) => j.state === 'queued' || j.state === 'running');
  const recent = all.filter((j) => !['queued', 'running'].includes(j.state)).slice(0, 8);
  const act = async (j: Job, action: string, msg: string) => { try { await api.post(`/jobs/${j.id}/${action}`, {}); push('ok', msg); jobs.reload(); } catch (e) { fail(e); } };
  const row = (j: Job) => (
    <li key={j.id}>
      <Pill tone={tone(j.state)}>{j.paused ? 'paused' : j.state}</Pill>
      <span className="grow">{NAME[j.kind] ?? j.kind.replace(/_/g, ' ')}{j.params?.ai?.provider ? <span className="muted small"> · {j.params.ai.provider}{j.params.ai.model ? ` · ${j.params.ai.model}` : ''}{j.params.ai.reasoning ? ` · ${j.params.ai.reasoning}` : ''}</span> : null}
        {j.state === 'running' && typeof j.progress === 'number' ? <span className="muted small"> · {Math.round(j.progress * 100)}%{j.message ? ` · ${j.message}` : ''}</span> : null}
        {j.state === 'failed' && j.error?.message ? <span className="small ss-warn"> · {j.error.message}</span> : null}</span>
      {j.state === 'queued' && !j.paused && <><Btn small kind="ghost" onClick={() => act(j, 'pause', 'Paused')}>Pause</Btn><Btn small kind="ghost" onClick={() => act(j, 'prioritize', 'Moved to the front')}>Run first</Btn></>}
      {j.state === 'queued' && j.paused && <Btn small kind="ghost" onClick={() => act(j, 'resume', 'Resumed')}>Resume</Btn>}
      {(j.state === 'queued' || j.state === 'running') && <Btn small kind="danger" onClick={() => act(j, 'cancel', 'Cancelling; finished work is kept')}>Cancel</Btn>}
      {(j.state === 'failed' || j.state === 'cancelled') && <Btn small kind="ghost" onClick={() => act(j, 'retry', 'Retrying from the saved stages')}>{AI_JOB_KINDS.has(j.kind) && <AiIcon />} Retry</Btn>}
    </li>
  );
  return (
    <Card title="Work queue" actions={<Pill tone={active.length ? 'info' : 'neutral'}>{active.length ? `${active.length} active` : 'idle'}</Pill>}>
      <p className="muted small" style={{ marginTop: 0 }}>Everything running or waiting for this project. Only waiting work can be paused (a running job can be cancelled: finished stages are kept and Retry continues from them). Approving is always your own action in each step.</p>
      {active.length === 0 ? <p className="muted small">Nothing is running or waiting.</p> : <ul className="te-findings" aria-label="Active work">{active.map(row)}</ul>}
      {recent.length > 0 && <Btn small kind="ghost" onClick={() => setShowDone(!showDone)}>{showDone ? 'Hide recent work' : `Show recent work (${recent.length})`}</Btn>}
      {showDone && <ul className="te-findings" aria-label="Recent work">{recent.map(row)}</ul>}
    </Card>
  );
}

/** App-wide: how many jobs may run at once. */
export function JobsSettingsCard() {
  const { push, fail } = useToast();
  const s = useAsync(() => api.get<{ parallel: number; cooldown_seconds: number; note: string }>('/jobs-settings'), []);
  useInterval(() => s.reload(), 5000);
  if (!s.data) return null;
  return (
    <Card title="Background work" className="card-margin-top">
      <div className="form">
        <Field label="Jobs that may run at once" hint={s.data.note}>
          <select aria-label="Jobs at once" value={s.data.parallel} onChange={async (e) => { try { await api.put('/jobs-settings', { parallel: Number(e.target.value) }); push('ok', 'Saved'); s.reload(); } catch (err) { fail(err); } }}>
            {[1, 2, 3, 4].map((n) => <option key={n} value={n}>{n}{n === 1 ? ' (one at a time, the default)' : ''}</option>)}
          </select>
        </Field>
        {s.data.cooldown_seconds > 0 && <p className="small ss-warn" role="status" style={{ margin: 0 }}>A provider is rate limiting: waiting AI work resumes in about {s.data.cooldown_seconds}s. Other work continues.</p>}
      </div>
    </Card>
  );
}
