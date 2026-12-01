import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import { useAsync, useInterval } from './hooks';
import { Btn, Icon, Modal, Pill, StateBadge, useToast, AiIcon } from './ui';
import type { Project } from './types';

interface SceneRow { scene_id: string; index: number; title: string; asset_artifact_id: string | null; state: string; direction: 'animated' | 'static' | 'unplanned'; basis_recorded: boolean; stale: string[]; artwork_kept: boolean }
interface Job { id: string; kind: string; state: string; progress?: number; message?: string | null; created_at?: string; superseded_by?: string | null; paused?: boolean; error?: { message?: string } | null; params?: { sceneId?: string; sceneIds?: string[] } }
interface Impact { id: string; label: string; kind: string; state: string; would_revoke: boolean }
interface AssetProgress { done: number; total: number; remaining: string[]; unit: string }

const ACTIVE = ['queued', 'running'];
const elapsed = (iso?: string) => { const s = iso ? Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000)) : 0; return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`; };

/**
 * Project-scoped Scene Status for the top-right header: how many scenes are ready, and a popup with each scene's
 * artwork, rigging, motion and approval, whether it is out of step with its plan, and the work running on it.
 * Everything shown is read from saved state and the job list; nothing here calls an AI or starts work. Cancel uses the
 * same job endpoint as the Job Queue, so the two always agree.
 */
export function SceneStatus({ projectId }: { projectId: string }) {
  const { fail, push } = useToast();
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState(false);
  const [regen, setRegen] = useState<{ scene: SceneRow; impact: Impact[] | null } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const status = useAsync(() => api.get<{ scenes: SceneRow[] }>(`/projects/${projectId}/scene-status`), [projectId]);
  const project = useAsync(() => api.get<Project>(`/projects/${projectId}`), [projectId]);
  const jobs = useAsync(() => api.get<Job[]>(`/jobs?project_id=${projectId}`), [projectId]);
  const sbId = project.data?.artifacts.find((a) => a.kind === 'storyboard')?.id;
  const usage = useAsync(() => (open ? api.get<{ stages: { stage: string; calls: number; seconds: number; calls_left: number | null; seconds_left: number | null; reasoning: string | null }[] }>(`/ai/budget?project_id=${projectId}`) : Promise.resolve(null)), [open, projectId, jobs.data?.length]);
  const usageTotals = useAsync(() => (open ? api.get<{ summary: { calls: number; failed: number; calls_without_tokens: number; by_stage: { stage: string; provider: string; model: string | null; calls: number }[] } }>(`/ai/usage?project_id=${projectId}`) : Promise.resolve(null)), [open, projectId, jobs.data?.length]);
  const sketches = useAsync(() => (open && sbId ? api.get<any[]>(`/artifacts/${sbId}/sketches`) : Promise.resolve(null)), [open, sbId]);
  const animated = useAsync(() => (open && sbId ? api.get<any[]>(`/artifacts/${sbId}/animated-svg`) : Promise.resolve(null)), [open, sbId]);
  // Per-picture progress comes from the job's saved checkpoints (one per finished picture), never from a guess.
  const sketchJob = (jobs.data ?? []).find((j) => j.kind === 'sketch_scenes');
  const stopped = sketchJob && ['failed', 'cancelled'].includes(sketchJob.state) && !sketchJob.superseded_by ? sketchJob : null;
  const tracked = sketchJob && (ACTIVE.includes(sketchJob.state) || stopped) ? sketchJob : null;
  const progress = useAsync(() => (tracked ? api.get<{ progress: AssetProgress | null }>(`/jobs/${tracked.id}/asset-progress`) : Promise.resolve(null)), [tracked?.id, tracked?.state]);
  const refresh = () => { progress.reload(); status.reload(); jobs.reload(); project.reload(); if (open) { sketches.reload(); animated.reload(); } };
  const running = (jobs.data ?? []).filter((j) => ACTIVE.includes(j.state));
  useInterval(refresh, open ? 3000 : running.length ? 5000 : 20000);
  useEffect(() => { setOpen(false); }, [projectId]);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc); };
  }, [open]);

  const scenes = status.data?.scenes ?? [];
  if (!scenes.length) return null;
  const ready = scenes.filter((s) => s.state === 'approved' && !s.stale.length).length;
  const attention = scenes.some((s) => s.stale.length || ['needs_revision', 'rejected', 'failed'].includes(s.state));
  const control = async (job: Job, action: 'pause' | 'resume' | 'prioritize') => { try { await api.post(`/jobs/${job.id}/${action}`); refresh(); } catch (e) { fail(e); } };
  const jobFor = (id: string) => running.find((j) => j.params?.sceneId === id || j.params?.sceneIds?.includes(id));
  const cancel = async (j: Job) => { try { await api.post(`/jobs/${j.id}/cancel`); push('ok', 'Cancelling; work already saved is kept'); refresh(); } catch (e) { fail(e); } };
  const retry = async (j: Job) => { try { await api.post(`/jobs/${j.id}/retry`, {}); push('ok', 'Retrying only the pictures that are not finished'); refresh(); } catch (e) { fail(e); } };
  // Regenerating a picture replaces the scene's visual, so say exactly what it would revoke before asking.
  const askRegenerate = async (scene: SceneRow) => {
    setRegen({ scene, impact: null });
    try {
      const r = scene.asset_artifact_id ? await api.get<{ dependents: Impact[] }>(`/artifacts/${scene.asset_artifact_id}/impact`) : { dependents: [] };
      setRegen({ scene, impact: r.dependents });
    } catch (e) { fail(e); setRegen(null); }
  };
  const regenerate = async () => {
    if (!regen || !sbId) return;
    const approved = regen.scene.state === 'approved';
    try {
      const r = await api.post<{ scenes: number }>(`/artifacts/${sbId}/sketches`, { indexes: [regen.scene.index], reopen: approved });
      push('ok', `Drawing ${r.scenes} picture${r.scenes === 1 ? '' : 's'}…`);
      setRegen(null);
      refresh();
    } catch (e) { fail(e); }
  };
  // each scene's own progress, from saved work only; a still scene has no rigging, motion or preview
  const progressOf = (index: number, still: boolean, approved: boolean, sk: any, rec: any) => {
    const steps: [string, boolean][] = [
      ['Artwork', !!sk?.asset_id || !!rec?.svg],
      ['Review', approved || sk?.state === 'approved' || !!rec?.artworkApproved],
      ...(still ? [] : [['Rigging', !!rec?.rig], ['Motion', !!rec?.animation], ['Preview', rec?.state === 'rendered' || rec?.state === 'attached' || !!rec?.video]] as [string, boolean][]),
      ['Approved', approved],
    ];
    const now = steps.findIndex(([, ok]) => !ok);
    return (
      <div className="ss-progress">
        <span className="muted small">{steps.filter(([, ok]) => ok).length} of {steps.length} steps done{now >= 0 ? ` · next: ${steps[now]![0]}` : ''}</span>
        <ol className="rv-track" aria-label={`Scene ${index + 1} progress`}>
          {steps.map(([name, ok], k) => <li key={name} className={ok ? 'done' : k === now ? 'now' : ''} aria-current={k === now ? 'step' : undefined}>{name}</li>)}
        </ol>
      </div>
    );
  };

  const hits = regen?.impact?.filter((d) => d.would_revoke) ?? [];
  return (
    <div className="notif ss" ref={box}>
      <button className="btn btn-sm ss-btn" aria-expanded={open} aria-haspopup="dialog" aria-label={`Scene status, ${ready} of ${scenes.length} scenes ready`} onClick={() => { setOpen(!open); if (!open) refresh(); }} title="Scene status">
        <Icon name="film" small /> <span>{ready}/{scenes.length}<span className="ss-label"> scenes ready</span></span>
        {(running.length > 0 || attention) && <span className={`ss-dot${attention ? ' bad' : ''}`} aria-hidden="true" />}
      </button>
      {open && (
        <div className="notif-panel ss-panel" role="dialog" aria-label="Scene status">
          <div className="ss-head">
            <div className="row gap"><strong className="grow">Scene status</strong><Pill tone={ready === scenes.length ? 'good' : attention ? 'warn' : 'neutral'}>{ready} of {scenes.length} ready</Pill></div>
            <div className="bar-prog" aria-hidden="true"><i style={{ width: `${(ready / scenes.length) * 100}%` }} /></div>
          </div>
          <div className="ss-scroll">
          {progress.data?.progress && tracked && (
            <div className="ss-batch small" role="status">
              <div className="row gap wrap"><b className="grow">Pictures: {progress.data.progress.done} of {progress.data.progress.total} saved</b>
                {stopped && progress.data.progress.remaining.length > 0 && <button className="btn btn-sm btn-primary" onClick={() => retry(stopped)}><AiIcon /> Retry the {progress.data.progress.remaining.length} unfinished</button>}</div>
              <div className="bar-prog"><i style={{ width: `${(progress.data.progress.done / progress.data.progress.total) * 100}%` }} /></div>
              {stopped && <span className="muted">{stopped.state === 'cancelled' ? 'Cancelled.' : 'Stopped.'} Finished pictures are kept and are not redrawn.{stopped.error?.message ? ` ${stopped.error.message}` : ''}</span>}
            </div>
          )}
          {usageTotals.data && usageTotals.data.summary.calls > 0 && (
            <p className="small muted ss-usage" data-testid="ss-usage">
              AI used on this project: {usageTotals.data.summary.by_stage.map((g) => `${g.stage} ${g.calls}× via ${g.provider}${g.model ? ` (${g.model})` : ''}`).join(', ')}
              {usage.data?.stages.some((x) => x.calls_left !== null || x.seconds_left !== null) ? '. Left in budget: ' + usage.data.stages.filter((x) => x.calls_left !== null || x.seconds_left !== null).map((x) => `${x.stage} ${[x.calls_left !== null ? `${x.calls_left} request(s)` : '', x.seconds_left !== null ? `${x.seconds_left}s` : ''].filter(Boolean).join(', ')}`).join('; ') : ''}
              {usageTotals.data.summary.calls_without_tokens ? '. Token counts are unavailable from this provider.' : ''}
            </p>
          )}
          <ul className="ss-list">
            {scenes.map((s) => {
              const sk = sketches.data?.[s.index];
              const rec = animated.data?.[s.index];
              const job = jobFor(s.scene_id);
              return (
                <li key={s.scene_id}>
                  <div className="ss-title"><span className="ss-num" aria-hidden="true">{s.index + 1}</span><b title={s.title}>{s.title}</b></div>
                  <div className="row gap wrap">
                    <Pill tone={s.direction === 'animated' ? 'info' : 'neutral'}>{s.direction === 'animated' ? 'Animated per direction' : s.direction === 'static' ? 'Still per direction' : 'No direction yet'}</Pill>
                    <StateBadge state={s.state as never} /></div>
                  {progressOf(s.index, s.direction === 'static', s.state === 'approved', sk, rec)}
                  {s.stale.length > 0 && <p className="small ss-warn">Out of step with its plan: {s.stale.join('. ')}.{s.artwork_kept ? ' Artwork can be kept.' : ''}</p>}
                  {job && (
                    <div className="row gap wrap small">
                      <span className="grow">{job.state === 'queued' ? (job.paused ? 'Paused' : 'Waiting') : 'Working'} · {elapsed(job.created_at)}{job.message ? ` · ${job.message}` : ''}</span>
                      <button className="btn btn-sm btn-danger" onClick={() => cancel(job)}>Cancel</button>
                      {typeof job.progress === 'number' && job.state === 'running' && <progress className="ss-job" aria-label={`Scene ${s.index + 1} current job`} max={1} value={Math.max(0, Math.min(1, job.progress))} />}
                    </div>
                  )}
                  <div className="ss-actions">
                    <a className="btn btn-sm" href={`#/p/${projectId}/visuals#scene${s.index + 1}`} onClick={() => setOpen(false)}>Open scene</a>
                    <button className="btn btn-sm" disabled={!!job || !sbId} title={job ? 'Work is already running on this scene' : 'Draw this scene’s picture again, after showing what it would change'} onClick={() => askRegenerate(s)}><AiIcon /> Regenerate picture…</button>
                    {job && (job.state === 'queued' && job.paused
                      ? <button className="btn btn-sm" onClick={() => control(job, 'resume')} title="Let this waiting work start again">Resume</button>
                      : <button className="btn btn-sm" disabled={job.state !== 'queued'} title={job.state === 'running' ? 'Running work cannot be paused: cancel it and finished pictures are kept' : 'Hold this waiting work until you resume it'} onClick={() => control(job, 'pause')}>Pause</button>)}
                    {job?.state === 'queued' && <button className="btn btn-sm" title="Run this waiting work before the other waiting work (it does not interrupt what is running)" onClick={() => control(job, 'prioritize')}>Prioritize</button>}
                  </div>
                </li>
              );
            })}
          </ul>
          </div>
          <div className="ss-foot">
            <button className="btn btn-sm" onClick={() => { setOpen(false); setFull(true); }}>Full status</button>
            <a className="btn btn-sm btn-primary" href={`#/p/${projectId}/visuals`} onClick={() => setOpen(false)}>Open Visuals &amp; Animation</a>
          </div>
        </div>
      )}
      {full && <FullStatus projectId={projectId} sbId={sbId} scenes={scenes} jobs={jobs.data ?? []} onClose={() => setFull(false)} />}
      {regen && (
        <Modal title={`Regenerate the picture for scene ${regen.scene.index + 1}?`} onClose={() => setRegen(null)}>
          {regen.impact === null ? <p className="muted">Checking what this would change…</p> : (
            <div className="stack">
              <p style={{ margin: 0 }}>A new picture is drawn for <strong>{regen.scene.title}</strong>. The old one stays in the Asset Library, and other scenes are not touched.</p>
              {regen.scene.state === 'approved' && <div className="notice warn">This scene’s visual is approved. Drawing a new one revokes that approval; you approve it again afterwards.</div>}
              {hits.length > 0 ? <div className="notice warn"><strong>{hits.length} approved or in-review item{hits.length === 1 ? '' : 's'} would be marked “needs revision”:</strong> {hits.slice(0, 6).map((d) => d.label).join(', ')}{hits.length > 6 ? `, and ${hits.length - 6} more` : ''}.</div> : <p className="muted small" style={{ margin: 0 }}>Nothing that depends on this scene is approved yet.</p>}
              <p className="muted small" style={{ margin: 0 }}>Only the picture is redrawn. Rigging and motion are changed from the scene’s own panel (Open scene), which shows its own impact.</p>
              <div className="row gap"><span className="grow" /><Btn onClick={() => setRegen(null)}>Cancel</Btn><Btn kind="primary" onClick={regenerate}><AiIcon /> Regenerate picture</Btn></div>
            </div>
          )}
        </Modal>
      )}
    </div>
  );
}


