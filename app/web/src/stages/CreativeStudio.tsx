import { useEffect, useState } from 'react';
import { api } from '../api';
import { useAsync, useInterval } from '../hooks';
import { useProject } from '../pages/Project';
import { Btn, Card, Icon, Loading, Modal, Pill, StateBadge, useToast, AiIcon } from '../ui';
import { aggregate } from '../pipeline';
import { creativeStatus } from '../../../shared/src/creative';
import { CreativeConfigPanel, SnapshotSummary, useCreativeConfig } from './CreativeConfig';
import { ManualScript } from './ScriptWriter';

type Stage = 'script' | 'languages' | 'storyboard' | 'direction';
const names = (s: Stage[]) => s.map((x) => LABEL[x]).join(', ').replace(/, ([^,]*)$/, ' and $1');
const LABEL: Record<Stage, string> = { script: 'Script', languages: 'Languages', storyboard: 'Storyboard', direction: 'Animation Direction' };

interface Review {
  script: { id: string; state: string; has_content: boolean };
  storyboard: { id: string; state: string; has_content: boolean };
  direction: { id: string; state: string; has_content: boolean };
  languages: { id: string; state: string; has_content: boolean; lang: string }[];
  scenes: { scene_id: string; n: number; title: string; script: { section_id: string; kind: string; text: string } | null; storyboard: { visual_description: string; camera: string | null; seconds: number | null; transition: string | null }; direction: { has_plan: boolean; mode?: string; camera?: string | null; beats?: number; interactions?: number }; stale: boolean }[];
  uncovered_sections: string[];
  stale_scenes: string[];
  unplanned_scenes: string[];
}
interface Impact { stages: { stage: Stage; label: string; state: string; has_content: boolean; approved: boolean; scoped_to_scenes: number | null }[]; replaces: Stage[]; needs_reopen: Stage[]; downstream: { id: string; label: string; state: string; would_revoke: boolean }[]; note: string }
interface Job { id: string; state: string; progress: number; message: string; created_at: string; result?: { usage?: { requests: number; input_tokens: number | null; output_tokens: number | null; requests_without_token_counts: number } } | null; params: { ais?: Record<string, { provider: string; model: string | null; reasoning?: string | null }>; stages?: Stage[]; snapshot?: any }; checkpoints?: { stage: string; state: string; error: { message: string } | null }[]; error: { message: string; recovery?: string } | null }
interface Request { stages: Stage[]; sceneIds?: string[]; title: string }

const href = (id: string, part: string) => `#/p/${id}/${part}`;

/**
 * Creative Studio: one connected plan. Script, Storyboard and Animation Direction keep their own editors (the tabs beside this one);
 * this page runs them together, shows all three for each scene, previews what a change would replace, and offers one explicit approval.
 * It only plans: no artwork, rigging or animation is made here, and nothing is approved unless you click Approve.
 */
