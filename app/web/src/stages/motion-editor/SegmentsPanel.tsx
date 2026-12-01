import { DIRECTIONS, INTRO_PRESETS, MAIN_PRESETS, OUTRO_PRESETS, SLOTS, segmentWindows } from '../../../../shared/src/motion-segments';
import type { Effect, Slot } from '../../../../shared/src/motion-segments';
import { MOTION_EASINGS } from '../../../../shared/src/motion-easing';
import type { EditorOp, OpMotion } from '../../../../shared/src/motion-ops';
import { Btn } from '../../ui';
import { NumberField } from './Inspector';
import { readableName } from './artwork';
import { PRESET_DRAG } from './Stage';

export const SLOT_LABEL: Record<Slot, string> = { intro: 'Intro', main: 'Main Motion', outro: 'Outro' };
export const PRESETS_OF: Record<Slot, readonly string[]> = { intro: INTRO_PRESETS, main: MAIN_PRESETS, outro: OUTRO_PRESETS };
const DIRECTED = new Set(['slide', 'fly', 'bounce', 'rotate', 'float', 'shake']);
const REVERSIBLE = new Set(['sway', 'rotate', 'shake']);

/** A new effect with timing that fits the clip. */
export const newEffect = (slot: Slot, preset: string, clip: number): Effect =>
  (slot === 'main' ? { preset } : { preset, duration: Math.round(Math.min(1, clip / 3) * 100) / 100 });

/** The edit that gives a subject an effect, or clears it. */
export const segmentOp = (target: string, slot: Slot, effect: Effect | null, pivot: [number, number] | null): EditorOp =>
  ({ op: 'segment', target, slot, effect, ...(effect && pivot ? { pivot } : {}) });

