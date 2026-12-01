import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import { api } from '../api';
import { useAsync } from '../hooks';
import { Btn, Pill, fmtSec } from '../ui';
import { motionProtection, trackLock } from '../../../shared/src/motion-ops';
import type { EditorOp, IsWithin, OpMotion, OpTrack } from '../../../shared/src/motion-ops';
import type { KeyRef } from './motion-editor/Inspector';
import { SLOTS, segmentWindows } from '../../../shared/src/motion-segments';
import type { Effect, Slot, Window } from '../../../shared/src/motion-segments';
import { SLOT_LABEL } from './motion-editor/SegmentsPanel';

interface Key { time: number; value: unknown; ease?: string }
interface Item { id: string; label: string; start: number; end: number; keys: Key[]; loops?: boolean; source: string; target?: string }
interface Timeline { duration: number; lanes: { lane: string; label: string; items: Item[] }[]; continuity: { loopable: boolean; open_tracks: string[]; scene_seconds: number | null; motion_vs_scene: number | null } }
interface Timing { estimate_seconds: number | null; motion_seconds: number | null; tolerance: number; narration: { lang: string; seconds: number; delta: number | null; needs_retime: boolean; can_retime: boolean }[] }
type Drag =
  | { kind: 'key'; track: OpTrack; from: number; to: number; x: number; moved: boolean }
  | { kind: 'shift' | 'start' | 'end'; track: OpTrack; offset: number; start: number; end: number; x: number; moved: boolean };

interface SegmentDrag { target: string; slot: Slot; edge: 'move' | 'start' | 'end'; from: Window; at: Window; x: number; moved: boolean }

/** Where the track actually changes, read from its keys. */
const span = (track: OpTrack) => ({ start: track.keys[0].time, end: track.keys.at(-1)!.time });

/**
 * One timeline for the scene's motion: body, face, clothing, objects, environment, camera, narration and sound on a shared
 * time axis, with every keyframe marked. Lanes group the layers; each layer opens into its property tracks. Keys and
 * track segments move with the pointer or the keyboard, and one finished drag is one saved edit. When real narration
 * differs from the motion's length, it offers an undoable retime; it never redraws anything.
 */
