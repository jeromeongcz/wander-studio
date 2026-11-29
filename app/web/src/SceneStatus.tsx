import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import { useAsync, useInterval } from './hooks';
import { Icon, Pill, StateBadge, useToast } from './ui';
import type { Project } from './types';

interface SceneRow { scene_id: string; index: number; title: string; asset_artifact_id: string | null; state: string; direction: 'animated' | 'static' | 'unplanned'; basis_recorded: boolean; stale: string[]; artwork_kept: boolean }
interface Job { id: string; kind: string; state: string; progress?: number; message?: string | null; created_at?: string; superseded_by?: string | null; error?: { message?: string } | null; params?: { sceneId?: string; sceneIds?: string[] } }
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
  const box = useRef<HTMLDivElement>(null);
  const status = useAsync(() => api.get<{ scenes: SceneRow[] }>(`/projects/${projectId}/scene-status`), [projectId]);
  const project = useAsync(() => api.get<Project>(`/projects/${projectId}`), [projectId]);
  const jobs = useAsync(() => api.get<Job[]>(`/jobs?project_id=${projectId}`), [projectId]);
  const sbId = project.data?.artifacts.find((a) => a.kind === 'storyboard')?.id;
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
  const jobFor = (id: string) => running.find((j) => j.params?.sceneId === id || j.params?.sceneIds?.includes(id));
  const cancel = async (j: Job) => { try { await api.post(`/jobs/${j.id}/cancel`); push('ok', 'Cancelling; work already saved is kept'); refresh(); } catch (e) { fail(e); } };
  const retry = async (j: Job) => { try { await api.post(`/jobs/${j.id}/retry`, {}); push('ok', 'Retrying only the pictures that are not finished'); refresh(); } catch (e) { fail(e); } };
  const mark = (ok: boolean | null | undefined) => <span className={ok ? 'ss-ok' : 'ss-no'} aria-label={ok ? 'done' : 'not yet'}>{ok ? '✓' : '–'}</span>;

  return (
    <div className="notif ss" ref={box}>
      <button className="btn btn-sm ss-btn" aria-expanded={open} aria-haspopup="dialog" aria-label={`Scene status, ${ready} of ${scenes.length} scenes ready`} onClick={() => { setOpen(!open); if (!open) refresh(); }} title="Scene status">
        <Icon name="film" small /> <span>{ready}/{scenes.length}<span className="ss-label"> scenes ready</span></span>
        {(running.length > 0 || attention) && <span className={`ss-dot${attention ? ' bad' : ''}`} aria-hidden="true" />}
      </button>
      {open && (
        <div className="notif-panel ss-panel" role="dialog" aria-label="Scene status">
          <div className="row gap notif-h"><strong className="grow">Scene status</strong><span className="muted small">{ready} of {scenes.length} ready</span></div>
          {progress.data?.progress && tracked && (
            <div className="ss-batch small" role="status">
              <div className="row gap wrap"><b className="grow">Pictures: {progress.data.progress.done} of {progress.data.progress.total} saved</b>
                {stopped && progress.data.progress.remaining.length > 0 && <button className="btn btn-sm btn-primary" onClick={() => retry(stopped)}>Retry the {progress.data.progress.remaining.length} unfinished</button>}</div>
              <div className="bar-prog"><i style={{ width: `${(progress.data.progress.done / progress.data.progress.total) * 100}%` }} /></div>
              {stopped && <span className="muted">{stopped.state === 'cancelled' ? 'Cancelled.' : 'Stopped.'} Finished pictures are kept and are not redrawn.{stopped.error?.message ? ` ${stopped.error.message}` : ''}</span>}
            </div>
          )}
          <ul className="ss-list">
            {scenes.map((s) => {
              const sk = sketches.data?.[s.index];
              const rec = animated.data?.[s.index];
              const job = jobFor(s.scene_id);
              return (
                <li key={s.scene_id}>
                  <div className="row gap wrap"><b className="grow">{s.index + 1}. {s.title}</b>
                    <Pill tone={s.direction === 'animated' ? 'info' : 'neutral'}>{s.direction === 'unplanned' ? 'no direction' : s.direction}</Pill>
                    <StateBadge state={s.state as never} /></div>
                  <div className="ss-steps small" role="group" aria-label={`Scene ${s.index + 1} stages`}>
                    <span>Artwork {mark(!!sk?.asset_id || !!rec?.svg)}</span>
                    {s.direction !== 'static' && <><span>Rigging {mark(!!rec?.rig)}</span><span>Motion {mark(!!rec?.animation)}</span></>}
                    <span>Approved {mark(s.state === 'approved')}</span>
                  </div>
                  {s.stale.length > 0 && <p className="small ss-warn">Out of step with its plan: {s.stale.join('. ')}.{s.artwork_kept ? ' Artwork can be kept.' : ''}</p>}
                  {job && (
                    <div className="row gap wrap small">
                      <span className="grow">{job.state === 'queued' ? 'Waiting' : 'Working'} · {elapsed(job.created_at)}{job.message ? ` · ${job.message}` : ''}</span>
                      <button className="btn btn-sm btn-danger" onClick={() => cancel(job)}>Cancel</button>
                    </div>
                  )}
                  <a className="small" href={`#/p/${projectId}/visuals#scene${s.index + 1}`} onClick={() => setOpen(false)}>Open scene</a>
                </li>
              );
            })}
          </ul>
          <a className="btn btn-sm" href={`#/p/${projectId}/visuals`} onClick={() => setOpen(false)}>Open Visuals &amp; Animation</a>
        </div>
      )}
    </div>
  );
}