export function SegmentsPanel({ motion, selection, disabled, onCommit, centreFor }: {
  motion: OpMotion; selection: string[]; disabled: boolean; onCommit: (ops: EditorOp[]) => void;
  /** Where a layer would turn and resize about, measured on the drawn preview. */
  centreFor: (id: string) => [number, number] | null;
}) {
  const id = selection.length === 1 ? selection[0] : null;
  const subject = id ? motion.segments?.[id] : undefined;
  const windows = subject ? segmentWindows(subject, motion.duration) : {};
  // a pivot already chosen for this subject is kept, so editing one segment never shifts another
  const pivot = (target: string) => motion.segments?.[target]?.pivot ?? centreFor(target);
  const set = (slot: Slot, effect: Effect | null) => onCommit(selection.map((target) => segmentOp(target, slot, effect, pivot(target))));

  return <fieldset className="me-set" disabled={disabled}>
    <legend>Intro · Main Motion · Outro</legend>
    {!selection.length && <p className="muted small">Select a layer. Each layer has its own segments; nothing is added until you choose it.</p>}
    {selection.length > 1 && <p className="muted small">{selection.length} layers selected: choosing a preset applies it to each of them.</p>}
    {selection.length > 0 && SLOTS.map((slot) => {
      const effect = subject?.[slot], at = windows[slot];
      const change = (values: Partial<Effect>) => {
        const next = { ...effect!, ...values } as unknown as Record<string, unknown>;
        for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key];
        set(slot, next as unknown as Effect);
      };
      return <details key={slot} className="me-segment-slot" open={!!effect || slot === 'intro'}>
        <summary>{SLOT_LABEL[slot]} <small className="muted">{effect && at ? `${effect.preset} · ${at.start.toFixed(2)}–${at.end.toFixed(2)}s` : slot === 'main' ? 'existing motion' : 'none'}</small></summary>
        <div className="me-form">
          <label className="me-field me-wide"><span>{SLOT_LABEL[slot]} preset</span>
            <select value={effect?.preset ?? ''} onChange={(e) => set(slot, e.target.value ? newEffect(slot, e.target.value, motion.duration) : null)}>
              <option value="">{slot === 'main' ? 'Existing motion, keys and paths only' : 'None'}</option>
              {PRESETS_OF[slot].map((p) => <option key={p} value={p}>{readableName(p)}</option>)}
            </select>
          </label>
          {slot === 'main' && <p className="muted small">The layer’s own keyframes and paths always play. A preset here is added on top of them.</p>}
          {id && effect && at && <>
            <NumberField label="Start (s)" value={at.start - (effect.delay ?? 0)} step={0.1} min={0} max={motion.duration} onCommit={(start) => change({ start })} />
            <NumberField label="Duration (s)" value={slot === 'main' && effect.duration === undefined ? at.end - at.start : effect.duration ?? 1} step={0.1} min={0.05} max={motion.duration} onCommit={(duration) => change({ duration })} />
            <NumberField label="Delay (s)" value={effect.delay ?? 0} step={0.1} min={0} max={motion.duration} onCommit={(delay) => change({ delay: delay || undefined })} />
            <NumberField label="Intensity" value={effect.intensity ?? 1} step={0.1} min={0.1} max={3} onCommit={(intensity) => change({ intensity })} />
            {DIRECTED.has(effect.preset) && <label className="me-field"><span>Direction</span>
              <select value={effect.direction ?? ''} onChange={(e) => change({ direction: (e.target.value || undefined) as Effect['direction'] })}>
                <option value="">Preset default</option>{DIRECTIONS.map((d) => <option key={d} value={d}>{readableName(d)}</option>)}
              </select></label>}
            {slot !== 'main' && effect.preset !== 'bounce' && <label className="me-field"><span>Easing</span>
              <select value={effect.easing ?? ''} onChange={(e) => change({ easing: (e.target.value || undefined) as Effect['easing'] })}>
                <option value="">Preset default</option>{MOTION_EASINGS.map((e) => <option key={e} value={e}>{e}</option>)}
              </select></label>}
            {slot === 'main' && <NumberField label="Cycles" value={effect.repeat ?? Math.max(1, Math.round((at.end - at.start) / (effect.preset === 'shake' ? 0.25 : effect.preset === 'rotate' ? 4 : 2)))} min={1} max={40} onCommit={(repeat) => change({ repeat })} />}
            {slot === 'main' && REVERSIBLE.has(effect.preset) && <label className="me-check"><input type="checkbox" checked={!!effect.reverse} onChange={(e) => change({ reverse: e.target.checked || undefined })} /> Reverse</label>}
            {effect.preset === 'custom' && <>
              <p className="muted small">{slot === 'intro' ? 'The state it starts from.' : 'The state it ends in.'}</p>
              <NumberField label="X offset" value={effect.x ?? 0} onCommit={(x) => change({ x })} />
              <NumberField label="Y offset" value={effect.y ?? 0} onCommit={(y) => change({ y })} />
              <NumberField label="Scale %" value={(effect.scale ?? 1) * 100} min={0.1} max={500} onCommit={(v) => change({ scale: v / 100 })} />
              <NumberField label="Rotation °" value={effect.rotate ?? 0} min={-720} max={720} onCommit={(rotate) => change({ rotate })} />
              <NumberField label="Opacity %" value={(effect.opacity ?? 1) * 100} min={0} max={100} onCommit={(v) => change({ opacity: v / 100 })} />
            </>}
            <Btn small kind="ghost" onClick={() => set(slot, null)}>Remove {SLOT_LABEL[slot]}</Btn>
          </>}
        </div>
      </details>;
    })}
    <details className="me-segment-slot">
      <summary>Drag a preset onto a layer</summary>
      {SLOTS.map((slot) => <div key={slot} className="me-chips"><small className="muted">{SLOT_LABEL[slot]}</small>{PRESETS_OF[slot].filter((p) => p !== 'custom').map((preset) =>
        <button key={preset} type="button" className="chip" draggable disabled={!selection.length} onDragStart={(e) => e.dataTransfer.setData(PRESET_DRAG, `segment:${slot}:${preset}`)}
          onClick={() => set(slot, newEffect(slot, preset, motion.duration))}>{readableName(preset)}</button>)}</div>)}
    </details>
  </fieldset>;
}
