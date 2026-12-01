import './motion-editor.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import { ask, askText } from '../../ask';
import { Btn, Icon, useToast } from '../../ui';
import { MotionLanes } from '../MotionLanes';
import { KEYABLE, applyMotionOps } from '../../../../shared/src/motion-ops';
import type { EditorOp, OpKey } from '../../../../shared/src/motion-ops';
import { sampleNumber } from '../../../../shared/src/motion-eval';
import { readArtwork } from './artwork';
import type { RigJoint } from './artwork';
import { Stage, PRESET_DRAG } from './Stage';
import type { Guides, StageView } from './Stage';
import { SubjectsPanel } from './SubjectsPanel';
import { TimingTab, TrackSummary, TransformTab } from './Inspector';
import { SegmentsPanel, newEffect, segmentOp } from './SegmentsPanel';
import { PresetsPanel, useSubjectPresets } from './PresetsPanel';
import { ControlsPanel } from './ControlsPanel';
import { CameraPanel, shotOps } from './CameraPanel';
import { ChecksPanel } from './ChecksPanel';
import { RigPanel } from './RigPanel';
import type { RigChange } from './RigPanel';
import { VersionsMenu } from './VersionsMenu';
import type { Viewing } from './VersionsMenu';
import { api } from '../../api';
import { ProposalBar } from './Proposal';
import type { Proposal } from './Proposal';
import type { Check } from './checksApi';
import type { Slot } from '../../../../shared/src/motion-segments';
import type { KeyRef } from './Inspector';
import type { EditMode } from './gestures';
import { useMotionDraft } from './useMotionDraft';
import type { DraftRecord } from './useMotionDraft';

const TABS = { transform: 'Transform', animation: 'Animation', motion: 'Motion', camera: 'Camera', rig: 'Rig', checks: 'Checks' } as const;
export type EditorTab = keyof typeof TABS;
export type EditorSlots = Partial<Record<EditorTab, ReactNode>>;
const PRESETS = { float: 'Gentle float', sway: 'Rigged sway', breathing: 'Breathing', blink: 'Blinking' } as const;
const SPEEDS = [0.25, 0.5, 1, 1.5, 2];
interface Layout { left: number; right: number; bottom: number; showLeft: boolean; showRight: boolean; showBottom: boolean; advanced: boolean }
const LAYOUT: Layout = { left: 240, right: 300, bottom: 260, showLeft: true, showRight: true, showBottom: true, advanced: false };
const stored = <T extends object>(key: string, fallback: T): T => { try { return { ...fallback, ...JSON.parse(localStorage.getItem(key) ?? '{}') }; } catch { return fallback; } };
const keep = (key: string, value: unknown) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* a convenience only */ } };

