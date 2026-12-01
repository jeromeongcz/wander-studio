import { useEffect, useRef, useState } from 'react';
import { motionProtection, trackLock, valueAt, KEYABLE } from '../../../../shared/src/motion-ops';
import type { EditorOp, OpMotion } from '../../../../shared/src/motion-ops';
import { Btn } from '../../ui';
import type { Artwork } from './artwork';
import { rotationRange } from './gestures';
import type { EditMode } from './gestures';
import { MOTION_EASINGS } from '../../../../shared/src/motion-easing';
import { CurveEditor } from './CurveEditor';

export interface KeyRef { trackId: string; time: number }
export const EASES = ['', ...MOTION_EASINGS];
const r2 = (x: number) => Math.round(x * 100) / 100;

/** A number that is saved when editing ends (Enter or leaving the field), so typing never saves half a value. */
export function NumberField({ label, value, step = 1, min, max, disabled, onCommit }: { label: string; value: number; step?: number; min?: number; max?: number; disabled?: boolean; onCommit: (value: number) => void }) {
  const [text, setText] = useState(String(r2(value)));
  const [editing, setEditing] = useState(false);
  useEffect(() => { if (!editing) setText(String(r2(value))); }, [value, editing]);
  const done = () => {
    setEditing(false);
    const next = Number(text);
    if (text.trim() === '' || !Number.isFinite(next) || next === r2(value)) { setText(String(r2(value))); return; }
    onCommit(Math.min(max ?? Infinity, Math.max(min ?? -Infinity, next)));
  };
  return <label className="me-field"><span>{label}</span>
    <input type="number" inputMode="decimal" step={step} min={min} max={max} disabled={disabled} value={text}
      onFocus={() => setEditing(true)} onChange={(e) => setText(e.target.value)} onBlur={done}
      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
  </label>;
}

function Slider({ label, value, disabled, onLive, onCommit }: { label: string; value: number; disabled?: boolean; onLive: (v: number | null) => void; onCommit: (v: number) => void }) {
  const [draft, setDraft] = useState<number | null>(null);
  // `value` follows the live preview while dragging, so the change is judged against where the drag began
  const before = useRef(value);
  const done = () => { if (draft === null) return; setDraft(null); onLive(null); if (draft !== before.current) onCommit(draft); };
  return <label className="me-field me-wide"><span>{label} · {Math.round((draft ?? value) * 100)}%</span>
    <input type="range" min={0} max={1} step={0.01} disabled={disabled} value={draft ?? value}
      onChange={(e) => { const v = Number(e.target.value); if (draft === null) before.current = value; setDraft(v); onLive(v); }} onPointerUp={done} onKeyUp={done} onBlur={done} />
  </label>;
}