/** Everything about every scene in one table: plan, artwork, rig, motion, approval, timing against narration, out-of-step reasons, recent work, and whether finished videos are current. Read-only. */
function FullStatus({ projectId, sbId, scenes, jobs, onClose }: { projectId: string; sbId?: string; scenes: SceneRow[]; jobs: Job[]; onClose: () => void }) {
  const animated = useAsync(() => (sbId ? api.get<any[]>(`/artifacts/${sbId}/animated-svg`) : Promise.resolve(null)), [sbId]);
  const sketches = useAsync(() => (sbId ? api.get<any[]>(`/artifacts/${sbId}/sketches`) : Promise.resolve(null)), [sbId]);
  const timing = useAsync(() => (sbId ? api.get<{ scenes: { scene_id: string; motion_seconds: number | null; estimate_seconds: number | null; narration: { lang: string; seconds: number; needs_retime: boolean }[] }[] }>(`/artifacts/${sbId}/timing-reconciliation`) : Promise.resolve(null)), [sbId]);
  const videos = useAsync(() => api.get<{ renders: { final_render_id: string; lang: string | null; format: string | null; current: boolean; reason: string | null }[] }>(`/projects/${projectId}/render-freshness`), [projectId]);
  const mark = (ok: boolean) => (ok ? '✓' : '—');
  const recent = (sceneId: string) => jobs.filter((j) => j.params?.sceneId === sceneId || j.params?.sceneIds?.includes(sceneId)).slice(0, 3);
  return (
    <Modal title="Full status" onClose={onClose}>
      <div style={{ overflowX: 'auto', maxWidth: 'calc(100vw - 72px)' }}>
        <table className="table" aria-label="Full scene status" style={{ minWidth: 640 }}>
          <thead><tr><th>Scene</th><th>Plan</th><th>Artwork</th><th>Rig</th><th>Motion</th><th>Approval</th><th>Timing</th><th>Notes and recent work</th></tr></thead>
          <tbody>
            {scenes.map((s) => {
              const rec = animated.data?.[s.index], sk = sketches.data?.[s.index];
              const t = timing.data?.scenes.find((x) => x.scene_id === s.scene_id);
              const off = t?.narration.find((n) => n.needs_retime);
              return (
                <tr key={s.scene_id}>
                  <td>{s.index + 1}. {s.title}</td>
                  <td>{s.direction === 'unplanned' ? 'none' : s.direction}</td>
                  <td>{mark(!!sk?.asset_id || !!rec?.svg)}</td>
                  <td>{s.direction === 'static' ? 'n/a' : mark(!!rec?.rig)}</td>
                  <td>{s.direction === 'static' ? 'n/a' : mark(!!rec?.animation)}</td>
                  <td><StateBadge state={s.state as never} /></td>
                  <td>{t?.motion_seconds != null ? `${t.motion_seconds.toFixed(1)}s` : t?.estimate_seconds != null ? `~${t.estimate_seconds.toFixed(1)}s` : '—'}{off ? <span className="muted small"> · narration {off.seconds.toFixed(1)}s</span> : null}</td>
                  <td className="small">
                    {s.stale.length ? <div className="ss-warn">{s.stale.join('. ')}.</div> : null}
                    {recent(s.scene_id).map((j) => <div key={j.id} className="muted">{j.kind.replace(/_/g, ' ')}: {j.state}{j.paused ? ' (paused)' : ''}</div>)}
                    {!s.stale.length && !recent(s.scene_id).length ? <span className="muted">In step</span> : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <h4 style={{ marginBottom: 4 }}>Finished videos</h4>
      {!videos.data?.renders.length ? <p className="muted small">No video has been rendered and approved yet.</p> : (
        <ul className="te-findings">{videos.data.renders.map((r) => <li key={r.final_render_id}><Pill tone={r.current ? 'good' : 'warn'}>{r.current ? 'current' : 'out of date'}</Pill><span className="grow">{r.lang ?? '—'} · {r.format ?? '—'}{r.reason ? ` — ${r.reason}` : ''}</span></li>)}</ul>
      )}
    </Modal>
  );
}
