import { useState } from 'react';
import { controlOps } from '../../../../shared/src/motion-controls';
import type { Controls } from '../../../../shared/src/motion-controls';
import type { IsWithin, OpMotion } from '../../../../shared/src/motion-ops';
import { Btn } from '../../ui';
import type { RigJoint } from './artwork';
import type { Proposal } from './Proposal';

const SLIDERS: [keyof Controls, string, number, number, number, number, string][] = [
  ['intensity', 'Intensity', 0, 6, 0.1, 1, '×'], ['amplitude', 'Travel amplitude', 0, 6, 0.1, 1, '×'], ['speed', 'Speed', 0.25, 4, 0.25, 1, '×'],
  ['frequency', 'Frequency', 1, 8, 1, 1, '×'], ['delay', 'Delay', 0, 5, 0.1, 0, 's'], ['smoothing', 'Smoothing', 0, 1, 0.1, 0, ''],
  ['anticipation', 'Anticipation', 0, 0.4, 0.05, 0, ''], ['followThrough', 'Follow-through', 0, 0.4, 0.05, 0, ''],
];
const FLAGS: [keyof Controls, string][] = [['reverse', 'Reverse'], ['mirrorX', 'Mirror left/right'], ['mirrorY', 'Mirror up/down'], ['mirrorTurn', 'Mirror turning']];

/** Adjustments to the selected subjects' keys, previewed on the stage and saved only on Apply. Local rules, no AI. */
export function ControlsPanel({ motion, selection, isWithin, joints, disabled, proposal, onPropose }: {
  motion: OpMotion; selection: string[]; isWithin: IsWithin; joints: RigJoint[]; disabled: boolean; proposal: Proposal | null; onPropose: (p: Proposal | null) => void;
}) {
  const [controls, setControls] = useState<Controls>({});
  const [parts, setParts] = useState(true);
  // values belong to the preview on screen; once it is applied or dropped they return to neutral
  const active = proposal?.source === 'controls';
  const shown = active ? controls : {};
  const preview = (next: Controls, withParts = parts) => {
    setControls(next);
    const changed = Object.entries(next).some(([key, v]) => v !== false && v !== (SLIDERS.find((s) => s[0] === key)?.[5] ?? false));
    if (!changed) { if (active) onPropose(null); return; }
    const result = controlOps(motion, selection, next, isWithin, joints, withParts);
    onPropose({ source: 'controls', title: 'Motion controls', explanation: result.changed.length ? `Changes ${result.changed.join(', ')}.` : 'Nothing would change.', ops: result.ops, skipped: result.skipped });
  };
  return <fieldset className="me-set" disabled={disabled || !selection.length}>
    <legend>Adjust the selection’s motion</legend>
    {!selection.length && <p className="muted small">Select a layer to adjust its keys.</p>}
    <label className="me-check"><input type="checkbox" checked={parts} onChange={(e) => { setParts(e.target.checked); if (active) preview(controls, e.target.checked); }} /> Include the parts inside it</label>
    <div className="me-chips">{[1.5, 2, 4, 5, 6].map((x) => <button key={x} type="button" className={`chip${shown.intensity === x ? ' on' : ''}`} onClick={() => preview({ ...shown, intensity: x })}>{x}× visible</button>)}</div>
    {SLIDERS.map(([key, label, min, max, step, rest, unit]) => <label key={key} className="me-field me-wide"><span>{label} · {(shown[key] as number | undefined) ?? rest}{unit}</span>
      <input type="range" min={min} max={max} step={step} value={(shown[key] as number | undefined) ?? rest} onChange={(e) => preview({ ...shown, [key]: Number(e.target.value) })} /></label>)}
    {FLAGS.map(([key, label]) => <label key={key} className="me-check"><input type="checkbox" checked={!!shown[key]} onChange={(e) => preview({ ...shown, [key]: e.target.checked })} /> {label}</label>)}
    <Btn small kind="ghost" disabled={!active} onClick={() => preview({})}>Reset controls</Btn>
  </fieldset>;
}
