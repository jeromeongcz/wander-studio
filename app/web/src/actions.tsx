import { DependencyReview } from './DependencyReview';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { api, ApiError } from './api';
import { Btn, Icon, Modal, StateBadge, useToast } from './ui';
import type { Artifact, State } from './types';
import { ask, askText } from './ask';

/**
 * Save artifact content. Approved work is protected by the server; when it refuses, ask once and retry with
 * reopen so the person knowingly accepts that downstream work will be marked for revision.
 */
export async function saveArtifact(id: string, content: unknown, opts: { baseVersionId?: string; narrow?: boolean } = {}): Promise<{ changed: boolean; invalidated: string[] }> {
  const preview = opts.narrow ? undefined : await api.post<{snapshot:string; affected:string[]; nodes:{id:string;label:string;state:string;current_version_id?:string}[]}>(`/artifacts/${id}/dependencies/preview`,{content});
  const affected = preview?.nodes.filter(a=>preview.affected.includes(a.id)&&a.current_version_id) ?? [];
  if (affected.length && !await ask({ title: 'Save and mark as out of date?', confirm: 'Save changes', message: `This change makes ${affected.length} saved dependent item(s) stale:
${affected.slice(0,8).map(a=>a.label).join('\n')}

Existing content stays in history.` })) throw new ApiError(0,'CANCELLED','Edit cancelled');
  // base_version_id lets the server refuse a save made from an older copy (another tab or device changed it meanwhile)
  const send = (reopen: boolean) => api.put(`/artifacts/${id}/content`, { content, ...(preview ? { snapshot: preview.snapshot } : {}), ...(reopen ? { reopen: true } : {}), ...(opts.baseVersionId !== undefined ? { base_version_id: opts.baseVersionId } : {}) });
  try {
    return await send(false);
  } catch (e) {
    if (e instanceof ApiError && e.code === 'PROTECTED') {
      // say exactly what depends on it (skipped when the artifact narrows its own impact, like Animation Direction)
      let detail = 'anything that depends on it will be marked "needs revision"';
      if (!opts.narrow) {
        const impact = await api.get<{ dependents: { label: string; would_revoke: boolean }[] }>(`/artifacts/${id}/impact`).catch(() => null);
        const hit = impact?.dependents.filter((d) => d.would_revoke) ?? [];
        detail = hit.length ? `${hit.length} approved or in-review item${hit.length === 1 ? '' : 's'} will be marked "needs revision": ${hit.slice(0, 5).map((d) => d.label).join(', ')}${hit.length > 5 ? `, and ${hit.length - 5} more` : ''}` : 'nothing that depends on it is approved yet';
      }
      if (!await ask({ title: 'Edit approved work?', confirm: 'Edit anyway', message: `This is approved. Edit it anyway?\n\nThe approved version stays in history, and ${detail}.` })) throw new ApiError(0, 'CANCELLED', 'Edit cancelled');
      return send(true);
    }
    throw e;
  }
}

export async function withReopen<T>(fn: (reopen: boolean) => Promise<T>): Promise<T> {
  try {
    return await fn(false);
  } catch (e) {
    if (e instanceof ApiError && e.code === 'PROTECTED') {
      if (!await ask({ title: 'Change approved work?', confirm: 'Change anyway', message: 'This is approved. Change it anyway?\n\nDependent work will be marked "needs revision"; the approved version stays in history.' })) throw new ApiError(0, 'CANCELLED', 'Cancelled');
      return fn(true);
    }
    throw e;
  }
}

/** What each state means to the person: icon, headline, what to do, and how far along the Draft → Review → Approved track it is. */
const LOOK: Record<State | 'empty', { icon: string; title: string; hint: string; reached: number }> = {
  empty: { icon: 'spark', title: 'Nothing to review yet.', hint: 'Create the content below to get started.', reached: 0 },
  not_started: { icon: 'spark', title: 'Ready when you are.', hint: 'Save your work, then submit it.', reached: 0 },
  in_progress: { icon: 'spark', title: 'Draft in progress.', hint: 'Read it through, then submit it for review.', reached: 0 },
  awaiting_review: { icon: 'clock', title: 'Your decision is needed.', hint: 'Check it carefully. Nothing moves on until you approve.', reached: 1 },
  approved: { icon: 'check', title: 'Approved by you.', hint: 'Editing it asks first and keeps this version in history.', reached: 3 },
  needs_revision: { icon: 'alert', title: 'Needs another pass.', hint: 'Update it, then submit it again.', reached: 0 },
  rejected: { icon: 'alert', title: 'Rejected.', hint: 'Rework it, then submit it again.', reached: 0 },
  failed: { icon: 'alert', title: 'Something failed.', hint: 'Fix the problem below and try again.', reached: 0 },
};