export function MotionEditor({ path, listPath, index, record, svg, joints, fps, busy, slots, approval, onSaved, onRetime, onPreset, onTime, onPending, onAskAI, artworkApproved, onReviewArtwork }: {
  path: string; listPath: string; index: number; record: DraftRecord; svg: string; joints: RigJoint[]; fps: number;
  /** A job or another edit is running for this scene. */
  busy: boolean;
  /** Existing local tools, shown in the matching tab. */
  slots: EditorSlots; approval: ReactNode;
  onSaved: () => void; onRetime: (seconds: number) => void; onPreset: (preset: string, target: string) => void;
  /** The playhead has come to rest, so the rendered frame for approval can follow. */
  onTime: (seconds: number) => void; onPending: (pending: boolean) => void;
  /** The explicit, confirmed AI correction, offered only where no rule can help. */
  onAskAI?: (instruction: string) => void;
  artworkApproved: boolean; onReviewArtwork: () => void;
}) {
  const artwork = useMemo(() => readArtwork(svg, joints), [svg, joints]);
  const isWithin = useCallback((a: string, b: string) => artwork?.isWithin(a, b) ?? false, [artwork]);
  const draft = useMotionDraft({ path, index, listPath, record, isWithin, joints, onSaved });
  const [liveOps, setLive] = useState<EditorOp[] | null>(null);
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [final, setFinal] = useState(false);
  const [viewing, setViewing] = useState<Viewing | null>(null);
  const narrow = useMedia('(max-width: 900px)');
  const [sheet, setSheet] = useState<'layers' | 'properties' | 'timeline' | null>('properties');
  // what is on screen: the saved motion, then an unsaved preview, then the drag in progress
  const edited = useMemo(() => [proposal?.ops, liveOps].reduce((m, ops) => {
    if (!ops?.length) return m;
    try { return applyMotionOps(m, ops, isWithin); } catch { return m; }
  }, draft.motion), [draft.motion, proposal, liveOps, isWithin]);
  // while an earlier revision is being viewed, the stage and timeline show it and nothing can be edited
  const motion = viewing?.motion ?? edited;
  // a preview belongs to the motion it was computed from
  useEffect(() => { setProposal(null); setViewing(null); }, [draft.revision]);
  // another window or tool may have saved meanwhile; looking again on return avoids editing a stale revision
  const savedRef = useRef(onSaved);
  savedRef.current = onSaved;
  useEffect(() => {
    const look = () => { if (document.visibilityState === 'visible') savedRef.current(); };
    window.addEventListener('focus', look);
    document.addEventListener('visibilitychange', look);
    return () => { window.removeEventListener('focus', look); document.removeEventListener('visibilitychange', look); };
  }, []);
  const duration = motion.duration;

  const { push, fail } = useToast();
  const root = useRef<HTMLElement>(null);
  const [selection, setSelection] = useState<string[]>([]);
  const [selectedKey, setSelectedKey] = useState<KeyRef | null>(null);
  const [clipboard, setClipboard] = useState<{ target: string; property: string; key: OpKey; pivot?: [number, number] }>();
  const [tab, setTab] = useState<EditorTab>('transform');
  const [mode, setMode] = useState<EditMode>('base');
  const [layout, setLayout] = useState<Layout>(() => stored('wander-motion-layout', LAYOUT));
  const [guides, setGuides] = useState<Guides>(() => stored('wander-motion-guides', { safe: true, align: true, grid: false, paths: true, snap: true, boxes: false, onion: false, ends: false, trail: false }));
  const [locked, setLocked] = useState<Set<string>>(() => new Set(stored<{ ids: string[] }>(`wander-motion-locks:${path}`, { ids: [] }).ids));
  const [isolated, setIsolated] = useState<Set<string> | null>(null);
  const [panning, setPanning] = useState(false);
  const [view, setView] = useState<StageView>({ zoom: 1, x: 0, y: 0 });
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [loop, setLoop] = useState(true);
  const [speed, setSpeed] = useState(1);
  const [timelineZoom, setTimelineZoom] = useState(1);
  const [fullscreen, setFullscreen] = useState(false);
  /** Fills the window where the browser offers no element fullscreen (embedded views, some phones). */
  const [maximized, setMaximized] = useState(false);
  const toggleFullscreen = async () => {
    if (maximized) { setMaximized(false); return; }
    if (document.fullscreenElement) { await document.exitFullscreen().catch(fail); return; }
    const element = root.current;
    if (!element?.requestFullscreen || !document.fullscreenEnabled) { setMaximized(true); return; }
    // some hosts neither grant nor refuse the request, so a short wait decides
    await Promise.race([element.requestFullscreen().catch(() => {}), new Promise((done) => setTimeout(done, 600))]);
    if (document.fullscreenElement !== element) setMaximized(true);
  };
  const pivotRef = useRef<((id: string) => [number, number] | null) | null>(null);
  const centreRef = useRef<((id: string) => [number, number] | null) | null>(null);
  const clock = useRef(0);
  clock.current = time;

  useEffect(() => keep('wander-motion-layout', layout), [layout]);
  useEffect(() => keep('wander-motion-guides', guides), [guides]);
  useEffect(() => keep(`wander-motion-locks:${path}`, { ids: [...locked] }), [locked, path]);
  useEffect(() => { onPending(draft.pending || draft.recovery.length > 0); }, [draft.pending, draft.recovery.length]);
  useEffect(() => () => onPending(false), []);
  useEffect(() => { if (time > duration) setTime(duration); }, [duration, time]);
  useEffect(() => { if (!playing) onTime(time); }, [time, playing]);
  useEffect(() => { // a layer or key that no longer exists is let go
    setSelection((old) => (old.every((id) => artwork?.nodes.has(id)) ? old : old.filter((id) => artwork?.nodes.has(id))));
    setSelectedKey((k) => (k && motion.tracks.some((t) => t.id === k.trackId && t.keys.some((x) => Math.abs(x.time - k.time) < 1e-3)) ? k : null));
  }, [artwork, draft.motion]);

  useEffect(() => {
    if (!playing) return;
    let frame = 0, last = performance.now(), at = clock.current >= duration - 1e-3 ? 0 : clock.current;
    const tick = (now: number) => {
      at += ((now - last) / 1000) * speed;
      last = now;
      if (at >= duration) {
        if (loop) at %= duration;
        else { setTime(duration); setPlaying(false); return; }
      }
      setTime(at);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, speed, loop, duration]);

  useEffect(() => {
    const sync = () => setFullscreen(document.fullscreenElement === root.current);
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);

  const seek = useCallback((t: number) => { setPlaying(false); setTime(Math.max(0, Math.min(duration, t))); }, [duration]);
  const step = (frames: number) => seek((Math.round(time * fps) + frames) / fps);
  const previewing = useRef(false);
  previewing.current = !!proposal;
  const viewingRef = useRef(false);
  viewingRef.current = !!viewing;
  const commit = useCallback((ops: EditorOp[]) => {
    if (busy) return;
    if (viewingRef.current) { push('warn', 'Return to the current version to edit.'); return; }
    if (!artworkApproved) { push('warn', 'Approve the artwork before editing motion.'); return; }
    if (previewing.current) { push('warn', 'Apply or cancel the preview first.'); return; }
    void draft.commit(ops);
  }, [busy, draft.commit, push, artworkApproved]);
  const apply = async () => { if (proposal && await draft.commit(proposal.ops)) setProposal(null); };
  const focus = (check: Check) => {
    if (check.target && artwork?.nodes.has(check.target)) setSelection([check.target]);
    if (check.time !== undefined) seek(check.time);
    const track = motion.tracks.find((t) => t.target === check.target && t.property === check.property);
    if (!track) return;
    const near = track.keys.reduce((a, b) => (Math.abs(b.time - (check.time ?? 0)) < Math.abs(a.time - (check.time ?? 0)) ? b : a));
    setSelectedKey({ trackId: track.id!, time: near.time });
  };
  const select = useCallback((ids: string[]) => setSelection(ids), []);
  const hidden = useMemo(() => new Set(Object.entries(motion.layers ?? {}).filter(([, l]) => l.hidden).map(([id]) => id)), [motion.layers]);
  const hide = useCallback((id: string, value: boolean) => commit([{ op: 'layer', target: id, set: { hidden: value } }]), [commit]);
  const toggle = (old: Set<string>, id: string) => { const next = new Set(old); if (next.has(id)) next.delete(id); else next.add(id); return next; };
  const lock = useCallback((id: string) => setLocked((old) => toggle(old, id)), []);
  const isolate = useCallback((id: string) => setIsolated((old) => { const next = toggle(old ?? new Set(), id); return next.size ? next : null; }), []);
  const showCamera = useCallback(() => { setTab('camera'); setSheet('properties'); setLayout((l) => ({ ...l, showRight: true })); }, []);

  const centreFor = (id: string) => centreRef.current?.(id) ?? null;
  const presets = useSubjectPresets({ motion, artwork, centreFor, onCommit: commit });
  /** A preset dragged onto a layer: a segment effect, a saved subject preset, or one of the local motion presets. */
  const drop = (data: string, target: string) => {
    const [kind, first, second] = data.split(':');
    const targets = selection.includes(target) ? selection : [target];
    setSelection(targets);
    if (kind === 'segment') {
      const slot = first as Slot;
      const place = () => commit(targets.map((t) => segmentOp(t, slot, newEffect(slot, second, duration), motion.segments?.[t]?.pivot ?? centreFor(t))));
      if (!targets.some((t) => motion.segments?.[t]?.[slot])) place();
      else void ask({ title: 'Replace this segment?', confirm: 'Replace', message: 'The layer already has this segment. Replace it? You can undo it.' }).then((yes) => { if (yes) place(); });
    } else if (kind === 'saved') {
      const found = presets.saved.find((p) => p.id === first);
      if (found) void presets.apply(found.edit, targets);
    } else void external(() => onPreset(data, target));
  };
  const keyTrack = selectedKey ? motion.tracks.find((t) => t.id === selectedKey.trackId) : undefined;
  const key = keyTrack?.keys.find((k) => Math.abs(k.time - selectedKey!.time) < 1e-3);
  const keyable = !!keyTrack && KEYABLE.includes(keyTrack.property as never);
  const addKey = () => {
    const target = keyTrack?.target ?? (selection.length === 1 ? selection[0] : null);
    if (!target) return;
    const tracks = keyTrack ? [keyTrack] : motion.tracks.filter((t) => t.target === target && KEYABLE.includes(t.property as never));
    // every numeric track of the layer is held at its value here; a layer without one gets a position track
    const ops: EditorOp[] = (tracks.length ? tracks.map((t) => t.property) : ['translate']).map((property) => {
      const k = tracks.find((t) => t.property === property);
      const value = k ? sampleNumber(k.keys, time) : [0, 0] as [number, number];
      return { op: 'key', target, property: property as typeof KEYABLE[number], time, value };
    });
    commit(ops);
  };
  const deleteKey = () => { if (keyTrack && key) { commit([{ op: 'delete-key', trackId: keyTrack.id!, time: key.time }]); setSelectedKey(null); } };
  const copyKey = () => { if (keyTrack && key && keyable) setClipboard({ target: keyTrack.target, property: keyTrack.property, key, pivot: keyTrack.pivot }); };
  const paste = (source = clipboard) => {
    if (!source) return;
    const target = selection.length === 1 ? selection[0] : source.target;
    const joint = artwork?.nodes.get(target)?.joint?.pivot;
    const pivot = target === source.target ? source.pivot : joint;
    commit([{ op: 'key', target, property: source.property as typeof KEYABLE[number], time, value: source.key.value, ease: source.key.ease ?? null, ...(pivot ? { pivot } : {}) }]);
  };
  const duplicate = () => {
    if (!keyTrack || !key || !keyable) return;
    commit([{ op: 'key', target: keyTrack.target, property: keyTrack.property as typeof KEYABLE[number], time, value: key.value as number, ease: key.ease ?? null }]);
  };
  /** An existing local tool working from the preview or timeline: it needs saved state, and approval to be reopened. */
  const external = async (run: () => void) => {
    if (busy || draft.pending || viewing || !artworkApproved) return;
    if (draft.state !== 'draft' && !await ask({ title: 'Edit approved motion?', confirm: 'Edit as new draft', message: 'This motion is approved. Your change is saved as a new draft that needs approval again. The approved revision stays in history, and clips already attached are not touched.' })) return;
    run();
  };
  const restore = async () => {
    if (await ask({ title: 'Restore the original motion?', confirm: 'Restore', message: 'Go back to the motion as it was before your first edit. This is saved as a new draft and can be undone.' })) await draft.step('restore-original');
  };

  /** Order, grouping and rig edits change the artwork package: confirmed, saved as a new draft, approved again. */
  const structure = async (action: 'artwork/edit' | 'rig/edit', body: Record<string, unknown>) => {
    if (busy || draft.pending) return;
    let request = body;
    if (body.operation === 'group-layers') {
      const name = await askText({ title: 'Name the group', message: 'Letters, numbers, - or _. Grouping is saved as a new artwork draft that needs your approval again.', confirm: 'Group' });
      if (!name?.trim()) return;
      request = { ...body, name: name.trim() };
    } else if (!await ask({ title: 'Change the artwork?', confirm: 'Save new draft', message: 'This is saved as a new draft. The artwork must be approved again before motion can be edited, and Undo does not cross an artwork change (earlier versions stay in history).' })) return;
    try {
      const done = await api.post<{ summary: string }>(`${path}/${action}`, { revision: draft.revision, ...request });
      push('ok', done.summary);
      if (body.operation === 'group-layers') setSelection([String(request.name)]);
      onSaved();
    } catch (e) { fail(e); }
  };
  const changeRig = (change: RigChange) => void structure('rig/edit', { change });

  const nudge = (dx: number, dy: number) => {
    const ids = selection.filter((id) => !locked.has(id) && !selection.some((o) => o !== id && isWithin(id, o)));
    commit(ids.map((id): EditorOp => {
      if (mode === 'base') { const l = motion.layers?.[id]; return { op: 'layer', target: id, set: { x: (l?.x ?? 0) + dx, y: (l?.y ?? 0) + dy } }; }
      const track = motion.tracks.find((t) => t.target === id && t.property === 'translate');
      const [x, y] = track ? sampleNumber(track.keys, time) as [number, number] : [0, 0];
      return { op: 'key', target: id, property: 'translate', time, value: [x + dx, y + dy] };
    }));
  };
  const keys = (e: ReactKeyboardEvent) => {
    const t = e.target as HTMLElement;
    if (t.closest('input, textarea, select, [contenteditable="true"], .modal') || viewing) return;
    const mod = e.metaKey || e.ctrlKey, k = e.key.toLowerCase();
    const run = (fn: () => void) => { e.preventDefault(); fn(); };
    if (mod && k === 'z') run(() => void draft.step(e.shiftKey ? 'redo' : 'undo'));
    else if (mod && k === 'y') run(() => void draft.step('redo'));
    else if (mod && k === 'c' && key) run(copyKey);
    else if (mod && k === 'v' && clipboard) run(() => paste());
    else if (mod) return;
    else if (k === ' ' && !t.closest('button')) run(() => setPlaying((p) => !p));
    else if (k === ',' ) run(() => step(-1));
    else if (k === '.') run(() => step(1));
    else if (k === 'f') run(() => setView({ zoom: 1, x: 0, y: 0 }));
    else if (k === 'escape') run(() => { setSelection([]); setSelectedKey(null); });
    else if ((k === 'delete' || k === 'backspace') && key) run(deleteKey);
    else if (k.startsWith('arrow') && selection.length && t.closest('.me-stage')) {
      const n = e.shiftKey ? 10 : 1;
      run(() => nudge(k === 'arrowleft' ? -n : k === 'arrowright' ? n : 0, k === 'arrowup' ? -n : k === 'arrowdown' ? n : 0));
    }
  };

  const resize = (side: 'left' | 'right' | 'bottom') => ({
    onPointerDown: (e: ReactPointerEvent) => { e.preventDefault(); (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); },
    onPointerMove: (e: ReactPointerEvent) => {
      if (!(e.currentTarget as HTMLElement).hasPointerCapture(e.pointerId)) return;
      const delta = side === 'left' ? e.movementX : side === 'right' ? -e.movementX : -e.movementY;
      setLayout((l) => ({ ...l, [side]: Math.max(side === 'bottom' ? 140 : 180, Math.min(side === 'bottom' ? 560 : 480, l[side] + delta)) }));
    },
    onKeyDown: (e: ReactKeyboardEvent) => {
      const grow = side === 'left' ? 'ArrowRight' : side === 'right' ? 'ArrowLeft' : 'ArrowUp';
      const shrink = side === 'left' ? 'ArrowLeft' : side === 'right' ? 'ArrowRight' : 'ArrowDown';
      if (e.key !== grow && e.key !== shrink) return;
      e.preventDefault(); e.stopPropagation();
      setLayout((l) => ({ ...l, [side]: Math.max(side === 'bottom' ? 140 : 180, Math.min(side === 'bottom' ? 560 : 480, l[side] + (e.key === grow ? 16 : -16))) }));
    },
  });

  if (!artwork) return <div className="notice bad" role="alert">The saved artwork could not be read, so it cannot be edited here. The saved scene is unchanged.</div>;

  const status = draft.status === 'saved' ? 'Saved' : draft.status === 'saving' ? 'Saving…' : draft.status === 'conflict' ? 'Changed elsewhere' : 'Not saved';
  const settled = !busy && !draft.pending;
  const idle = settled && artworkApproved && !viewing;
  const toggleView = (name: keyof Layout, label: string) => <button type="button" className={`me-tool${layout[name] ? ' on' : ''}`} aria-pressed={!!layout[name]} onClick={() => setLayout((l) => ({ ...l, [name]: !l[name] }))}>{label}</button>;

  return (
    <section ref={root} className={`me${layout.advanced ? ' me-advanced' : ''}${maximized ? ' me-max' : ''}`} aria-label="Motion Editor" onKeyDown={keys}>
      <div className="me-toolbar" role="toolbar" aria-label="Editor tools">
        <Btn small disabled={!idle || !draft.history?.undo.length} title="Undo (⌘Z / Ctrl+Z)" onClick={() => draft.step('undo')}>Undo</Btn>
        <Btn small disabled={!idle || !draft.history?.redo.length} title="Redo (⇧⌘Z / Ctrl+Shift+Z)" onClick={() => draft.step('redo')}>Redo</Btn>
        <Btn small kind="ghost" disabled={!idle || !draft.history} onClick={restore}>Restore original</Btn>
        <VersionsMenu path={path} revision={draft.revision} original={draft.history?.original} onView={(v) => { setProposal(null); setPlaying(false); setViewing(v); }} />
        <span className={`me-status me-status-${draft.status}`} role="status">{status}{draft.state !== 'draft' ? ` · ${draft.state}` : ' · draft'}</span>
        <span className="me-gap" />
        <button type="button" className={`me-tool${!panning ? ' on' : ''}`} aria-pressed={!panning} onClick={() => setPanning(false)}>Select</button>
        <button type="button" className={`me-tool${panning ? ' on' : ''}`} aria-pressed={panning} onClick={() => setPanning(true)}>Pan</button>
        <button type="button" className="me-tool" aria-label="Zoom out" onClick={() => setView((v) => ({ ...v, zoom: Math.max(0.25, v.zoom / 1.25) }))}>−</button>
        <button type="button" className="me-tool" title="Fit the preview (F)" onClick={() => setView({ zoom: 1, x: 0, y: 0 })}>Fit · {Math.round(view.zoom * 100)}%</button>
        <button type="button" className="me-tool" aria-label="Zoom in" onClick={() => setView((v) => ({ ...v, zoom: Math.min(8, v.zoom * 1.25) }))}>+</button>
        <details className="me-menu"><summary className="me-tool">Preview settings</summary>
          <div>{([['safe', 'Safe areas'], ['align', 'Alignment guides'], ['grid', 'Grid'], ['paths', 'Motion paths'], ['snap', 'Snapping'], ['boxes', 'All layer boxes'], ['trail', 'Trail of the selection'], ['onion', 'Onion skin'], ['ends', 'Start and end pose']] as const).map(([k, label]) => <label key={k} className="me-check"><input type="checkbox" checked={guides[k]} onChange={(e) => setGuides((g) => ({ ...g, [k]: e.target.checked }))} /> {label}</label>)}</div>
        </details>
        {!narrow && <>{toggleView('showLeft', 'Layers')}{toggleView('showRight', 'Properties')}{toggleView('showBottom', 'Timeline')}</>}
        <div className="me-segment" role="radiogroup" aria-label="Editor detail">
          {(['Basic', 'Advanced'] as const).map((label) => { const on = layout.advanced === (label === 'Advanced'); return <button key={label} type="button" role="radio" aria-checked={on} className={on ? 'on' : ''} onClick={() => setLayout((l) => ({ ...l, advanced: label === 'Advanced' }))}>{label}</button>; })}
        </div>
        <button type="button" className="me-tool" aria-pressed={fullscreen || maximized} onClick={toggleFullscreen}><Icon name="expand" small /> {fullscreen || maximized ? 'Exit' : 'Fullscreen'}</button>
        {!narrow && <span className="me-approval">{approval}</span>}
      </div>
      {/* on a narrow screen approval keeps its own row, and the panel switcher sits above, clear of the app's bottom bar */}
      {narrow && <div className="me-approval">{approval}</div>}
      {narrow && <nav className="me-sheets" aria-label="Editor panels">
        {(['layers', 'properties', 'timeline'] as const).map((id) => <button key={id} type="button" aria-pressed={sheet === id} className={sheet === id ? 'on' : ''} onClick={() => setSheet(sheet === id ? null : id)}>{id[0].toUpperCase() + id.slice(1)}</button>)}
      </nav>}
      {!artworkApproved && <div className="notice warn row gap wrap" role="status">
        <span className="grow">The artwork changed and needs your approval before motion can be edited.</span>
        <Btn small kind="primary" onClick={onReviewArtwork}>Review the artwork</Btn>
      </div>}
      {viewing && <div className="notice row gap wrap" role="status">
        <span className="grow">Viewing {viewing.label}. Nothing has changed.{viewing.sameArtwork ? '' : ' Its artwork or rig differs from the current one, so it is shown on the current artwork and cannot be restored here.'}</span>
        <Btn small kind="primary" disabled={!viewing.sameArtwork || !settled || !artworkApproved} onClick={async () => { if (await draft.restore(viewing.revision)) setViewing(null); }}>Restore this motion</Btn>
        <Btn small onClick={() => setViewing(null)}>Back to current</Btn>
      </div>}
      {draft.message && <div className="notice bad row gap wrap" role="alert">
        <span className="grow">{draft.status === 'conflict' ? 'This motion was changed elsewhere. Your edit is still shown here and has not been saved.' : `Not saved: ${draft.message}`}</span>
        <Btn small kind="primary" onClick={draft.retry}>{draft.status === 'conflict' ? 'Apply to latest' : 'Retry'}</Btn>
        <Btn small onClick={draft.discard}>Discard unsaved edit</Btn>
      </div>}
      {draft.recovery.length > 0 && <div className="notice warn row gap wrap" role="status">
        <span className="grow">{draft.recovery.length} edit{draft.recovery.length === 1 ? ' was' : 's were'} not confirmed as saved last time.</span>
        <Btn small kind="primary" disabled={busy} onClick={draft.restoreRecovered}>Restore and save</Btn>
        <Btn small onClick={draft.dropRecovered}>Discard</Btn>
      </div>}

      {proposal && <ProposalBar proposal={proposal} path={path} revision={draft.revision} disabled={!idle} onApply={apply} onCancel={() => setProposal(null)} />}

      <div className="me-body" style={narrow ? undefined : { gridTemplateColumns: `${layout.showLeft ? `${layout.left}px 6px ` : ''}minmax(0, 1fr)${layout.showRight ? ` 6px ${layout.right}px` : ''}` }}>
        {(narrow ? sheet === 'layers' : layout.showLeft) && <><aside className="me-panel" aria-label="Subjects and layers">
          <SubjectsPanel artwork={artwork} selection={selection} hidden={hidden} locked={locked} isolated={isolated} advanced={layout.advanced} onSelect={select} onHide={hide} onLock={lock} onIsolate={isolate} onCamera={showCamera} structureDisabled={!settled || !!viewing} onStructure={(edit) => void structure('artwork/edit', edit)} />
        </aside><div className="me-split me-split-v" role="separator" aria-orientation="vertical" aria-label="Resize layers panel" tabIndex={0} {...resize('left')} /></>}
        <div className="me-center">
          <Stage artwork={artwork} motion={motion} time={time} selection={selection} locked={locked} isolated={isolated} advanced={layout.advanced} readOnly={!!viewing || !artworkApproved} bones={tab === 'rig'} mode={mode} panning={panning} view={view} guides={guides}
            onView={setView} onSelect={select} onLive={setLive} onCommit={commit} onDropPreset={drop} pivotRef={pivotRef} centreRef={centreRef} output={final} camera={tab === 'camera' && (narrow ? sheet === 'properties' : layout.showRight) && !final}
            onShot={(shot) => commit(shotOps(draft.motion, time, artwork.box, shot, mode === 'key'))} />
        </div>
        {(narrow ? sheet === 'properties' : layout.showRight) && <><div className="me-split me-split-v" role="separator" aria-orientation="vertical" aria-label="Resize properties panel" tabIndex={0} {...resize('right')} /><aside className="me-panel" aria-label="Properties">
          <div className="me-tabs" role="tablist">{(Object.keys(TABS) as EditorTab[]).map((id) => <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>{TABS[id]}</button>)}</div>
          {/* tabs stay mounted so results and half-filled tools are not lost when switching */}
          <div role="tabpanel" hidden={tab !== 'transform'}>
            <TransformTab artwork={artwork} motion={motion} time={time} selection={selection} mode={mode} onMode={setMode} advanced={layout.advanced} onCommit={commit} onLive={setLive} pivotFor={(id) => pivotRef.current?.(id) ?? null} onNudge={(dx, dy) => { const by = Math.max(1, Math.round(artwork.size[0] / 100)); nudge(dx * by, dy * by); }} />
          </div>
          <div role="tabpanel" hidden={tab !== 'animation'}>
            <TimingTab motion={motion} selection={selection} selectedKey={selectedKey} onCommit={commit} onClearKey={() => setSelectedKey(null)} />
            <TrackSummary artwork={artwork} motion={motion} selection={selection} onCommit={commit} />
            <fieldset className="me-slot" disabled={draft.pending || !!viewing || !artworkApproved}>{slots.animation}</fieldset>
          </div>
          <div role="tabpanel" hidden={tab !== 'motion'}>
            <SegmentsPanel motion={motion} selection={selection} disabled={busy} onCommit={commit} centreFor={centreFor} />
            <ControlsPanel motion={draft.motion} selection={selection} isWithin={isWithin} joints={joints} disabled={!idle} proposal={proposal} onPropose={setProposal} />
            <PresetsPanel presets={presets} selection={selection} disabled={busy} />
            <fieldset className="me-set" disabled={!idle}><legend>Local motion presets</legend>
              <p className="muted small">Drag one onto a layer in the preview, or select a layer and press it. Sway, breathing and blinking need a rig joint.</p>
              <div className="me-chips">{Object.entries(PRESETS).map(([id, label]) => <button key={id} type="button" className="chip" draggable onDragStart={(e) => e.dataTransfer.setData(PRESET_DRAG, id)} disabled={selection.length !== 1} onClick={() => external(() => onPreset(id, selection[0]))}>{label}</button>)}</div>
            </fieldset>
            <fieldset className="me-slot" disabled={draft.pending || !!viewing || !artworkApproved}>{slots.motion}</fieldset>
          </div>
          <div role="tabpanel" hidden={tab !== 'camera'}>
            <CameraPanel path={path} revision={draft.revision} motion={draft.motion} time={time} box={artwork.box} selection={selection} keying={mode === 'key'} final={final} disabled={!idle} onFinal={setFinal} onCommit={commit} onPropose={setProposal} onSeek={seek} />
            <label className="me-check"><input type="checkbox" checked={guides.safe} onChange={(e) => setGuides((g) => ({ ...g, safe: e.target.checked }))} /> Safe areas (5% and 10%)</label>
            {!draft.motion.view && <fieldset className="me-slot" disabled={draft.pending || !!viewing || !artworkApproved}>{slots.camera}</fieldset>}
          </div>
          <div role="tabpanel" hidden={tab !== 'rig'}>
            <RigPanel artwork={artwork} motion={motion} joints={joints} time={time} selection={selection} advanced={layout.advanced} disabled={!settled || !!viewing} centreFor={centreFor}
              onSelect={select} onKeyMode={() => setMode('key')} onChange={changeRig} />
          </div>
          <div role="tabpanel" hidden={tab !== 'checks'}>
            <ChecksPanel path={path} revision={draft.revision} motion={draft.motion} selection={selection} box={artwork.box} isWithin={isWithin} joints={joints} name={(id) => artwork.nodes.get(id)?.name ?? id}
              disabled={!idle} active={tab === 'checks'} onFocus={focus} onPropose={setProposal} onAskAI={onAskAI} />
          </div>
        </aside></>}
      </div>

      <div className="me-transport" role="toolbar" aria-label="Playback and keyframes">
        <button type="button" className="me-tool" title="Stop and return to the start" onClick={() => seek(0)}>■ Stop</button>
        <button type="button" className="me-tool" title="Play from the start" onClick={() => { setTime(0); clock.current = 0; setPlaying(true); }}>↺ Restart</button>
        <button type="button" className="me-tool" aria-label="Previous frame" title="Previous frame (,)" onClick={() => step(-1)}>‹|</button>
        <button type="button" className="me-tool me-play" onClick={() => setPlaying((p) => !p)}><Icon name={playing ? 'pause' : 'play'} small /> {playing ? 'Pause' : 'Play'}</button>
        <button type="button" className="me-tool" aria-label="Next frame" title="Next frame (.)" onClick={() => step(1)}>|›</button>
        <label className="me-check" title="On: dragging and typing write keyframes at the playhead. Off: they change the base placement, and + Key adds keys."><input type="checkbox" checked={mode === 'key'} onChange={(e) => setMode(e.target.checked ? 'key' : 'base')} /> Auto-key</label>
        <label className="me-check"><input type="checkbox" checked={loop} onChange={(e) => setLoop(e.target.checked)} /> Loop</label>
        <label className="me-check">Speed <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>{SPEEDS.map((s) => <option key={s} value={s}>{s}×</option>)}</select></label>
        <output className="me-time" aria-label="Current and total time">{time.toFixed(2)} / {duration.toFixed(2)} s</output>
        <span className="me-gap" />
        <button type="button" className="me-tool" disabled={!idle || (!keyTrack && selection.length !== 1)} onClick={addKey}>+ Key</button>
        <button type="button" className="me-tool" disabled={!idle || !key} onClick={deleteKey}>Delete key</button>
        <button type="button" className="me-tool" disabled={!key || !keyable} onClick={copyKey}>Copy</button>
        <button type="button" className="me-tool" disabled={!idle || !clipboard} onClick={() => paste()}>Paste at playhead</button>
        <button type="button" className="me-tool" disabled={!idle || !key || !keyable || Math.abs(key.time - time) < 1e-3} title="Copy the selected key to the playhead on its own track" onClick={duplicate}>Duplicate</button>
        <label className="me-check">Zoom <input type="range" aria-label="Timeline zoom" min={1} max={8} step={0.5} value={timelineZoom} onChange={(e) => setTimelineZoom(Number(e.target.value))} /></label>
        <label className="me-check"><input type="checkbox" checked={guides.snap} onChange={(e) => setGuides((g) => ({ ...g, snap: e.target.checked }))} /> Snap</label>
      </div>
      {(narrow ? sheet === 'timeline' : layout.showBottom) && <>
        <div className="me-split me-split-h" role="separator" aria-orientation="horizontal" aria-label="Resize timeline" tabIndex={0} {...resize('bottom')} />
        <div className="me-timeline" style={narrow ? undefined : { height: layout.bottom }}>
          <MotionLanes path={path} revision={draft.revision} busy={busy || !!viewing || !artworkApproved} onRetime={(seconds) => void external(() => onRetime(seconds))} motion={motion} isWithin={isWithin} name={(id) => artwork.nodes.get(id)?.name ?? id}
            playhead={time} onSeek={seek} zoom={timelineZoom} snap={guides.snap} fps={fps} selection={selection} onSelect={select} selectedKey={selectedKey} onSelectKey={setSelectedKey} onOps={commit} />
        </div>
      </>}
    </section>
  );
}

function useMedia(query: string) {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query), change = () => setMatches(list.matches);
    change();
    list.addEventListener('change', change);
    return () => list.removeEventListener('change', change);
  }, [query]);
  return matches;
}