export function CreativeStudio() {
  const { project, find, reload } = useProject();
  const { push } = useToast();
  const review = useAsync(() => api.get<Review>(`/projects/${project.id}/creative/scenes`), [project.id, project.artifacts.map((a) => a.current_version_id + a.state).join()]);
  const jobs = useAsync(() => api.get<Job[]>(`/jobs?project_id=${project.id}&kind=creative_plan`), [project.id]);
  const assign = useAsync(() => api.get<{ stages: { stage: string; model: string | null; reasoning: string | null }[] }>('/ai/assignments'), []);
  const job = (jobs.data ?? []).filter((j: any) => j.kind === 'creative_plan')[0];
  const live = !!job && (job.state === 'queued' || job.state === 'running');
  useInterval(() => { jobs.reload(); if (live) review.reload(); }, live ? 1500 : 6000);
  // a finished run changes the project's artifacts: refresh the steppers and the scene review once it ends (or fails)
  useEffect(() => { if (job && !live) { reload(); review.reload(); } }, [job?.id, job?.state]); // eslint-disable-line react-hooks/exhaustive-deps

  const research = find('research');
  const researchOk = research?.state === 'approved';
  const cfg = useCreativeConfig();
  const seconds = cfg.draft?.seconds ?? 45;
  const [mode, setMode] = useState<'all' | 'steps' | 'manual'>('all');
  const [manual, setManual] = useState(false);
  const [req, setReq] = useState<Request | null>(null);
  const [impact, setImpact] = useState<Impact | null>(null);
  const [busy, setBusy] = useState(false);
  const [approving, setApproving] = useState(false);
  const [approval, setApproval] = useState<{ approved: string[]; skipped: { label: string }[]; stopped: { label: string; errors: string[] } | null } | null>(null);

  const ask = async (r: Request) => {
    if (cfg.errors.length) { push('error', cfg.errors[0]); return; }
    setImpact(null); setReq(r);
    try {
      const q = new URLSearchParams({ stages: r.stages.join(','), ...(r.sceneIds ? { sceneIds: r.sceneIds.join(',') } : {}) });
      setImpact(await api.get<Impact>(`/projects/${project.id}/creative/impact?${q}`));
    } catch (e) { push('error', e instanceof Error ? e.message : 'Could not check what this would change'); setReq(null); }
  };
  const go = async () => {
    if (!req || !impact) return;
    setBusy(true);
    try {
      // the configuration is saved first, so the run starts from exactly what is shown (and the server freezes it for this run)
      if (cfg.dirty && !(await cfg.save())) return;
      await api.post(`/projects/${project.id}/creative/generate`, { stages: req.stages, ...(req.sceneIds ? { sceneIds: req.sceneIds } : {}), replace: impact.replaces.length > 0, reopen: impact.needs_reopen.length > 0 });
      push('ok', 'Started. Nothing is approved; you review the result.');
      setReq(null); jobs.reload();
    } catch (e) { push('error', e instanceof Error ? e.message : 'Could not start'); } finally { setBusy(false); }
  };
  const act = async (verb: 'cancel' | 'retry') => {
    try { await api.post(`/jobs/${job!.id}/${verb}`); jobs.reload(); } catch (e) { push('error', e instanceof Error ? e.message : `Could not ${verb}`); }
  };
  const approveAll = async () => {
    setBusy(true);
    try {
      const r = await api.post<NonNullable<typeof approval>>(`/projects/${project.id}/creative/approve`, { confirm: true });
      setApproval(r); setApproving(false); reload(); review.reload();
      push(r.stopped ? 'warn' : 'ok', r.stopped ? `Approved ${r.approved.length}; stopped at ${r.stopped.label}` : 'Creative plan approved');
    } catch (e) { push('error', e instanceof Error ? e.message : 'Could not approve'); } finally { setBusy(false); }
  };

  // the languages step asks the AI only for required languages other than the script's own (the first one)
  const adapts = project.languages.slice(1).some((l) => !(cfg.server?.optionalLanguages ?? []).includes(l));
  const usesAI = (s: Stage) => s === 'script' || s === 'direction' || (s === 'languages' && adapts);
  const ai = (stage: string) => { const a = assign.data?.stages.find((x) => x.stage === stage); return a ? `${a.model ?? 'provider default'}, ${a.reasoning ?? 'default'} effort` : '…'; };
  const r = review.data;
  const parts: { stage: Stage; part: string; a?: { id: string; state: string; has_content: boolean } }[] = [{ stage: 'script', part: 'script', a: r?.script }, { stage: 'languages', part: 'localize', a: r?.languages.find((l) => l.lang === project.languages[0]) }, { stage: 'storyboard', part: 'storyboard', a: r?.storyboard }, { stage: 'direction', part: 'direction', a: r?.direction }];
  const plan = r && r.script.has_content && r.storyboard.has_content;
  const everyoneApproved = r && [r.script, r.storyboard, r.direction, ...r.languages].every((a) => a.state === 'approved');
  const elapsed = job ? Math.max(0, Math.round((Date.now() - new Date(job.created_at).getTime()) / 1000)) : 0;

  return (
    <>
      {(() => {
        // the same review bar every other step has (state, track, save on the left, the deliberate approval on the right)
        const st = creativeStatus({ artifacts: project.artifacts, languages: project.languages, settings: project.settings as never, configIssues: cfg.errors });
        const mine = project.artifacts.filter((x) => ['script_base', 'storyboard', 'animation_direction'].includes(x.kind) || (x.kind === 'script_lang' && !(cfg.server?.optionalLanguages ?? []).includes(x.lang_code ?? '')));
        const agg = st.complete ? 'approved' : aggregate(mine);
        const state = agg === 'none' ? 'not_started' : agg;
        const look = st.complete ? { icon: 'check', title: 'Creative plan approved by you.', hint: 'Visuals & Animation is open. Reopening any part asks first.', reached: 3 }
          : state === 'awaiting_review' ? { icon: 'clock', title: 'Parts of the plan await your decision.', hint: 'Open each tab to check it, or approve the whole plan below.', reached: 1 }
          : state === 'needs_revision' || state === 'failed' || state === 'rejected' ? { icon: 'alert', title: 'Needs another pass.', hint: st.blockers[0] ?? 'Update the parts marked for revision.', reached: 0 }
          : { icon: 'spark', title: state === 'not_started' ? 'Ready when you are.' : 'Plan in progress.', hint: st.blockers[0] ?? 'Review the parts, then approve the plan.', reached: 0 };
        return (
          <section className={`review rv-${state}`} aria-label="Review: Creative plan">
            <span className="rv-icon" aria-hidden="true"><Icon name={look.icon} /></span>
            <div className="rv-main">
              <div className="row gap wrap"><h3>Creative plan</h3><StateBadge state={state as never} /><span className="muted small">{st.completed}/{st.total} completed</span></div>
              <p className="rv-msg">{look.title} <span className="muted">{look.hint}</span></p>
              <ol className="rv-track">{['Draft', 'In review', 'Approved'].map((label, i) => <li key={label} className={i < look.reached ? 'done' : i === look.reached ? 'now' : ''} aria-current={i === look.reached ? 'step' : undefined}>{label}</li>)}</ol>
            </div>
            <div className="rv-actions rv-actions-forward">
              <div className="rv-save-action"><Btn disabled={!cfg.dirty || !!cfg.errors.length || cfg.saving} onClick={async () => { if (await cfg.save()) push('ok', 'Configuration saved. Nothing was regenerated.'); }}>{cfg.saving ? 'Saving…' : 'Save configuration'}</Btn></div>
              {!st.complete && <Btn kind="primary" disabled={!plan || live || !!everyoneApproved} onClick={() => setApproving(true)}>Approve Creative Plan <Icon name="arrow" small /></Btn>}
              {cfg.dirty && <div className="rv-more"><Btn small kind="ghost" onClick={cfg.discard}>Discard changes</Btn></div>}
            </div>
          </section>
        );
      })()}
      <Card title="Plan & Configuration">
        <p className="muted small" style={{ marginTop: 0 }}>
          Choose everything once. The same settings are used by Script, Storyboard and Animation Direction. This only plans: pictures, rigging and animation are made in Visuals &amp; Animation, and generated work is never approved for you.
        </p>
        {!researchOk && <div className="notice warn">Approve the topic in Research Studio first: the script is written from it.</div>}
        <CreativeConfigPanel />
        {cfg.server && (cfg.server.stale.script || cfg.server.stale.storyboard || cfg.server.stale.direction) && <p className="small" style={{ margin: '8px 0 0' }}><Pill tone="warn">{[cfg.server.stale.script && 'script', cfg.server.stale.storyboard && 'storyboard', cfg.server.stale.direction && 'motion plan'].filter(Boolean).join(', ')} made with other settings</Pill> Regenerate to apply them; nothing changes until you do.</p>}
        {cfg.dirty && <p className="muted small" style={{ margin: '8px 0 0' }}>Unsaved changes. Save them with the button above, or generate (which saves first).</p>}
        {cfg.server && <p className="muted small" style={{ margin: '8px 0 0' }}>Uses the AI settings you already chose: Script{adapts ? ' and language adaptation' : ''} {ai('script')}; Animation Direction {ai('direction')}. <a href="#/settings">Change in Settings</a>.</p>}
      </Card>

      <Card title="Generate">
        <div className="row gap wrap" role="radiogroup" aria-label="How to generate">
          {([['all', 'Generate all'], ['steps', 'Step by step'], ['manual', 'Manual']] as const).map(([id, label]) => (
            <label key={id} className="ai-profile"><input type="radio" name="creative-mode" checked={mode === id} onChange={() => setMode(id)} /> {label}</label>
          ))}
        </div>
        {mode === 'all' && (
          <div className="row gap wrap" style={{ marginTop: 12 }}>
            <Btn kind="primary" disabled={!researchOk || live || !!cfg.errors.length} onClick={() => ask({ stages: ['script', 'languages', 'storyboard', 'direction'], title: 'Generate Creative Plan' })}><AiIcon /> Generate Creative Plan <Icon name="arrow" small /></Btn>
            <span className="muted small">Script, languages, storyboard, then animation direction, from the settings above. The version in the script’s own language is copied from it. Each other required language is adapted by the AI, which uses extra tokens; have someone who speaks it check the result. Optional languages are left alone. Each finished step is saved, so a retry carries on from where it stopped. No approval is needed in between.</span>
          </div>
        )}
        {mode === 'steps' && (
          <div className="row gap wrap" style={{ marginTop: 12 }}>
            {parts.map(({ stage, a }) => (
              <Btn key={stage} disabled={live || !!cfg.errors.length || (stage === 'script' ? !researchOk : stage === 'direction' ? !r?.storyboard.has_content : !r?.script.has_content)} onClick={() => ask({ stages: [stage], title: `Generate ${LABEL[stage]}` })}>
                {usesAI(stage) && <AiIcon />} {a?.has_content ? 'Regenerate' : 'Generate'} {LABEL[stage]}
              </Btn>
            ))}
          </div>
        )}
        {mode === 'manual' && (
          <div className="stack" style={{ marginTop: 12 }}>
            <p className="small" style={{ margin: 0 }}>
              Write and edit by hand in <a href={href(project.id, 'script')}>Script</a>, <a href={href(project.id, 'storyboard')}>Storyboard</a> and <a href={href(project.id, 'direction')}>Animation Direction</a>. They share these scenes and this configuration, and editing makes no AI request.
            </p>
            <div className="row gap wrap">
              <Btn disabled={!researchOk || !!cfg.errors.length} onClick={async () => { if (!cfg.dirty || (await cfg.save())) setManual(true); }}>Get a prompt for my own AI, then import the answer…</Btn>
              <span className="muted small">The prompt is plain text; nothing is sent anywhere from here. The pasted answer is checked before it is saved.</span>
            </div>
          </div>
        )}
      </Card>
      {manual && <ManualScript artifactId={find('script_base')!.id} seconds={seconds} scenes={cfg.scenes} notes={cfg.draft?.notes ?? ''} onClose={() => setManual(false)} onDone={() => { setManual(false); reload(); review.reload(); }} />}

      {job && (
        <Card title={live ? 'Generating…' : job.state === 'failed' ? 'The last run stopped' : job.state === 'cancelled' ? 'The last run was cancelled' : 'Last run'}>
          <div className="stack">
            <div className="row gap wrap" style={{ alignItems: 'center' }}>
              <progress aria-label="Overall progress" value={job.state === 'succeeded' ? 1 : job.progress} max={1} style={{ flex: '1 1 200px' }} />
              <span className="small muted">{Math.round((job.state === 'succeeded' ? 1 : job.progress) * 100)}% · {elapsed}s</span>
            </div>
            <p className="small" style={{ margin: 0 }}>{job.message}</p>
            <SnapshotSummary snapshot={job.params.snapshot} ais={job.params.ais} />
            {job.result?.usage && <p className="muted small" style={{ margin: 0 }}>{job.result.usage.requests} AI request(s){job.result.usage.input_tokens != null ? `, ${job.result.usage.input_tokens} tokens in and ${job.result.usage.output_tokens ?? '?'} out` : ', token counts not reported by this provider'}.</p>}
            <div className="row gap wrap">
              {(job.checkpoints ?? []).map((c) => <Pill key={c.stage} tone={c.state === 'complete' ? 'good' : c.state === 'failed' ? 'bad' : 'info'}>{c.stage.replace('creative:', '').replace(/^direction:.*/, 'direction batch')}: {c.state}</Pill>)}
            </div>
            {job.error && <div className="notice bad" role="alert">{job.error.message}{job.error.recovery ? ` ${job.error.recovery}` : ''}</div>}
            <div className="row gap">
              {live && <Btn small kind="danger" onClick={() => act('cancel')}>Cancel</Btn>}
              {(job.state === 'failed' || job.state === 'cancelled') && <Btn small kind="primary" onClick={() => act('retry')}><AiIcon /> Retry from the last finished step</Btn>}
            </div>
          </div>
        </Card>
      )}

      {r ? (
        <Card title={`Scenes (${r.scenes.length})`}>
          {!r.scenes.length ? <p className="muted" style={{ margin: 0 }}>No scenes yet. Generate the plan, or write the script and storyboard by hand.</p> : (
            <>
              {r.uncovered_sections.length > 0 && <div className="notice warn">{r.uncovered_sections.length} script section(s) have no scene. Regenerate the storyboard to add them (matching scenes are kept).</div>}
              {r.stale_scenes.length > 0 && <div className="notice warn">{r.stale_scenes.length} scene(s) point at script sections that no longer exist. Regenerate the storyboard to update them.</div>}
              <div className="stack">
                {r.scenes.map((s) => (
                  <article key={s.scene_id} className="card" style={{ padding: 12 }} aria-label={`Scene ${s.n}`}>
                    <div className="row gap wrap" style={{ alignItems: 'center' }}>
                      <span className="scene-n">{s.n}</span><strong className="grow">{s.title}</strong>
                      {s.stale && <Pill tone="warn">script changed</Pill>}
                      {!s.direction.has_plan && <Pill tone="warn">no motion plan</Pill>}
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: 12, marginTop: 8 }}>
                      <div><div className="small muted">Script{s.script ? ` · ${s.script.kind}` : ''}</div><p style={{ margin: '2px 0' }}>{s.script ? `“${s.script.text}”` : 'No matching script section.'}</p></div>
                      <div><div className="small muted">Storyboard</div><p style={{ margin: '2px 0' }}>{s.storyboard.visual_description}</p><p className="small muted" style={{ margin: 0 }}>{[s.storyboard.camera, s.storyboard.seconds ? `${s.storyboard.seconds}s` : null, s.storyboard.transition].filter(Boolean).join(' · ')}</p></div>
                      <div><div className="small muted">Animation direction</div>{s.direction.has_plan ? <p style={{ margin: '2px 0' }}>{s.direction.mode}{s.direction.camera ? ` · camera ${s.direction.camera}` : ''}<span className="small muted"> · {s.direction.beats} beat(s), {s.direction.interactions} interaction(s)</span></p> : <p className="muted" style={{ margin: '2px 0' }}>Not planned yet.</p>}</div>
                    </div>
                    <div className="row gap wrap" style={{ marginTop: 8 }}>
                      <Btn small kind="ghost" disabled={live || !researchOk} onClick={() => ask({ stages: ['storyboard'], sceneIds: [s.scene_id], title: `Redraft scene ${s.n} in the storyboard` })}>Redraft scene</Btn>
                      <Btn small kind="ghost" disabled={live || !researchOk} onClick={() => ask({ stages: ['direction'], sceneIds: [s.scene_id], title: `Re-plan the motion for scene ${s.n}` })}><AiIcon /> {s.direction.has_plan ? 'Re-plan motion' : 'Plan motion'}</Btn>
                      <a className="btn btn-ghost btn-sm" href={href(project.id, 'storyboard')}>Edit by hand</a>
                    </div>
                  </article>
                ))}
              </div>
            </>
          )}
        </Card>
      ) : <Loading what="Loading scenes" />}

      <Card title="Review and approve">
        <div className="stack" style={{ marginBottom: 10 }}>
          {[find('script_base'), ...project.artifacts.filter((a) => a.kind === 'script_lang'), find('storyboard'), find('animation_direction')].filter(Boolean).map((a) => (
            <div key={a!.id} className="row gap wrap" style={{ alignItems: 'center' }}>
              <a href={href(project.id, a!.kind === 'script_base' ? 'script' : a!.kind === 'script_lang' ? 'localize' : a!.kind === 'storyboard' ? 'storyboard' : 'direction')}><strong>{a!.label}</strong></a>
              <StateBadge state={a!.state} />
              {a!.kind === 'script_lang' && cfg.server?.optionalLanguages.includes(a!.lang_code ?? '') && <Pill>Optional</Pill>}
            </div>
          ))}
        </div>
        <p className="muted small" style={{ marginTop: 0 }}>Each part can still be approved on its own in its tab. The Approve Creative Plan button at the top approves every part that is ready, in order, and stops at the first one that is not. Only you can approve.</p>
        {approval?.stopped && <div className="notice warn" role="status" style={{ marginTop: 8 }}><strong>Stopped at {approval.stopped.label}.</strong> {approval.approved.length ? `Approved first: ${approval.approved.join(', ')}. ` : ''}{approval.stopped.errors.join(' ')}</div>}
      </Card>

      {req && (
        <Modal title={req.title} onClose={() => setReq(null)}>
          {!impact ? <Loading what="Checking what this would change" /> : (
            <div className="stack">
              {impact.replaces.length > 0 ? <div className="notice warn">This replaces what {names(impact.replaces)} {impact.replaces.length === 1 ? 'has' : 'have'} now{req.sceneIds ? ` for ${req.sceneIds.length} scene(s)` : ''}. The earlier version stays in history.</div> : <div className="notice">Nothing exists yet, so nothing is replaced.</div>}
              {impact.needs_reopen.length > 0 && <div className="notice bad"><strong>{names(impact.needs_reopen)} {impact.needs_reopen.length === 1 ? 'is' : 'are'} approved.</strong> Continuing reopens {impact.needs_reopen.length === 1 ? 'it' : 'them'}; you will need to approve again.</div>}
              {impact.downstream.filter((d) => d.state !== 'not_started').length > 0 && (
                <div><div className="small muted">Sent back for revision because they depend on this:</div>
                  <ul className="small" style={{ margin: '4px 0', paddingLeft: 18 }}>{impact.downstream.filter((d) => d.state !== 'not_started').slice(0, 8).map((d) => <li key={d.id}>{d.label}{d.would_revoke ? ' (loses its approval)' : ''}</li>)}{impact.downstream.filter((d) => d.state !== 'not_started').length > 8 && <li>and {impact.downstream.filter((d) => d.state !== 'not_started').length - 8} more</li>}</ul></div>
              )}
              <p className="muted small" style={{ margin: 0 }}>{impact.note} Uses the saved AI settings; it will not switch provider or model. {adapts ? 'The storyboard step makes no AI request. Languages sends the script to the AI once for each required language other than its own.' : 'The languages and storyboard steps make no AI request.'}</p>
              <div className="row gap"><span className="grow" /><Btn onClick={() => setReq(null)}>Cancel</Btn><Btn kind="primary" disabled={busy} onClick={go}>{req.stages.some(usesAI) && <AiIcon />} {impact.replaces.length ? 'Replace and generate' : 'Generate'}</Btn></div>
            </div>
          )}
        </Modal>
      )}
      {approving && (
        <Modal title="Approve the creative plan?" onClose={() => setApproving(false)}>
          <div className="stack">
            <p style={{ margin: 0 }}>This approves, in order, every part that is ready: the script, each language version, the storyboard and the animation direction. Each one still has to pass its own checks, and the first that does not stops the rest.</p>
            <p className="muted small" style={{ margin: 0 }}>Approving unlocks Visuals &amp; Animation. You can reopen any part later; whatever depends on it is then marked for revision.</p>
            <div className="row gap"><span className="grow" /><Btn onClick={() => setApproving(false)}>Not yet</Btn><Btn kind="primary" disabled={busy} onClick={approveAll}>Approve</Btn></div>
          </div>
        </Modal>
      )}
    </>
  );
}
