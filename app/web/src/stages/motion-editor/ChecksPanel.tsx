import { useEffect, useState } from 'react';
import { arcOps, controlOps, loopOps } from '../../../../shared/src/motion-controls';
import type { Controls, ControlResult } from '../../../../shared/src/motion-controls';
import type { IsWithin, OpMotion } from '../../../../shared/src/motion-ops';
import type { ViewBox } from '../../../../shared/src/motion-camera';
import { Btn, Pill, useToast, AiIcon } from '../../ui';
import type { RigJoint } from './artwork';
import { NumberField } from './Inspector';
import { CAMERA_FIXES, cameraProposal } from './CameraPanel';
import type { CameraFix } from './CameraPanel';
import { STATUS_LABEL, fetchChecks } from './checksApi';
import type { Check, ChecksReport, Status } from './checksApi';
import type { Proposal } from './Proposal';

const CATEGORY: Record<string, string> = {
  data: 'Motion data', easing: 'Easing', 'rig-plan': 'Rig coverage', 'joint-relations': 'Joint relations', 'joint-limits': 'Joint limits', visibility: 'Visibility', framing: 'Framing', clipping: 'Clipping',
  shake: 'Shaking', abrupt: 'Abrupt motion', mechanical: 'Mechanical motion', weight: 'Anticipation / follow-through', 'foot-sliding': 'Foot sliding', ground: 'Ground contact', balance: 'Balance', overlap: 'Layer overlap', 'layer-order': 'Layer order', loop: 'Loop',
};
const TONE: Record<Status, 'bad' | 'warn' | 'info' | 'good' | 'neutral'> = { error: 'bad', warning: 'warn', info: 'info', passed: 'good', na: 'neutral' };

/** The rule corrections: what each does, and the edit it proposes for one subject. */
const CORRECTIONS: Record<string, { label: string; why: string; run?: (m: OpMotion, t: string, w: IsWithin, j: RigJoint[]) => ControlResult }> = {
  smooth: { label: 'Smooth', why: 'Eases hard keys and pulls jittery ones toward their neighbours.', run: controlled({ smoothing: 1 }, false) },
  arc: { label: 'Add a gentle arc', why: 'Bends straight position moves and eases them.', run: (m, t, w) => arcOps(m, [t], w) },
  loop: { label: 'Make it loop', why: 'Plays the movement sooner and eases back to the starting pose by the end.', run: (m, t, w) => loopOps(m, [t], w) },
  'visibility-up': { label: 'Make more visible (2×)', why: 'Doubles every movement away from the starting pose, within joint limits.', run: controlled({ intensity: 2 }, true) },
  'visibility-down': { label: 'Tone down', why: 'Reduces every movement to 60%.', run: controlled({ intensity: 0.6 }, true) },
  clamp: { label: 'Hold within limits', why: 'Brings turning keys back inside the joint limits.', run: controlled({}, false) },
  anticipation: { label: 'Add anticipation', why: 'A small move the other way before the biggest move.', run: controlled({ anticipation: 0.15 }, false) },
  'follow-through': { label: 'Add follow-through', why: 'Overshoots and settles after the biggest move.', run: controlled({ followThrough: 0.15 }, false) },
};
function controlled(c: Controls, parts: boolean) {
  return (m: OpMotion, t: string, w: IsWithin, j: RigJoint[]) => controlOps(m, [t], c, w, j, parts);
}