export function MotionLanes({ path, revision, busy, onRetime, motion, isWithin, name, playhead, onSeek, zoom, snap, fps, selection, onSelect, selectedKey, onSelectKey, onOps }: {
  path: string; revision?: string; busy: boolean; onRetime: (seconds: number) => void;
  motion: OpMotion; isWithin: IsWithin; name: (target: string) => string;
  playhead: number; onSeek: (time: number) => void; zoom: number; snap: boolean; fps: number;
  selection: string[]; onSelect: (ids: string[]) => void; selectedKey: KeyRef | null; onSelectKey: (key: KeyRef | null) => void; onOps: (ops: EditorOp[]) => void;
}) {
  const [drag, setDrag] = useState<Drag | null>(null);
  const live = useRef<Drag | null>(null);
  const [segmentDrag, setSegmentDrag] = useState<SegmentDrag | null>(null);
  const liveSegment = useRef<SegmentDrag | null>(null);
  const [cameraDrag, setCameraDrag] = useState<{ from: number; to: number; x: number; moved: boolean } | null>(null);
  const liveCamera = useRef<{ from: number; to: number; x: number; moved: boolean } | null>(null);
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const scroller = useRef<HTMLDivElement>(null);
  const tl = useAsync(() => api.get<Timeline>(`${path}/motion-timeline`), [path, revision]);
  const timing = useAsync(() => api.get<Timing>(`${path}/motion-timing`), [path, revision]);
  const duration = motion.duration || 1;
  const protection = useMemo(() => motionProtection(motion.tracks, isWithin), [motion.tracks, isWithin]);
  const pos = (t: number) => `${Math.max(0, Math.min(100, (t / duration) * 100))}%`;
  const off = (timing.data?.narration ?? []).filter((n) => n.needs_retime);

  // keep the playhead in view while it runs through a zoomed timeline
  useEffect(() => {
    const el = scroller.current;
    if (!el || zoom <= 1) return;
    const head = el.querySelector<HTMLElement>('.ml-ruler .motion-editor-playhead');
    if (!head) return;
    const x = head.offsetLeft + (head.offsetParent as HTMLElement).offsetLeft, label = 150;
    if (x < el.scrollLeft + label || x > el.scrollLeft + el.clientWidth - 8) el.scrollLeft = Math.max(0, x - label - 24);
  }, [playhead, zoom]);

  const trackAt = (e: ReactPointerEvent) => (e.currentTarget as HTMLElement).closest<HTMLElement>('.ml-track')!.getBoundingClientRect();
  const timeAt = (clientX: number, r: DOMRect) => Math.max(0, Math.min(duration, ((clientX - r.left) / r.width) * duration));
  /** Pull a time to the playhead, another key or the ends when close, else to the frame grid. */
  const snapped = (t: number, width: number, ignore?: OpTrack) => {
    if (!snap) return Math.round(t * 1000) / 1000;
    const near = [0, duration, playhead, ...motion.tracks.filter((x) => x !== ignore).flatMap((x) => x.keys.map((k) => k.time))]
      .map((v) => ({ v, d: Math.abs(v - t) })).filter((x) => (x.d / duration) * width < 6).sort((a, b) => a.d - b.d)[0];
    return Math.round(Math.max(0, Math.min(duration, near ? near.v : Math.round(t * fps) / fps)) * 10000) / 10000;
  };

  const begin = (e: ReactPointerEvent, next: Drag) => {
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    live.current = next;
    setDrag(next);
  };
  const move = (e: ReactPointerEvent) => {
    const d = live.current;
    if (!d) return;
    const moved = d.moved || Math.abs(e.clientX - d.x) > 3;
    if (!moved) return;
    const r = trackAt(e);
    let next: Drag;
    if (d.kind === 'key') next = { ...d, moved, to: snapped(timeAt(e.clientX, r), r.width, d.track) };
    else {
      const from = span(d.track), delta = ((e.clientX - d.x) / r.width) * duration;
      if (d.kind === 'shift') {
        const length = from.end - from.start;
        const start = Math.max(0, Math.min(duration - length, snapped(from.start + delta, r.width, d.track)));
        next = { ...d, moved, offset: start - from.start, start, end: start + length };
      } else if (d.kind === 'start') next = { ...d, moved, start: Math.min(from.end - 0.05, snapped(from.start + delta, r.width, d.track)) };
      else next = { ...d, moved, end: Math.max(from.start + 0.05, snapped(from.end + delta, r.width, d.track)) };
    }
    live.current = next;
    setDrag(next);
  };
  const finish = () => {
    const d = live.current;
    live.current = null;
    setDrag(null);
    if (!d) return;
    if (d.kind === 'key') {
      if (d.moved && Math.abs(d.to - d.from) > 1e-3) { onOps([{ op: 'move-key', trackId: d.track.id!, from: d.from, to: d.to }]); onSelectKey({ trackId: d.track.id!, time: d.to }); onSeek(d.to); }
      else { onSelectKey({ trackId: d.track.id!, time: d.from }); onSeek(d.from); }
    } else if (d.moved) {
      if (d.kind === 'shift') { if (Math.abs(d.offset) > 1e-3) onOps([{ op: 'shift-track', trackId: d.track.id!, offset: d.offset }]); }
      else onOps([{ op: 'trim-track', trackId: d.track.id!, start: d.start, end: d.end }]);
    }
  };
  const cancel = () => { live.current = null; setDrag(null); };
  const dragging = { onPointerMove: move, onPointerUp: finish, onPointerCancel: cancel, onLostPointerCapture: cancel };

  const scrub = {
    onPointerDown: (e: ReactPointerEvent) => { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); onSeek(snapped(timeAt(e.clientX, e.currentTarget.getBoundingClientRect()), e.currentTarget.getBoundingClientRect().width)); },
    onPointerMove: (e: ReactPointerEvent) => { if ((e.currentTarget as HTMLElement).hasPointerCapture(e.pointerId)) { const r = e.currentTarget.getBoundingClientRect(); onSeek(snapped(timeAt(e.clientX, r), r.width)); } },
  };
  const head = <i className="motion-editor-playhead" aria-hidden="true" style={{ left: pos(playhead) }} />;

  /** How far a segment may travel before it would meet a neighbour with fixed timing. */
  const room = (target: string, slot: Slot): Window => {
    const subject = motion.segments![target], w = segmentWindows(subject, duration);
    const fixedMain = subject.main && (subject.main.start !== undefined || subject.main.duration !== undefined) ? w.main : undefined;
    if (slot === 'intro') return { start: 0, end: fixedMain?.start ?? w.outro?.start ?? duration };
    if (slot === 'outro') return { start: fixedMain?.end ?? w.intro?.end ?? 0, end: duration };
    return { start: w.intro?.end ?? 0, end: w.outro?.start ?? duration };
  };
  const writeSegment = (target: string, slot: Slot, at: Window) => {
    const subject = motion.segments![target];
    const { delay: _delay, ...effect } = subject[slot]!;
    const round = (x: number) => Math.round(x * 10000) / 10000;
    onOps([{ op: 'segment', target, slot, effect: { ...effect, start: round(at.start), duration: round(at.end - at.start) } as Effect }]);
  };
  const shifted = (d: Pick<SegmentDrag, 'edge' | 'from' | 'target' | 'slot'>, delta: number, snap_: (t: number) => number): Window => {
    const limit = room(d.target, d.slot), length = d.from.end - d.from.start;
    if (d.edge === 'move') {
      const start = Math.max(limit.start, Math.min(limit.end - length, snap_(d.from.start + delta)));
      return { start, end: start + length };
    }
    if (d.edge === 'start') return { start: Math.max(limit.start, Math.min(d.from.end - 0.05, snap_(d.from.start + delta))), end: d.from.end };
    return { start: d.from.start, end: Math.min(limit.end, Math.max(d.from.start + 0.05, snap_(d.from.end + delta))) };
  };
  const segmentHandlers = (target: string, slot: Slot, edge: SegmentDrag['edge'], from: Window) => busy ? {} : {
    onPointerDown: (e: ReactPointerEvent) => {
      e.stopPropagation();
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      onSelect([target]);
      liveSegment.current = { target, slot, edge, from, at: from, x: e.clientX, moved: false };
      setSegmentDrag(liveSegment.current);
    },
    onPointerMove: (e: ReactPointerEvent) => {
      const d = liveSegment.current;
      if (!d || (!d.moved && Math.abs(e.clientX - d.x) <= 3)) return;
      e.stopPropagation();
      const r = trackAt(e);
      liveSegment.current = { ...d, moved: true, at: shifted(d, ((e.clientX - d.x) / r.width) * duration, (t) => snapped(t, r.width)) };
      setSegmentDrag(liveSegment.current);
    },
    onPointerUp: (e: ReactPointerEvent) => {
      e.stopPropagation();
      const d = liveSegment.current;
      liveSegment.current = null; setSegmentDrag(null);
      if (d?.moved && (Math.abs(d.at.start - d.from.start) > 1e-3 || Math.abs(d.at.end - d.from.end) > 1e-3)) writeSegment(d.target, d.slot, d.at);
    },
    onPointerCancel: () => { liveSegment.current = null; setSegmentDrag(null); },
    onLostPointerCapture: () => { liveSegment.current = null; setSegmentDrag(null); },
    onKeyDown: (e: ReactKeyboardEvent) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault(); e.stopPropagation();
      const at = shifted({ target, slot, edge, from }, (e.key === 'ArrowRight' ? 1 : -1) / fps, (t) => t);
      if (Math.abs(at.start - from.start) > 1e-4 || Math.abs(at.end - from.end) > 1e-4) writeSegment(target, slot, at);
    },
  };
  const segmentRows = Object.entries(motion.segments ?? {}).map(([target, subject]) => {
    const windows = segmentWindows(subject, duration);
    return <div key={target} className={`ml-row ml-segments${selection.includes(target) ? ' on' : ''}`}>
      <button type="button" className="ml-label" title={target} onClick={() => onSelect([target])}><span className="ml-prop">{name(target)}</span></button>
      <span className="ml-track">
        {head}
        {SLOTS.filter((slot) => windows[slot]).map((slot) => {
          const from = windows[slot]!, d = segmentDrag && segmentDrag.target === target && segmentDrag.slot === slot ? segmentDrag : null, at = d?.at ?? from;
          const label = `${name(target)} ${SLOT_LABEL[slot]}`;
          return <span key={slot} className={`ml-segment ml-segment-${slot}`} role="slider" tabIndex={0} aria-label={`${label}: ${subject[slot]!.preset}`} aria-valuemin={0} aria-valuemax={duration} aria-valuenow={Number(from.start.toFixed(2))}
            title={`${SLOT_LABEL[slot]} · ${subject[slot]!.preset} · ${at.start.toFixed(2)}–${at.end.toFixed(2)}s`} style={{ left: pos(at.start), width: `calc(${pos(at.end)} - ${pos(at.start)})` }}
            {...segmentHandlers(target, slot, 'move', from)}>
            <small>{SLOT_LABEL[slot]}</small>
            {(['start', 'end'] as const).map((side) => <i key={side} className={`ml-edge ml-edge-${side}`} role="slider" tabIndex={0} aria-label={`${label} ${side}`} aria-valuemin={0} aria-valuemax={duration} aria-valuenow={Number(from[side].toFixed(2))} {...segmentHandlers(target, slot, side, from)} />)}
          </span>;
        })}
      </span>
    </div>;
  });

  const propertyRow = (track: OpTrack, label: string) => {
    const locked = trackLock(track, protection);
    const hidden = track.property === 'visibility';
    const canEdit = !busy && !locked && !hidden;
    const d = drag && drag.track.id === track.id ? drag : null;
    const from = span(track);
    const bar = d && d.kind !== 'key' ? { start: d.start, end: d.end } : from;
    return <div key={track.id} className={`ml-row${selection.includes(track.target) ? ' on' : ''}`}>
      <button type="button" className="ml-label" title={locked ?? `${track.target} · ${track.property}`} onClick={() => onSelect([track.target])}>
        <span className="ml-prop">{label}</span>{locked && <span aria-label="Protected"> 🔒</span>}
      </button>
      <span className="ml-track" onPointerDown={(e) => { if (e.target === e.currentTarget) { onSelect([track.target]); onSelectKey(null); onSeek(snapped(timeAt(e.clientX, e.currentTarget.getBoundingClientRect()), e.currentTarget.getBoundingClientRect().width)); } }}>
        {head}
        <span className={`ml-span${canEdit ? ' ml-drag' : ''}`} style={{ left: pos(bar.start), width: `calc(${pos(bar.end)} - ${pos(bar.start)})` }}
          title={canEdit ? 'Drag to move this track; drag an end to trim it' : locked ?? undefined}
          onPointerDown={canEdit ? (e) => { onSelect([track.target]); begin(e, { kind: 'shift', track, offset: 0, ...from, x: e.clientX, moved: false }); } : undefined} {...(canEdit ? dragging : {})}>
          {canEdit && (['start', 'end'] as const).map((side) => <i key={side} className={`ml-trim ml-trim-${side}`} role="slider" tabIndex={0} aria-label={`${label} ${side}`} aria-valuemin={0} aria-valuemax={duration} aria-valuenow={Number(from[side].toFixed(2))}
            onPointerDown={(e) => begin(e, { kind: side, track, offset: 0, ...from, x: e.clientX, moved: false })} {...dragging}
            onKeyDown={(e) => {
              if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
              e.preventDefault(); e.stopPropagation();
              const next = { ...from, [side]: Math.max(0, Math.min(duration, from[side] + (e.key === 'ArrowRight' ? 1 : -1) / fps)) };
              onOps([{ op: 'trim-track', trackId: track.id!, ...next }]);
            }} />)}
        </span>
        {track.keys.map((k, i) => {
          const shift = d?.kind === 'shift' ? d.offset : 0;
          const at = d?.kind === 'key' && Math.abs(d.from - k.time) < 1e-3 ? d.to
            : d && (d.kind === 'start' || d.kind === 'end') ? d.start + ((k.time - from.start) / (from.end - from.start)) * (d.end - d.start) : k.time + shift;
          const on = selectedKey?.trackId === track.id && Math.abs(selectedKey!.time - k.time) < 1e-3;
          return <b key={i} className={`ml-key${on ? ' on' : ''}${canEdit ? ' ml-drag' : ''}`} role="slider" tabIndex={0}
            aria-label={`${label} key ${i + 1} at ${fmtSec(k.time)}${locked ? ', protected' : ''}`} aria-valuenow={Number(k.time.toFixed(2))} aria-valuemin={0} aria-valuemax={duration}
            style={{ left: pos(at) }} title={`${k.time.toFixed(2)}s${k.ease ? ` · ${k.ease}` : ''}`}
            onPointerDown={canEdit ? (e) => { onSelect([track.target]); begin(e, { kind: 'key', track, from: k.time, to: k.time, x: e.clientX, moved: false }); } : (e) => { e.stopPropagation(); onSelect([track.target]); onSelectKey({ trackId: track.id!, time: k.time }); onSeek(k.time); }}
            {...(canEdit ? dragging : {})}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); onSelect([track.target]); onSelectKey({ trackId: track.id!, time: k.time }); onSeek(k.time); return; }
              if (!canEdit || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
              e.preventDefault(); e.stopPropagation();
              const to = Math.max(0, Math.min(duration, k.time + ((e.key === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? 10 : 1)) / fps));
              onOps([{ op: 'move-key', trackId: track.id!, from: k.time, to }]); onSelectKey({ trackId: track.id!, time: to }); onSeek(to);
            }} />;
        })}
      </span>
    </div>;
  };

  // The server sorts saved tracks into lanes; tracks made since the last load are listed as new until it answers.
  const laneOf = new Map<string, string>();
  for (const lane of tl.data?.lanes ?? []) for (const item of lane.items) if (item.source === 'motion') laneOf.set(item.id, lane.lane);
  const lanes = [...(tl.data?.lanes ?? []), { lane: 'new', label: 'New', items: [] as Item[] }];
  const toggle = (id: string) => setClosed((old) => { const next = new Set(old); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const steps = Math.min(40, Math.max(2, Math.round(4 * zoom)));

  return (
    <div className="ml-wrap" aria-label="Motion timeline">
      {off.map((n) => (
        <div key={n.lang} className="notice warn row gap wrap small" role="status">
          <span className="grow">Narration ({n.lang}) is {fmtSec(n.seconds)} but this motion is {fmtSec(timing.data!.motion_seconds ?? 0)}. {n.can_retime ? 'Retiming keeps the artwork and every keyframe value, and you can undo it.' : 'That is too far apart to retime; regenerate the motion for this length.'}</span>
          <Btn small kind="primary" disabled={busy || !n.can_retime} onClick={() => onRetime(n.seconds)}>Retime motion to {fmtSec(n.seconds)}</Btn>
        </div>
      ))}
      <div className="ml-scroll" ref={scroller}>
        <div className="ml" role="group" aria-label="Motion tracks" style={{ width: `${zoom * 100}%` }}>
          <div className="ml-row ml-ruler">
            <span className="ml-label small muted">Time</span>
            <span className="ml-track" role="slider" tabIndex={0} aria-label="Timeline playhead" aria-valuemin={0} aria-valuemax={duration} aria-valuenow={Number(playhead.toFixed(2))} {...scrub}
              onKeyDown={(e) => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); e.stopPropagation(); onSeek(playhead + (e.key === 'ArrowRight' ? 1 : -1) / fps); } }}>
              {Array.from({ length: steps + 1 }, (_, i) => <small key={i} className="ml-tick" style={{ left: pos((duration * i) / steps) }}>{((duration * i) / steps).toFixed(1)}</small>)}
              {head}
            </span>
          </div>
          {segmentRows.length > 0 && <div className="ml-lane">
            <div className="ml-row ml-head"><button type="button" className="ml-label" aria-expanded={!closed.has('segments')} onClick={() => toggle('segments')}>{closed.has('segments') ? '▸' : '▾'} Intro · Main · Outro</button><span /></div>
            {!closed.has('segments') && segmentRows}
          </div>}
          {motion.view && <div className="ml-lane">
            <div className="ml-row"><span className="ml-label"><b>Camera keys</b></span>
              <span className="ml-track">{head}{motion.view.keys.map((k) => {
                const at = cameraDrag && Math.abs(cameraDrag.from - k.time) < 1e-3 ? cameraDrag.to : k.time;
                const finishCamera = () => {
                  const d = liveCamera.current; liveCamera.current = null; setCameraDrag(null);
                  if (!d) return;
                  if (d.moved && Math.abs(d.to - d.from) > 1e-3) { onOps([{ op: 'view-move', from: d.from, to: d.to }]); onSeek(d.to); } else onSeek(d.from);
                };
                return <b key={k.time} className="ml-key ml-drag" role="slider" tabIndex={0} aria-label={`Camera key at ${fmtSec(k.time)}`} aria-valuemin={0} aria-valuemax={duration} aria-valuenow={Number(k.time.toFixed(2))} style={{ left: pos(at) }} title={`${k.time.toFixed(2)}s · zoom ${Math.round(k.zoom * 100)}%`}
                  onPointerDown={(e) => { e.stopPropagation(); if (busy) { onSeek(k.time); return; } (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); liveCamera.current = { from: k.time, to: k.time, x: e.clientX, moved: false }; setCameraDrag(liveCamera.current); }}
                  onPointerMove={(e) => { const d = liveCamera.current; if (!d || (!d.moved && Math.abs(e.clientX - d.x) <= 3)) return; const r = trackAt(e); liveCamera.current = { ...d, moved: true, to: snapped(timeAt(e.clientX, r), r.width) }; setCameraDrag(liveCamera.current); }}
                  onPointerUp={finishCamera} onPointerCancel={() => { liveCamera.current = null; setCameraDrag(null); }}
                  onKeyDown={(e) => {
                    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); e.stopPropagation(); if (!busy) onOps([{ op: 'view-delete', time: k.time }]); return; }
                    if (e.key === 'Enter') { e.preventDefault(); onSeek(k.time); return; }
                    if (busy || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
                    e.preventDefault(); e.stopPropagation();
                    onOps([{ op: 'view-move', from: k.time, to: Math.max(0, Math.min(duration, k.time + (e.key === 'ArrowRight' ? 1 : -1) / fps)) }]);
                  }} />;
              })}</span>
            </div>
          </div>}
          {lanes.map((lane) => {
            const own = motion.tracks.filter((t) => (laneOf.get(t.id!) ?? 'new') === lane.lane);
            const other = lane.items.filter((it) => it.source !== 'motion');
            if (!own.length && !other.length) return null;
            const targets = [...new Set(own.map((t) => t.target))];
            return <div key={lane.lane} className="ml-lane">
              <div className="ml-row ml-head"><button type="button" className="ml-label" aria-expanded={!closed.has(lane.lane)} onClick={() => toggle(lane.lane)}>{closed.has(lane.lane) ? '▸' : '▾'} {lane.label}</button><span /></div>
              {!closed.has(lane.lane) && <>
                {targets.map((target) => {
                  const tracks = own.filter((t) => t.target === target), id = `t:${target}`;
                  return <div key={target}>
                    <div className={`ml-row ml-subject${selection.includes(target) ? ' on' : ''}`}>
                      <span className="ml-label">
                        <button type="button" aria-label={`${closed.has(id) ? 'Expand' : 'Collapse'} ${name(target)} tracks`} aria-expanded={!closed.has(id)} onClick={() => toggle(id)}>{closed.has(id) ? '▸' : '▾'}</button>
                        <button type="button" title={target} onClick={() => onSelect([target])}>{name(target)}</button>
                      </span>
                      <span className="ml-track ml-summary">{head}{closed.has(id) && tracks.flatMap((t) => t.keys.map((k) => <b key={`${t.id}:${k.time}`} className="ml-key" style={{ left: pos(k.time) }} />))}</span>
                    </div>
                    {!closed.has(id) && tracks.map((t) => propertyRow(t, t.property))}
                  </div>;
                })}
                {other.map((it) => <div key={it.id} className={`ml-row ml-${it.source}`}>
                  <span className="ml-label small" title={it.label}>{it.label}</span>
                  <span className="ml-track">{head}{it.end > it.start && <span className="ml-span" style={{ left: pos(it.start), width: `calc(${pos(it.end)} - ${pos(it.start)})` }} />}</span>
                </div>)}
              </>}
            </div>;
          })}
        </div>
      </div>
      {tl.data && <div className="row gap wrap small">
        <Pill tone={tl.data.continuity.loopable ? 'good' : 'neutral'}>{tl.data.continuity.loopable ? 'Loops cleanly' : 'Does not return to its start'}</Pill>
        {timing.data && <span className="muted">Estimated {timing.data.estimate_seconds !== null ? fmtSec(timing.data.estimate_seconds) : 'n/a'} · motion {timing.data.motion_seconds !== null ? fmtSec(timing.data.motion_seconds) : 'n/a'}{(timing.data.narration ?? []).map((n) => ` · narration (${n.lang}) ${fmtSec(n.seconds)}`).join('')}</span>}
      </div>}
      {tl.error && <p className="muted small">Lane grouping and narration could not be loaded. <Btn small onClick={tl.reload}>Retry</Btn></p>}
    </div>
  );
}