/** Review actions for one artifact: submit, approve, request revision, reject, history. Approval is always a deliberate click. */
export function ArtifactBar({ artifact, onChanged, children, actions }: { artifact: Artifact; onChanged: () => void; children?: ReactNode; actions?: ReactNode }) {
  const { push, fail } = useToast();
  const [dependencies,setDependencies]=useState(false);
  const [hist, setHist] = useState<any>(null);
  const [burst, setBurst] = useState(false);
  const [pick, setPick] = useState<string[]>([]);
  const [cmp, setCmp] = useState<{ a: { seq: number }; b: { seq: number }; changes: { path: string; before: string; after: string }[]; same: boolean; truncated: boolean } | null>(null);
  const a = artifact;
  const look = !a.current_version_id && a.state === 'not_started' ? LOOK.empty : LOOK[a.state];
  const submit = async () => {
    const r = await api.post(`/artifacts/${a.id}/submit`);
    push(r.warnings?.length ? 'warn' : 'ok', r.warnings?.length ? 'Submitted for review, with warnings' : 'Submitted for review', r.warnings);
    onChanged();
  };
  const approve = async () => {
    await api.post(`/artifacts/${a.id}/approve`);
    push('ok', `${a.label} approved`);
    setBurst(true);
    setTimeout(() => setBurst(false), 1400);
    onChanged();
  };
  const simple = (path: string, msg: string) => async () => {
    let note: string | undefined;
    if (path === 'reject' || path === 'request-revision') {
      const typed = await askText({ title: path === 'reject' ? 'Reject this?' : 'Request changes?', message: 'Note (optional)', confirm: path === 'reject' ? 'Reject' : 'Request changes' });
      if (typed === null) return;
      note = typed.trim() || undefined;
    }
    await api.post(`/artifacts/${a.id}/${path}`, { note });
    push('ok', msg);
    onChanged();
  };
  const openHistory = async () => {
    try {
      setHist(await api.get(`/artifacts/${a.id}/history`));
    } catch (e) {
      fail(e);
    }
  };
  return (
    <>
      <section className={`review rv-${a.state}${burst ? ' celebrate' : ''}`} aria-label={`Review: ${a.label}`}>
        <span className="rv-icon" aria-hidden="true">
          <Icon name={look.icon} />
          {burst && <span className="rv-burst">{Array.from({ length: 10 }, (_, i) => <i key={i} style={{ '--a': `${i * 36}deg` } as React.CSSProperties} />)}</span>}
        </span>
        <div className="rv-main">
          <div className="row gap wrap">
            <h3>{a.label}</h3>
            <StateBadge state={a.state} />
            {children}
          </div>
          <p className="rv-msg">{look.title} <span className="muted">{look.hint}</span></p>
          {a.last_error && <p className="small" style={{ color: 'var(--bad)', margin: 0 }}>{a.last_error}</p>}
          <ol className="rv-track">
            {['Draft', 'In review', 'Approved'].map((label, i) => (
              <li key={label} className={i < look.reached ? 'done' : i === look.reached ? 'now' : ''} aria-current={i === look.reached ? 'step' : undefined}>{label}</li>
            ))}
          </ol>
        </div>
        <div className={`rv-actions${actions ? ' rv-actions-forward' : ''}`}>
          {actions && <div className="rv-save-action">{actions}</div>}
          {a.state === 'awaiting_review' && <button type="button" className="btn btn-primary btn-lg" onClick={() => approve().catch(fail)}><Icon name="check" small /> Approve</button>}
          {a.state !== 'awaiting_review' && a.state !== 'approved' && (
            <Btn kind="primary" onClick={submit} disabled={!a.current_version_id} title={a.current_version_id ? 'Run readiness checks and ask for approval' : 'There is nothing to review yet'}>Submit for review <Icon name="arrow" small /></Btn>
          )}
          <div className="rv-more">
            <Btn small onClick={()=>setDependencies(true)}>Dependencies &amp; recovery</Btn>
            {(a.state === 'awaiting_review' || a.state === 'approved') && <Btn small onClick={simple('request-revision', 'Marked as needing revision')}>Request changes</Btn>}
            {a.state === 'awaiting_review' && <Btn small kind="danger" onClick={simple('reject', 'Rejected')}>Reject</Btn>}
            {a.current_version_id && <Btn small kind="ghost" onClick={openHistory}><Icon name="clock" small /> History</Btn>}
          </div>
        </div>
      </section>
      {dependencies && <DependencyReview projectId={a.project_id} onChanged={onChanged} onClose={()=>setDependencies(false)}/>}
      {hist && (
        <Modal title={`History: ${a.label}`} wide onClose={() => setHist(null)}>
          <div className="grid g2">
            <div>
              <h4>Versions</h4>
              <table>
                <tbody>
                  {[...hist.versions].reverse().map((v: any) => (
                    <tr key={v.id}>
                      <td>#{v.seq}</td>
                      <td className="small">{new Date(v.created_at).toLocaleString()}</td>
                      <td>
                        {v.approved_at ? <span className="pill pill-good">approved</span> : <span className="muted small">{v.created_by}</span>}
                        {hist.notes?.[v.id]?.label && <div className="small"><b>{hist.notes[v.id].label}</b></div>}
                        {hist.notes?.[v.id]?.provider && <div className="muted small">{hist.notes[v.id].provider}{hist.notes[v.id].model ? ` · ${hist.notes[v.id].model}` : ''}{hist.notes[v.id].reasoning ? ` · ${hist.notes[v.id].reasoning} effort` : ''}</div>}
                      </td>
                      <td><label className="small row gap"><input type="checkbox" aria-label={`Compare version ${v.seq}`} checked={pick.includes(v.id)} onChange={(e) => setPick((cur) => (e.target.checked ? [...cur, v.id].slice(-2) : cur.filter((x) => x !== v.id)))} /> compare</label></td>
                      <td><Btn small kind="ghost" onClick={async () => { const label = await askText({ title: 'Label this version', message: 'Up to 80 characters. Labelled versions are never removed by cleanup. Leave empty to clear.', confirm: 'Save label', value: hist.notes?.[v.id]?.label ?? '' }); if (label === null) return; try { await api.put(`/versions/${v.id}/label`, { label: label.trim() || null }); setHist(await api.get(`/artifacts/${a.id}/history`)); } catch (e) { fail(e); } }}>Label</Btn></td>
                      <td>
                        <Btn
                          small
                          onClick={async () => {
                            await withReopen((reopen) => api.post(`/artifacts/${a.id}/restore`, { versionId: v.id, reopen }).catch((e) => { throw e; }));
                            push('ok', `Restored version #${v.seq} as a new version`);
                            setHist(null);
                            onChanged();
                          }}
                        >
                          Restore
                        </Btn>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {pick.length === 2 && (
              <div style={{ gridColumn: '1 / -1' }}>
                <Btn small kind="primary" onClick={async () => { try { setCmp(await api.get(`/artifacts/${a.id}/versions/compare?a=${pick[0]}&b=${pick[1]}`)); } catch (e) { fail(e); } }}>Compare the two selected versions</Btn>
              </div>
            )}
            {cmp && (
              <div style={{ gridColumn: '1 / -1' }} aria-label="Version comparison">
                <h4>Version #{cmp.a.seq} compared with #{cmp.b.seq}</h4>
                {cmp.same ? <p className="muted small">They are identical.</p> : (
                  <table><thead><tr><th>Where</th><th>#{cmp.a.seq}</th><th>#{cmp.b.seq}</th></tr></thead><tbody>
                    {cmp.changes.map((c, i) => <tr key={i}><td className="small"><code>{c.path}</code></td><td className="small">{c.before}</td><td className="small">{c.after}</td></tr>)}
                  </tbody></table>
                )}
                {cmp.truncated && <p className="muted small">Only the first changes are shown.</p>}
              </div>
            )}
            <div>
              <h4>Review events</h4>
              <table>
                <tbody>
                  {[...hist.events].reverse().map((e: any) => (
                    <tr key={e.id}>
                      <td className="small">{new Date(e.created_at).toLocaleTimeString()}</td>
                      <td className="small">
                        {e.from_state} → <strong>{e.to_state}</strong>
                      </td>
                      <td className="small muted">{e.actor}{e.note ? `: ${e.note}` : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}