export function ChecksPanel({ path, revision, motion, selection, box, isWithin, joints, name, disabled, active, onFocus, onPropose, onAskAI }: {
  path: string; revision: string; motion: OpMotion; selection: string[]; box: ViewBox; isWithin: IsWithin; joints: RigJoint[]; name: (id: string) => string; disabled: boolean;
  /** The tab is showing, so results may be refreshed. */
  active: boolean;
  onFocus: (check: Check) => void; onPropose: (p: Proposal) => void; onAskAI?: (instruction: string) => void;
}) {
  const { fail } = useToast();
  const [report, setReport] = useState<ChecksReport>();
  const [scope, setScope] = useState<'scene' | 'selection'>('scene');
  const [range, setRange] = useState<{ from: number; to: number }>();
  const [running, setRunning] = useState(false);
  const [open, setOpen] = useState<string>();
  const [showClear, setShowClear] = useState(false);
  const run = async () => {
    setRunning(true);
    try {
      const to = range ? Math.min(range.to, motion.duration) : motion.duration;
      setReport(await fetchChecks(path, { revision, ...(scope === 'selection' && selection.length ? { targets: selection } : {}), from: range ? Math.min(range.from, to - 0.05) : 0, to }));
    } catch (e) { fail(e); } finally { setRunning(false); }
  };
  // results that were asked for follow the saved motion, so an applied correction is inspected again
  useEffect(() => { if (active && report && report.revision !== revision && !disabled) void run(); }, [revision, active, disabled]);
  const fix = async (check: Check, id: string) => {
    try {
      const correction = CORRECTIONS[id];
      if (!check.target) throw new Error('This finding does not name a layer.');
      if (!correction) { onPropose(await cameraProposal(id as CameraFix, path, revision, motion, box, [check.target])); return; }
      const result = correction.run!(motion, check.target, isWithin, joints);
      onPropose({ source: 'check', title: `${correction.label} · ${name(check.target)}`, explanation: `${correction.why}${result.changed.length ? ` Changes ${result.changed.join(', ')}.` : ' Nothing can be changed by this rule.'}`, ops: result.ops, skipped: result.skipped });
    } catch (e) { fail(e); }
  };
  const stale = !!report && report.revision !== revision;
  const listed = (report?.checks ?? []).filter((c) => showClear || (c.status !== 'passed' && c.status !== 'na'));

  return <>
    <div className="me-form">
      <label className="me-field"><span>Visibility of</span>
        <select value={scope} onChange={(e) => setScope(e.target.value as 'scene')}><option value="scene">Every moving layer</option><option value="selection">The selection</option></select></label>
      <label className="me-check"><input type="checkbox" checked={!!range} onChange={(e) => setRange(e.target.checked ? { from: 0, to: motion.duration } : undefined)} /> Time range</label>
      {range && <>
        <NumberField label="From (s)" value={range.from} step={0.1} min={0} max={motion.duration} onCommit={(from) => setRange({ ...range, from })} />
        <NumberField label="To (s)" value={range.to} step={0.1} min={0} max={motion.duration} onCommit={(to) => setRange({ ...range, to })} />
      </>}
      <div className="me-wide row gap wrap">
        <Btn small kind="primary" disabled={disabled || running} onClick={run}>{running ? 'Checking…' : report ? 'Check again' : 'Run checks'}</Btn>
        <span className="muted small">{disabled ? 'Waiting for the edit to save.' : 'Measured locally from rendered frames. No AI. Nothing changes without Apply.'}</span>
      </div>
    </div>
    {stale && <p className="notice warn small">The motion changed since these results.</p>}
    {report && <>
      <section aria-label="Motion visibility">
        <div className="me-row"><b className="grow">Motion visibility</b><Pill tone={report.overall === 'Excessive' || report.overall === 'No visible motion' ? 'warn' : 'info'}>{report.overall}</Pill></div>
        <p className="muted small">{report.range.from.toFixed(1)}–{report.range.to.toFixed(1)}s, {report.sample_fps} samples a second.</p>
        <ul className="me-findings">{report.visibility.map((v) => <li key={v.target}>
          <details><summary>{name(v.target)} · {v.rating}</summary>
            <p className="small">Travel {v.travel_percent}% of the picture ({v.travel_own_percent}% of its own size; {v.own_travel_percent}% without the camera). Turns {v.rotation_degrees}°. Size changes {v.size_change_percent}%. Opacity changes {v.opacity_change_percent}%. Peak {v.peak_travel_percent_per_second}%/s and {v.peak_degrees_per_second}°/s. In the picture {v.on_screen_percent}% of the time; moving {v.moving_percent}% of it. {v.samples} frames.{v.unmeasured ? ` ${v.unmeasured} text or linked part(s) could not be measured.` : ''}{v.note ? ` ${v.note}` : ''}</p>
          </details></li>)}</ul>
        <details><summary className="small">How ratings are decided</summary><ul className="small">{Object.entries(report.thresholds).map(([k, v]) => <li key={k}>{k.replace(/_/g, ' ')}: {Array.isArray(v) ? `Subtle from ${v[0]}, Moderate from ${v[1]}, Strong from ${v[2]}` : `Excessive above ${v}`}</li>)}</ul></details>
      </section>
      <section aria-label="Check results">
        <div className="me-chips">{(['error', 'warning', 'info', 'passed', 'na'] as Status[]).map((s) => <Pill key={s} tone={TONE[s]}>{report.checks.filter((c) => c.status === s).length} {STATUS_LABEL[s]}</Pill>)}</div>
        <label className="me-check"><input type="checkbox" checked={showClear} onChange={(e) => setShowClear(e.target.checked)} /> Show passed and not applicable</label>
        <ul className="me-findings">{listed.map((c) => <li key={c.id} className={open === c.id ? 'on' : ''}>
          <button type="button" className="me-finding" onClick={() => { setOpen(c.id); onFocus(c); }}>
            <Pill tone={TONE[c.status]}>{STATUS_LABEL[c.status]}</Pill><span><b>{CATEGORY[c.category] ?? c.category}</b> {c.message}</span>
          </button>
          {c.fixes?.map((id) => <Btn key={id} small disabled={disabled || stale} onClick={() => fix(c, id)}>{CORRECTIONS[id]?.label ?? CAMERA_FIXES[id as CameraFix]?.[0] ?? id}</Btn>)}
          {c.unavailable && <p className="muted small">{c.unavailable}{onAskAI && c.status !== 'passed' && !c.unavailable.includes('Artwork step') && <> <Btn small kind="ghost" disabled={disabled} onClick={() => onAskAI(`Fix this: ${c.message}`.slice(0, 500))}><AiIcon /> Ask AI…</Btn></>}</p>}
        </li>)}</ul>
        {!listed.length && <p className="muted small">No errors, warnings or notes.</p>}
      </section>
    </>}
  </>;
}
