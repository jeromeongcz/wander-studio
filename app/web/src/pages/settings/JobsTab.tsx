import { useState } from 'react';
import { api } from '../../api';
import { useAsync, useInterval } from '../../hooks';
import { Btn, Card, Empty, ErrorBox, Loading, Pill, AiIcon, AI_JOB_KINDS } from '../../ui';
import { ask } from '../../ask';

interface JobSummary {
  id: string;
  asset_progress?: {completed:number;total:number;unit:string};
  kind: string;
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  created_at: string;
  error: { message: string; recovery?: string } | null;
  waiting_for_exit?: boolean;
  log?: { msg: string }[];
  superseded_by?: string | null;
  checkpoints?: {stage:string;state:string}[];
}

export function JobsTab() {
  const jobs = useAsync(() => api.get<JobSummary[]>('/jobs'), []);
  useInterval(jobs.reload, 2500);
  const [sel, setSel] = useState<string[]>([]);
  const selectable = (jobs.data ?? []).filter((j) => j.state !== 'queued' && j.state !== 'running' && !j.waiting_for_exit);
  const allSel = selectable.length > 0 && selectable.every((j) => sel.includes(j.id));
  const toggleAll = () => setSel(allSel ? [] : selectable.map((j) => j.id));
  const toggle = (id: string) => setSel(sel.includes(id) ? sel.filter((x) => x !== id) : [...sel, id]);
  const deleteSelected = async () => {
    if (!sel.length) return;
    if (!await ask({ title: 'Delete jobs?', confirm: 'Delete', danger: true, message: `Delete ${sel.length} job${sel.length === 1 ? '' : 's'}? Their saved recovery stages will also be removed. This cannot be undone.` })) return;
    for (const id of sel) await api.del(`/jobs/${id}`);
    setSel([]);
    jobs.reload();
  };
  return (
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
                    {['failed', 'cancelled'].includes(j.state) && !j.waiting_for_exit && !j.superseded_by && j.kind !== 'animated_svg_generate' && <Btn small onClick={async () => { await api.post(`/jobs/${j.id}/retry`); jobs.reload(); }}>{AI_JOB_KINDS.has(j.kind) && <AiIcon />} {j.kind === 'sketch_scenes' ? 'Retry failed assets' : 'Resume saved stages'}</Btn>}
                    {j.kind === 'animated_svg_generate' && ['failed', 'cancelled'].includes(j.state) && <span className="hint">Resume from this scene in Visuals &amp; Animation to confirm the provider and references.</span>}
                  </div>
                  {!!j.checkpoints?.length && <details><summary>{j.checkpoints.filter((s: any) => s.state === 'complete').length} saved stage(s)</summary>
                    {j.checkpoints.map((s: any) => <div key={s.stage} className="row gap wrap"><code>{s.stage}</code><span>{s.state}</span>
                      {['failed', 'cancelled'].includes(j.state) && !j.waiting_for_exit && !j.superseded_by && j.kind !== 'animated_svg_generate' && <Btn small onClick={async () => {
                        if (!await ask({ title: 'Repair from here?', confirm: 'Repair', message: j.kind === 'sketch_scenes' ? 'Repair this scene from the selected stage? Other scene checkpoints are kept.' : 'Repair this stage and all following stages? Earlier saved stages will be kept.' })) return;
                        await api.post(`/jobs/${j.id}/retry`, {fromStage:s.stage}); jobs.reload();
                      }}>{AI_JOB_KINDS.has(j.kind) && <AiIcon />} Repair from here</Btn>}
                    </div>)}
                  </details>}

                </div>
              </Card>
            );
          })}
        </div>
      )}
    </>
  );
}