export function TransformTab({ artwork, motion, time, selection, mode, onMode, advanced, onCommit, onLive, pivotFor, onNudge }: {
  artwork: Artwork; motion: OpMotion; time: number; selection: string[]; mode: EditMode; onMode: (m: EditMode) => void; advanced: boolean;
  onCommit: (ops: EditorOp[]) => void; onLive: (ops: EditorOp[] | null) => void; pivotFor: (id: string) => [number, number] | null;
  /** Move the selection by a step of the picture's size, for use without dragging. */
  onNudge: (dx: number, dy: number) => void;
}) {
  const id = selection.length === 1 ? selection[0] : null;
  const node = id ? artwork.nodes.get(id) : undefined;
  const layer = (id && motion.layers?.[id]) || {};
  const protection = motionProtection(motion.tracks, artwork.isWithin);
  const placeLocked = !!id && mode === 'base' && protection.inChain(id);
  const keysLocked = !!id && mode === 'key' && protection.keyframes(id);
  const disabled = placeLocked || keysLocked;
  const key = (property: typeof KEYABLE[number], value: number | [number, number]): EditorOp => ({ op: 'key', target: id!, property, time, value,
    ...(node?.joint && (property === 'rotate' || property === 'scale') && !motion.tracks.some((t) => t.target === id && t.property === property) ? { pivot: node.joint.pivot } : {}) });
  const set = (values: Extract<EditorOp, { op: 'layer' }>['set']): EditorOp => ({ op: 'layer', target: id!, set: values });
  const keyed = (property: string) => valueAt(motion, id!, property, time);
  // turning or resizing about nothing would swing the layer around the canvas corner, so the preview supplies a pivot
  const withPivot = (values: object): EditorOp => set({ ...values, ...(layer.pivot ? {} : { pivot: pivotFor(id!) ?? undefined }) });

  return <div className="me-form">
    <div className="me-segment" role="radiogroup" aria-label="What an edit changes">
      <button type="button" role="radio" aria-checked={mode === 'base'} className={mode === 'base' ? 'on' : ''} onClick={() => onMode('base')}>Base placement</button>
      <button type="button" role="radio" aria-checked={mode === 'key'} className={mode === 'key' ? 'on' : ''} onClick={() => onMode('key')}>Keyframe at {time.toFixed(2)}s</button>
    </div>
    <p className="muted small">{mode === 'base' ? 'Moves the layer for the whole clip. Its keyframes stay as they are.' : 'Writes keyframes at the playhead. The layer animates to this value.'}</p>
    {selection.length > 0 && <div className="me-chips" role="group" aria-label="Move the selection">
      {([['←', -1, 0, 'Move left'], ['↑', 0, -1, 'Move up'], ['↓', 0, 1, 'Move down'], ['→', 1, 0, 'Move right']] as const).map(([glyph, dx, dy, label]) =>
        <button key={label} type="button" className="me-tool me-nudge" aria-label={label} title={label} onClick={() => onNudge(dx, dy)}>{glyph}</button>)}
    </div>}
    {!id && <p className="muted small">{selection.length ? `${selection.length} layers selected. Drag them on the preview or use the arrow keys to move them together.` : 'Select a layer on the preview or in the list.'}</p>}
    {id && <>
      {disabled && <p className="notice warn small">{placeLocked ? 'This layer is inside a solved walk or joint chain. Select the whole character to move it.' : 'This layer carries solved walk or joint motion. Its transform keys are protected.'}</p>}
      {mode === 'base' ? <>
        <NumberField label="X offset" value={layer.x ?? 0} disabled={disabled} min={-10000} max={10000} onCommit={(x) => onCommit([set({ x })])} />
        <NumberField label="Y offset" value={layer.y ?? 0} disabled={disabled} min={-10000} max={10000} onCommit={(y) => onCommit([set({ y })])} />
        <NumberField label="Rotation °" value={layer.rotate ?? 0} disabled={disabled} min={rotationRange(motion, artwork, id, 'base')[0]} max={rotationRange(motion, artwork, id, 'base')[1]} onCommit={(rotate) => onCommit([withPivot({ rotate })])} />
        <NumberField label="Scale %" value={(layer.scale?.[0] ?? 1) * 100} disabled={disabled} min={0.1} max={500} onCommit={(v) => onCommit([withPivot({ scale: [v / 100, (v / 100) * ((layer.scale?.[1] ?? 1) / (layer.scale?.[0] ?? 1))] })])} />
        <Slider label="Opacity" value={layer.opacity ?? 1} onLive={(v) => onLive(v === null ? null : [set({ opacity: v })])} onCommit={(opacity) => onCommit([set({ opacity })])} />
        {advanced && layer.pivot && <>
          <NumberField label="Pivot X" value={layer.pivot[0]} disabled={disabled} onCommit={(x) => onCommit([set({ pivot: [x, layer.pivot![1]] })])} />
          <NumberField label="Pivot Y" value={layer.pivot[1]} disabled={disabled} onCommit={(y) => onCommit([set({ pivot: [layer.pivot![0], y] })])} />
        </>}
        <Btn small disabled={!motion.layers?.[id] || placeLocked} onClick={() => onCommit([{ op: 'layer', target: id, set: null }])}>Reset placement</Btn>
      </> : <>
        <NumberField label="Move X" value={(keyed('translate') as [number, number])[0]} disabled={disabled} onCommit={(x) => onCommit([key('translate', [x, (keyed('translate') as [number, number])[1]])])} />
        <NumberField label="Move Y" value={(keyed('translate') as [number, number])[1]} disabled={disabled} onCommit={(y) => onCommit([key('translate', [(keyed('translate') as [number, number])[0], y])])} />
        <NumberField label="Rotation °" value={keyed('rotate') as number} disabled={disabled} min={rotationRange(motion, artwork, id, 'key')[0]} max={rotationRange(motion, artwork, id, 'key')[1]} onCommit={(v) => onCommit([key('rotate', v)])} />
        <NumberField label="Scale %" value={(keyed('scale') as [number, number])[0] * 100} disabled={disabled} min={0.1} max={500} onCommit={(v) => onCommit([key('scale', [v / 100, v / 100])])} />
        <Slider label="Opacity" value={keyed('opacity') as number} onLive={(v) => onLive(v === null ? null : [key('opacity', v)])} onCommit={(v) => onCommit([key('opacity', v)])} />
      </>}
    </>}
  </div>;
}

