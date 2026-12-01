import { useRef, useState } from 'react';
import { api } from '../api';
import { useAsync } from '../hooks';
import { Btn, Pill, fmtSec } from '../ui';

interface Key { time: number; value: unknown; ease?: string }
interface Item { id: string; label: string; start: number; end: number; keys: Key[]; loops?: boolean; source: string }
interface Timeline { duration: number; lanes: { lane: string; label: string; items: Item[] }[]; continuity: { loopable: boolean; open_tracks: string[]; scene_seconds: number | null; motion_vs_scene: number | null } }
interface Timing { estimate_seconds: number | null; motion_seconds: number | null; tolerance: number; narration: { lang: string; seconds: number; delta: number | null; needs_retime: boolean; can_retime: boolean }[] }

/**
 * One timeline for the scene's motion: body, face, clothing, objects, environment, camera, narration and sound on a shared
 * time axis, with every keyframe marked. It shows saved data only. When real narration differs from the motion's length,
 * it offers an undoable retime (new draft revision, same artwork); it never redraws anything.
 */
export function MotionLanes({ path, revision, busy, onRetime, onMoveKey, playhead, onSeek }: { path: string; revision?: string; busy: boolean; onRetime: (seconds: number) => void; onMoveKey?: (trackId: string, keyIndex: number, time: number) => void; playhead?: number; onSeek?: (time: number) => void }) {
  const [drag, setDrag] = useState<{ id: string; i: number; t: number } | null>(null);
  const liveDrag = useRef<{ id: string; i: number; t: number } | null>(null);
  const tl = useAsync(() => api.get<Timeline>(`${path}/motion-timeline`), [path, revision]);
  const timing = useAsync(() => api.get<Timing>(`${path}/motion-timing`), [path, revision]);
  const data = tl.data;
  if (!data) return tl.error ? <p className="muted small">The motion timeline needs a saved animation.</p> : null;
  const pos = (t: number) => `${Math.max(0, Math.min(100, (t / (data.duration || 1)) * 100))}%`;
  const off = (timing.data?.narration ?? []).filter((n) => n.needs_retime);
  return (
    <details className="stack" open aria-label="Motion timeline">
      <summary>Motion timeline · {fmtSec(data.duration)}</summary>
      {timing.data && <p className="muted small" style={{ margin: 0 }}>Estimated {timing.data.estimate_seconds !== null ? fmtSec(timing.data.estimate_seconds) : 'n/a'} · motion {timing.data.motion_seconds !== null ? fmtSec(timing.data.motion_seconds) : 'n/a'}{(timing.data.narration ?? []).map((n) => ` · narration (${n.lang}) ${fmtSec(n.seconds)}`).join('')}</p>}
      {off.map((n) => (
        <div key={n.lang} className="notice warn row gap wrap" role="status">
          <span className="grow">Narration ({n.lang}) is {fmtSec(n.seconds)} but this motion is {fmtSec(timing.data!.motion_seconds ?? 0)}. {n.can_retime ? 'Retiming keeps the artwork and every keyframe value, and you can undo it.' : 'That is too far apart to retime; regenerate the motion for this length.'}</span>
          <Btn small kind="primary" disabled={busy || !n.can_retime} onClick={() => onRetime(n.seconds)}>Retime motion to {fmtSec(n.seconds)}</Btn>
        </div>
      ))}
      {onSeek && <div className="motion-editor-ruler">
        <span className="small">Timeline playhead · {fmtSec(playhead ?? 0)} / {fmtSec(data.duration)}</span>
        <input type="range" aria-label="Scrub motion timeline" min={0} max={data.duration || 0} step={0.02} value={Math.min(data.duration, playhead ?? 0)} onChange={e => onSeek(Number(e.target.value))} />
        <div className="motion-editor-ticks" aria-hidden="true">{Array.from({ length: 5 }, (_, i) => <span key={i}>{fmtSec(data.duration * i / 4)}</span>)}</div>
      </div>}
      <div className="ml" role="group" aria-label="Motion lanes">
        {data.lanes.map((lane) => (
          <div key={lane.lane} className="ml-row">
            <div className="ml-head"><b>{lane.label}</b><span className="muted small">{lane.items.length || 'none'}</span></div>
            <div className="ml-body">
              {lane.items.length === 0 && <span className="ml-empty small muted">Nothing here</span>}
              {lane.items.map((it) => (
                <div key={it.id} className={`ml-item ml-${it.source}`} title={`${it.label}${it.loops ? ' · returns to its start' : ''}`}>
                  <span className="ml-label small">{it.label}</span>
                  <span className="ml-track" onPointerDown={onSeek ? e => {
                    if (e.target !== e.currentTarget && !(e.target instanceof HTMLElement && e.target.classList.contains('ml-span'))) return;
                    const r = e.currentTarget.getBoundingClientRect();
                    if (r.width > 0) onSeek(Math.max(0, Math.min(data.duration, (e.clientX - r.left) / r.width * data.duration)));
                  } : undefined}>
                    {onSeek && <i className="motion-editor-playhead" aria-hidden="true" style={{ left: pos(playhead ?? 0) }} />}
                    {it.end > it.start && <i className="ml-span" style={{ left: pos(it.start), width: `calc(${pos(it.end)} - ${pos(it.start)})` }} />}
                    {it.keys.map((k, i) => {
                      const canDrag = !!onMoveKey && it.source === 'motion' && !busy;
                      const live = drag && drag.id === it.id && drag.i === i ? drag.t : k.time;
                      return <b key={i} className="ml-key" role={canDrag ? 'slider' : undefined} aria-label={canDrag ? `${it.label} key ${i + 1} at ${fmtSec(k.time)}` : undefined} aria-valuenow={canDrag ? Number(k.time.toFixed(2)) : undefined} aria-valuemin={canDrag ? 0 : undefined} aria-valuemax={canDrag ? data.duration : undefined} tabIndex={canDrag ? 0 : undefined}
                        style={{ left: pos(live), ...(canDrag ? { cursor: 'ew-resize', touchAction: 'none', width: 8, marginLeft: -4 } : {}) }} title={`${fmtSec(k.time)}${k.ease ? ` · ${k.ease}` : ''}${canDrag ? ' · drag to move, or use the arrow keys' : ''}`}
                        onPointerDown={canDrag ? (e) => { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); liveDrag.current = { id: it.id, i, t: k.time }; setDrag(liveDrag.current); } : undefined}
                        onPointerMove={canDrag ? (e) => { if (!liveDrag.current || liveDrag.current.id !== it.id || liveDrag.current.i !== i) return; const r = (e.currentTarget.parentElement as HTMLElement).getBoundingClientRect(); if (r.width <= 0) return; const t = Math.min(data.duration, Math.round(Math.max(0, Math.min(data.duration, ((e.clientX - r.left) / r.width) * data.duration)) * 20) / 20); liveDrag.current = { id: it.id, i, t }; setDrag(liveDrag.current); } : undefined}
                        onPointerUp={canDrag ? () => { const last = liveDrag.current; liveDrag.current = null; setDrag(null); if (last && Math.abs(last.t - k.time) > 0.04) { onSeek?.(last.t); onMoveKey!(it.id, i, last.t); } else onSeek?.(k.time); } : undefined}
                        onPointerCancel={canDrag ? () => { liveDrag.current = null; setDrag(null); } : undefined}
                        onLostPointerCapture={canDrag ? () => { liveDrag.current = null; setDrag(null); } : undefined}
                        onKeyDown={canDrag ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSeek?.(k.time); return; } if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return; e.preventDefault(); onMoveKey!(it.id, i, Math.max(0, Math.min(data.duration, Math.round((k.time + (e.key === 'ArrowRight' ? 0.1 : -0.1)) * 10) / 10))); } : undefined} />;
                    })}
                  </span>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
      <div className="row gap wrap small">
        <Pill tone={data.continuity.loopable ? 'good' : 'neutral'}>{data.continuity.loopable ? 'Loops cleanly' : 'Does not return to its start'}</Pill>
        {data.continuity.motion_vs_scene !== null && Math.abs(data.continuity.motion_vs_scene) > 0.25 && <span className="muted">The motion is {Math.abs(data.continuity.motion_vs_scene).toFixed(1)}s {data.continuity.motion_vs_scene < 0 ? 'shorter' : 'longer'} than the scene.</span>}
      </div>
    </details>
  );
}
