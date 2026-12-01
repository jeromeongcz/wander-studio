// A change that is on screen but not saved: controls, corrections and camera fixes all go through it. It explains what
// it does, re-checks the result without saving, and only Apply turns it into a draft revision (which Undo reverses).
import { useEffect, useState } from 'react';
import { Btn, Pill } from '../../ui';
import type { EditorOp } from '../../../../shared/src/motion-ops';
import { fetchChecks, summary } from './checksApi';
import type { ChecksReport } from './checksApi';

export interface Proposal { source: 'controls' | 'check' | 'camera'; title: string; explanation: string; ops: EditorOp[]; skipped?: string[] }

export function ProposalBar({ proposal, path, revision, disabled, onApply, onCancel }: {
  proposal: Proposal; path: string; revision: string; disabled: boolean; onApply: () => void; onCancel: () => void;
}) {
  const [compare, setCompare] = useState<{ before: ChecksReport; after: ChecksReport }>();
  const [error, setError] = useState('');
  useEffect(() => {
    setCompare(undefined); setError('');
    if (!proposal.ops.length) return;
    const stop = new AbortController();
    // wait for a slider to settle before measuring
    const timer = setTimeout(() => {
      void Promise.all([fetchChecks(path, { revision }, stop.signal), fetchChecks(path, { revision, ops: proposal.ops }, stop.signal)])
        .then(([before, after]) => { if (!stop.signal.aborted) setCompare({ before, after }); })
        .catch((e: Error) => { if (!stop.signal.aborted) setError(e.message); });
    }, 500);
    return () => { clearTimeout(timer); stop.abort(); };
  }, [JSON.stringify(proposal.ops), path, revision]);
  return <div className="me-proposal notice" role="status" aria-label="Unsaved preview">
    <div className="grow">
      <b>Preview: {proposal.title}</b> <span className="small">{proposal.explanation}</span>
      {!!proposal.skipped?.length && <ul className="small">{proposal.skipped.map((s) => <li key={s}>{s}</li>)}</ul>}
      {proposal.ops.length > 0 && <div className="small row gap wrap">
        {compare ? <>
          <span>Checks now: {summary(compare.before)}</span><span>After: {summary(compare.after)}</span>
          <Pill tone="info">Visibility {compare.before.overall} → {compare.after.overall}</Pill>
        </> : error ? <span className="me-status-failed">This cannot be applied: {error}</span> : <span className="muted">Checking the result…</span>}
      </div>}
    </div>
    <Btn small kind="primary" disabled={disabled || !proposal.ops.length || !compare} onClick={onApply}>Apply</Btn>
    <Btn small onClick={onCancel}>Cancel preview</Btn>
  </div>;
}