export function TimingTab({ motion, selection, selectedKey, onCommit, onClearKey }: {
  motion: OpMotion; selection: string[]; selectedKey: KeyRef | null; onCommit: (ops: EditorOp[]) => void; onClearKey: () => void;
}) {
  const id = selection.length === 1 ? selection[0] : null;
  const track = selectedKey ? motion.tracks.find((t) => t.id === selectedKey.trackId) : undefined;
  const key = track?.keys.find((k) => Math.abs(k.time - selectedKey!.time) < 1e-3);
  const visibility = id ? motion.tracks.find((t) => t.target === id && t.property === 'visibility') : undefined;
  const generated = !!visibility && !visibility.id?.startsWith('edit-vis-');
  const appear = visibility?.keys.find((k) => k.value === 'visible')?.time ?? 0;
  const disappear = visibility?.keys.find((k) => k.value === 'hidden' && k.time > appear)?.time ?? motion.duration;
  const editable = !!track && !!key && KEYABLE.includes(track.property as never);
  const numbers = !editable ? [] : Array.isArray(key!.value) ? key!.value as number[] : [key!.value as number];
  const setKey = (value: number | [number, number], ease?: string | null) => onCommit([{ op: 'key', target: track!.target, property: track!.property as typeof KEYABLE[number], time: key!.time, value, ...(ease === undefined ? {} : { ease }) }]);
  return <div className="me-form">
    <NumberField label="Clip length (s)" value={motion.duration} step={0.1} min={0.1} max={60} onCommit={(duration) => onCommit([{ op: 'duration', duration }])} />
    <p className="muted small">Changes the length without stretching keys. Narration timing can differ; the timeline offers a retime when it does.</p>
    {id && <fieldset className="me-set" disabled={generated}>
      <legend>On screen</legend>
      <NumberField label="Appears at (s)" value={appear} step={0.1} min={0} max={motion.duration} onCommit={(v) => onCommit([{ op: 'visibility', target: id, appear: v, disappear }])} />
      <NumberField label="Disappears at (s)" value={disappear} step={0.1} min={0} max={motion.duration} onCommit={(v) => onCommit([{ op: 'visibility', target: id, appear, disappear: v }])} />
      {generated && <p className="muted small">This layer has generated visibility cues, which are protected.</p>}
    </fieldset>}
    {key && track ? <fieldset className="me-set">
      <legend>Keyframe · {track.target} · {track.property}</legend>
      <NumberField label="Time (s)" value={key.time} step={0.05} min={0} max={motion.duration} onCommit={(to) => { onCommit([{ op: 'move-key', trackId: track.id!, from: key.time, to }]); onClearKey(); }} />
      {editable ? <>
        {numbers.map((n, i) => <NumberField key={i} label={numbers.length > 1 ? (i ? 'Y' : 'X') : 'Value'} value={n} step={track.property === 'scale' || track.property === 'opacity' ? 0.05 : 1}
          onCommit={(v) => setKey(numbers.length > 1 ? (numbers.map((x, j) => (j === i ? v : x)) as [number, number]) : v)} />)}
        <label className="me-field"><span>Easing into this key</span>
          <select value={key.curve ? 'curve' : key.ease ?? ''} onChange={(e) => setKey(key.value, e.target.value || null)}>
            {key.curve && <option value="curve" disabled>Custom curve</option>}
            {EASES.map((e) => <option key={e} value={e}>{e || 'Default (linear)'}</option>)}
          </select>
        </label>
        {track.keys[0] !== key && <CurveEditor curve={key.curve} ease={key.ease} onCommit={(curve) => onCommit([{ op: 'key', target: track.target, property: track.property as typeof KEYABLE[number], time: key.time, value: key.value as number, curve }])} />}
        {key.via && <Btn small kind="ghost" onClick={() => onCommit([{ op: 'key', target: track.target, property: 'translate', time: key.time, value: key.value as [number, number], via: null }])}>Straighten the path into this key</Btn>}
      </> : <p className="muted small">The value of this kind of key is edited in the animation data.</p>}
    </fieldset> : <p className="muted small">Select a keyframe on the timeline to edit its value and easing.</p>}
  </div>;
}

export function TrackSummary({ artwork, motion, selection, onCommit }: { artwork: Artwork; motion: OpMotion; selection: string[]; onCommit: (ops: EditorOp[]) => void }) {
  const protection = motionProtection(motion.tracks, artwork.isWithin);
  const tracks = motion.tracks.filter((t) => selection.includes(t.target));
  if (!selection.length) return null;
  return <fieldset className="me-set">
    <legend>Tracks of the selection</legend>
    {!tracks.length && <p className="muted small">No motion yet. Switch to keyframe editing and drag the layer.</p>}
    {tracks.map((t) => { const why = trackLock(t, protection, true); return <div key={t.id} className="me-row">
      <span className="grow">{artwork.nodes.get(t.target)?.name ?? t.target} · {t.property} · {t.keys.length} keys</span>
      <Btn small kind="ghost" disabled={!!why || motion.tracks.length < 2} title={why ?? 'Delete this track'} onClick={() => onCommit([{ op: 'delete-track', trackId: t.id! }])}>Delete</Btn>
    </div>; })}
  </fieldset>;
}
