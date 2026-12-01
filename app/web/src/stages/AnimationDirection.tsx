import { useEffect, useState } from 'react';
import { api } from '../api';
import { saveArtifact, ArtifactBar } from '../actions';
import { useAsync, useInterval } from '../hooks';
import { useProject } from '../pages/Project';
import { Btn, Card, Empty, Loading, Modal, Pill, useToast, AiIcon } from '../ui';
import { useCinematic } from './Direction';
import { ask } from '../ask';

type Mode = 'static' | 'animated';
type Intensity = 'subtle' | 'medium' | 'strong';
interface Beat { start: number; end: number; actor: string; action: string }
interface Interaction { actor: string; action: string; target?: string }
interface Requirement { type: 'artwork' | 'rig' | 'motion'; name: string; note?: string }
interface SceneDir {
  scene_id: string; mode: Mode; notes?: string; characters?: string[]; environment?: string; objects?: string[];
  profile?: Profile; expressions?: { at: number; actor: string; expression: string }[]; gestures?: { start: number; end: number; actor: string; gesture: string }[]; body_language?: string;
  environment_motion?: { element: string; motion: string }[]; prop_motion?: { prop: string; motion: string }[]; physics?: { gravity?: boolean; wind?: number; ground_contact?: boolean }; timing?: { easing?: string }; continuity?: string;
  layers?: { name: string; depth: 'background' | 'middle' | 'foreground' }[]; joints?: { name: string; parent?: string; pivot_x: number; pivot_y: number; min_deg?: number; max_deg?: number }[]; masks?: string[]; constraints?: string[];
  interactions?: Interaction[]; camera?: { movement: string; intensity?: Intensity }; beats?: Beat[]; asset_requirements?: Requirement[];
}
type Profile = 'static' | 'subtle' | 'natural' | 'cinematic' | 'full' | 'custom';
export const PROFILE_LABEL: Record<Profile, string> = { static: 'Static', subtle: 'Subtle', natural: 'Natural', cinematic: 'Cinematic', full: 'Full animation', custom: 'Custom' };
interface Direction { schema: 3; mode: Mode; profile: { intensity: Intensity; preset?: Profile }; scenes: SceneDir[] }
interface Impact { scene_id: string; changes: string[]; artwork: boolean; motion: boolean; asset_state: string | null; would_revise: boolean; approved_asset_affected: boolean }

const lines = (v?: string[]) => (v ?? []).join('\n');
const toList = (t: string) => t.split('\n').map((x) => x.trim()).filter(Boolean);

/** Deterministic starting point from the storyboard (no AI): its animation plan and camera become the first draft. */
function draftFor(sc: any): SceneDir {
  const plan = sc.animation_plan;
  const animated = plan?.mode === 'animated';
  const split = (t?: string) => (t ?? '').split(/[,;]/).map((x) => x.trim()).filter(Boolean);
  return {
    scene_id: sc.scene_id, mode: animated ? 'animated' : 'static',
    ...(animated ? { characters: split(plan.characters), environment: plan.environment || plan.setting || '', objects: split(plan.props), beats: (plan.beats ?? []).map((b: any) => ({ start: b.start, end: b.end, actor: b.actor, action: b.action })) } : {}),
    ...(animated && plan.body ? { body_language: String(plan.body).slice(0, 200) } : {}),
    ...(animated && plan.continuity ? { continuity: String(plan.continuity).slice(0, 200) } : {}),
    ...(sc.camera?.movement ? { camera: { movement: sc.camera.movement } } : {}),
  };
}
/** A saved scene that only says still or animated has no plan yet. */
const unplanned = (s: SceneDir) => Object.keys(s).every((k) => k === 'scene_id' || k === 'mode' || k === 'plan_review');

/**
 * Animation Direction Studio: planning only. Per scene the person plans characters, environment, objects,
 * interactions, camera, choreography and the assets Visuals & Animation must make. Nothing is drawn or animated here.
 */
export function AnimationDirectionStage() {
  const { project, find, reload } = useProject();
  const art = find('animation_direction');
  const sb = find('storyboard')!;
  const { push, fail } = useToast();
  const cinematic = useCinematic();
  const sbDoc = useAsync(() => api.get<any>(`/artifacts/${sb.id}`), [sb.id, sb.current_version_id]);
  const doc = useAsync(() => (art ? api.get<any>(`/artifacts/${art.id}`) : Promise.resolve(null)), [art?.id, art?.current_version_id]);
  const review = useAsync(() => (art?.current_version_id ? api.get<{ artifact_state: string; scenes: { scene_id: string; reviewed: boolean; summary: string }[] }>(`/artifacts/${art.id}/direction/review`) : Promise.resolve(null)), [art?.id, art?.current_version_id, art?.state]);
  const [d, setD] = useState<Direction>({ schema: 3, mode: 'static', profile: { intensity: 'medium' }, scenes: [] });
  const [dirty, setDirty] = useState(false);
  const [loadedVersion, setLoadedVersion] = useState<string>('');
  const [open, setOpen] = useState<string | null>(null);
  const [drafting, setDrafting] = useState<{ id: string; scenes: number } | null>(null);
  // follow the drafting job; its result is a new unapproved version, so just reload when it ends
  useInterval(async () => {
    if (!drafting) return;
    const j = await api.get<any>(`/jobs/${drafting.id}`);
    if (['queued', 'running'].includes(j.state)) return;
    setDrafting(null);
    if (j.state === 'succeeded') {
      const r = j.result ?? {};
      push('ok', `Drafted ${r.drafted ?? 0} scene plan${r.drafted === 1 ? '' : 's'}${r.kept_existing ? `, kept ${r.kept_existing} you had already planned` : ''}${r.local ? `, ${r.local} flat scene${r.local === 1 ? "" : "s"} planned locally without asking the AI` : ""}${r.reused ? `, ${r.reused} reused from an identical earlier answer` : ""}${r.skipped ? `, ${r.skipped} could not be drafted` : ''}. Review them, then approve.`, r.repairs?.length ? r.repairs.slice(0, 5) : undefined);
      setDirty(false); doc.reload(); reload();
    } else if (j.state === 'failed') fail(new Error(j.error?.message ?? 'Drafting failed. Nothing was changed.'));
    else push('warn', 'Drafting was cancelled. Nothing was changed.');
  }, drafting ? 1500 : null);
  const [impact, setImpact] = useState<Impact[] | null>(null);
  const storyScenes: any[] = (sbDoc.data?.content?.scenes ?? []).filter((s: any) => s.scene_id);

  useEffect(() => {
    if (dirty || doc.loading) return;
    const c = doc.data?.content;
    setLoadedVersion(doc.data?.current_version_id ?? '');
    if (c) setD({ schema: 3, mode: c.mode, profile: c.profile ?? { intensity: 'medium' }, scenes: c.scenes });
    else if ((project.settings.animatedSvg?.mode ?? 'static') !== 'static') setD((x) => ({ ...x, mode: 'animated' }));
  }, [doc.data, doc.loading, dirty, project.settings.animatedSvg?.mode]);

  if (!art) return <Empty>This video has no animation direction yet. Reload the page.</Empty>;
  if (sbDoc.loading || doc.loading) return <Loading what="Loading animation direction" />;
  if (!storyScenes.length) return <Empty>Save the storyboard first. Each scene is planned here as still or animated.</Empty>;

  /** Ask the selected AI provider for plans for the scenes that have none. Always confirmed first; nothing is approved. */
  const draftWithAI = async () => {
    const planned = new Set(d.scenes.filter((x) => x.characters?.length || x.environment || x.beats?.length || x.objects?.length).map((x) => x.scene_id));
    const todo = storyScenes.filter((x) => !planned.has(x.scene_id));
    if (!todo.length) { push('warn', 'Every scene already has a plan. Edit one, or clear it to draft it again.'); return; }
    if (!await ask({ title: 'Draft plans with AI?', confirm: 'Draft plans', ai: true, message: `Ask the selected AI provider to draft plans for ${todo.length} scene${todo.length === 1 ? '' : 's'}?\n\nOnly each scene’s picture description and narration line are sent. Scenes you have already planned are not touched, and nothing is approved. If the provider is Claude Code, this uses your Claude plan.` })) return;
    const call = (reopen: boolean) => api.post<{ job: { id: string }; scenes: number }>(`/artifacts/${art!.id}/direction/draft`, { reopen });
    try {
      let r;
      try { r = await call(false); } catch (e: any) { if (e.code === 'PROTECTED' && await ask({ title: 'Reopen approved direction?', confirm: 'Reopen and draft', ai: true, message: 'This direction is approved. Drafting adds a new version and marks the scenes it changes for revision.' })) r = await call(true); else throw e; }
      setDrafting({ id: r.job.id, scenes: r.scenes });
    } catch (e) { fail(e); }
  };
  const edit = (next: Direction) => { setD(next); setDirty(true); };
  /** The storyboard's own plan for an animated scene that has none saved. Shown for editing; nothing is saved until the person saves. */
  const fromStoryboard = (id: string): SceneDir | null => {
    const saved = d.scenes.find((s) => s.scene_id === id);
    const st = storyScenes.find((x) => x.scene_id === id);
    if (d.mode !== 'animated' || st?.animation_plan?.mode !== 'animated' || (saved && (saved.mode !== 'animated' || !unplanned(saved)))) return null;
    return { ...saved, ...draftFor(st) };
  };
  const sceneOf = (id: string): SceneDir => fromStoryboard(id) ?? d.scenes.find((s) => s.scene_id === id) ?? { scene_id: id, mode: d.mode === 'animated' ? 'animated' : 'static' };
  const prefilled = storyScenes.filter((x) => fromStoryboard(x.scene_id)).length;
  const setScene = (id: string, patch: Partial<SceneDir>) => edit({ ...d, scenes: [...d.scenes.filter((s) => s.scene_id !== id), { ...sceneOf(id), ...patch }] });
  /** Ask the server (fixed rules, no AI) what this scene's plan needs, and add whatever is not listed yet. */
  const derive = async (id: string) => {
    try {
      const r = await api.post<{ scenes: { scene_id: string; requirements: Requirement[] }[] }>(`/artifacts/${art!.id}/direction-requirements`, { content: { ...d, schema: 3, scenes: d.mode === 'static' ? [] : storyScenes.map((x) => sceneOf(x.scene_id)) } });
      const mine = r.scenes.find((x) => x.scene_id === id)?.requirements ?? [];
      const have = sceneOf(id).asset_requirements ?? [];
      const add = mine.filter((m) => !have.some((h) => h.type === m.type && h.name.toLowerCase() === m.name.toLowerCase()));
      setScene(id, { asset_requirements: [...have, ...add] });
      push('ok', add.length ? `Added ${add.length} required asset${add.length === 1 ? '' : 's'}` : 'Every needed asset is already listed');
    } catch (e) { fail(e); }
  };
  const content = (): Direction => ({ ...d, schema: 3, scenes: d.mode === 'static' ? [] : storyScenes.map((s) => sceneOf(s.scene_id)) });

  const preview = async () => {
    try {
      const r = await api.post<{ scenes: Impact[] }>(`/artifacts/${art.id}/direction-impact`, { content: content() });
      const affects = r.scenes.filter((s) => s.would_revise);
      if (affects.length) setImpact(r.scenes); else await save();
    } catch (e) { fail(e); }
  };
  const save = async () => {
    try {
      const r = await saveArtifact(art.id, content(), { baseVersionId: loadedVersion, narrow: true });
      setDirty(false); setImpact(null);
      push('ok', r.changed ? (r.invalidated.length ? `Saved. ${r.invalidated.length} dependent item(s) marked for revision` : 'Animation direction saved') : 'No changes to save');
      reload();
    } catch (e) { fail(e); }
  };
  const movements = cinematic.data?.cameras.map((c) => c.id) ?? ['static', 'zoom', 'pan', 'ken_burns'];

  return (
    <div className="stack">
      <ArtifactBar artifact={art} onChanged={reload} actions={<><Btn onClick={draftWithAI} disabled={!!drafting || dirty} title={dirty ? 'Save your changes first' : 'Ask the selected AI provider to draft plans for scenes that have none'}><AiIcon /> {drafting ? 'Drafting…' : 'Draft with AI…'}</Btn><Btn kind="primary" onClick={preview} disabled={!dirty && !prefilled && !!art.current_version_id}>Save direction</Btn></>} />
      {drafting && <div className="notice row gap" role="status"><span className="grow">Drafting {drafting.scenes} scene plan{drafting.scenes === 1 ? '' : 's'}. This can take a minute or more. Finished batches are kept if you cancel.</span><Btn small kind="danger" onClick={async () => { await api.post(`/jobs/${drafting.id}/cancel`); }}>Cancel</Btn></div>}
      {prefilled > 0 && !drafting && <div className="notice" role="status">{prefilled} scene plan{prefilled === 1 ? ' is' : 's are'} filled in from the storyboard and not saved yet. Edit what you want, then choose Save direction.</div>}
      <Card title="Plan the motion">
        <p className="muted">This step only plans. Pictures, rigging and animation are made in Visuals &amp; Animation. Saving a change marks only the scenes it affects (and their renders) for revision; scenes you did not change keep their approvals.</p>
        <div className="row gap wrap" role="radiogroup" aria-label="Direction mode">
          <label><input type="radio" name="dir-mode" checked={d.mode === 'static'} onChange={() => edit({ ...d, mode: 'static' })} /> Static scenes (skip animation)</label>
          <label><input type="radio" name="dir-mode" checked={d.mode === 'animated'} onChange={() => edit({ ...d, mode: 'animated' })} /> Animated scenes</label>
          {d.mode === 'animated' && (
            <>
              <label>Profile <select value={d.profile.preset ?? 'natural'} onChange={(e) => edit({ ...d, profile: { ...d.profile, preset: e.target.value as Profile } })}>{(Object.keys(PROFILE_LABEL) as Profile[]).map((k) => <option key={k} value={k}>{PROFILE_LABEL[k]}</option>)}</select></label>
              <label>Motion intensity <select value={d.profile.intensity} onChange={(e) => edit({ ...d, profile: { intensity: e.target.value as Intensity } })}>{['subtle', 'medium', 'strong'].map((i) => <option key={i}>{i}</option>)}</select></label>
              <Btn small onClick={() => edit({ ...d, scenes: storyScenes.map(draftFor) })}>Draft from storyboard</Btn>
            </>
          )}
        </div>
      </Card>
      {d.mode === 'animated' && storyScenes.map((st, i) => {
        const s = sceneOf(st.scene_id);
        const isOpen = open === st.scene_id;
        const req = s.asset_requirements ?? [];
        return (
          <Card key={st.scene_id} title={<span>{i + 1}. {st.title} <Pill tone={s.mode === 'animated' ? 'info' : 'neutral'}>{s.mode === 'animated' ? 'Animated' : 'Still'}</Pill></span>}
            actions={<><select aria-label={`Scene ${i + 1} mode`} value={s.mode} onChange={(e) => setScene(st.scene_id, { mode: e.target.value as Mode })}><option value="animated">Animated</option><option value="static">Still</option></select>
              <Btn small kind="ghost" onClick={() => setOpen(isOpen ? null : st.scene_id)} aria-expanded={isOpen}>{isOpen ? 'Hide plan' : 'Edit plan'}</Btn></>}>
            {(() => {
              const saved = review.data?.scenes.find((x) => x.scene_id === st.scene_id);
              const filled = !!fromStoryboard(st.scene_id);
              const line = (!dirty && !filled && saved?.summary) || [s.characters?.length && `${s.characters.length} character(s)`, s.environment, s.beats?.length && `${s.beats.length} beat(s)`, req.length && `${req.length} asset(s) required`].filter(Boolean).join(' · ') || 'No plan yet.';
              const approvedAll = review.data?.artifact_state === 'approved';
              return (
                <div className="row gap wrap" style={{ alignItems: 'center' }}>
                  <p className="muted small grow" data-testid={`plan-summary-${st.scene_id}`}>{line}</p>
                  {saved && !dirty && !filled && <Pill tone={saved.reviewed ? 'good' : 'neutral'}>{saved.reviewed ? (approvedAll ? 'Approved with the direction' : 'Plan reviewed') : 'Not reviewed'}</Pill>}
                  {saved && !dirty && !filled && !approvedAll && (
                    <Btn small kind="ghost" onClick={async () => { try { await api.post(`/artifacts/${art.id}/direction/scenes/${st.scene_id}/review`, { approved: !saved.reviewed }); reload(); review.reload(); } catch (e) { fail(e); } }}>{saved.reviewed ? 'Withdraw review' : 'Mark plan reviewed'}</Btn>
                  )}
                </div>
              );
            })()}
            {isOpen && s.mode === 'static' && <p className="muted">A still scene has no motion plan. Its picture is made in Visuals &amp; Animation.</p>}
            {isOpen && s.mode === 'animated' && (
              <div className="stack">
                <label>Characters (one per line)<textarea rows={2} value={lines(s.characters)} onChange={(e) => setScene(st.scene_id, { characters: toList(e.target.value) })} /></label>
                <label>Environment<input value={s.environment ?? ''} onChange={(e) => setScene(st.scene_id, { environment: e.target.value })} /></label>
                <label>Objects (one per line)<textarea rows={2} value={lines(s.objects)} onChange={(e) => setScene(st.scene_id, { objects: toList(e.target.value) })} /></label>
                <Rows title="Interactions" rows={s.interactions ?? []} blank={{ actor: '', action: '', target: '' }} onChange={(r) => setScene(st.scene_id, { interactions: r })}
                  cols={[['actor', 'Actor'], ['action', 'Action'], ['target', 'Target']]} />
                <div className="row gap wrap">
                  <label>Camera <select value={s.camera?.movement ?? ''} onChange={(e) => setScene(st.scene_id, { camera: e.target.value ? { ...s.camera, movement: e.target.value } : undefined })}><option value="">Default</option>{movements.map((m) => <option key={m}>{m}</option>)}</select></label>
                  <label>Camera intensity <select value={s.camera?.intensity ?? ''} disabled={!s.camera} onChange={(e) => setScene(st.scene_id, { camera: { movement: s.camera!.movement, ...(e.target.value ? { intensity: e.target.value as Intensity } : {}) } })}><option value="">Default</option>{['subtle', 'medium', 'strong'].map((m) => <option key={m}>{m}</option>)}</select></label>
                </div>
                <Rows title="Choreography (seconds)" rows={s.beats ?? []} blank={{ start: 0, end: 1, actor: '', action: '' }} onChange={(r) => setScene(st.scene_id, { beats: r })}
                  cols={[['start', 'Start', 'number'], ['end', 'End', 'number'], ['actor', 'Actor'], ['action', 'Action']]} />
                <Rows title="Asset requirements" rows={req} blank={{ type: 'artwork', name: '' }} onChange={(r) => setScene(st.scene_id, { asset_requirements: r })}
                  cols={[['type', 'Type', 'select:artwork,rig,motion'], ['name', 'Name'], ['note', 'Note']]} />
                <label>Profile for this scene <select value={s.profile ?? ''} onChange={(e) => setScene(st.scene_id, { profile: (e.target.value || undefined) as Profile | undefined })}><option value="">Use the project profile</option>{(Object.keys(PROFILE_LABEL) as Profile[]).map((k) => <option key={k} value={k}>{PROFILE_LABEL[k]}</option>)}</select></label>
                <Rows title="Expressions (seconds)" rows={s.expressions ?? []} blank={{ at: 0, actor: '', expression: '' }} onChange={(r) => setScene(st.scene_id, { expressions: r })} cols={[['at', 'At', 'number'], ['actor', 'Actor'], ['expression', 'Expression']]} />
                <Rows title="Gestures (seconds)" rows={s.gestures ?? []} blank={{ start: 0, end: 1, actor: '', gesture: '' }} onChange={(r) => setScene(st.scene_id, { gestures: r })} cols={[['start', 'Start', 'number'], ['end', 'End', 'number'], ['actor', 'Actor'], ['gesture', 'Gesture']]} />
                <label>Body language<input value={s.body_language ?? ''} onChange={(e) => setScene(st.scene_id, { body_language: e.target.value })} /></label>
                <Rows title="Environment motion" rows={s.environment_motion ?? []} blank={{ element: '', motion: '' }} onChange={(r) => setScene(st.scene_id, { environment_motion: r })} cols={[['element', 'Element'], ['motion', 'Motion']]} />
                <Rows title="Prop motion" rows={s.prop_motion ?? []} blank={{ prop: '', motion: '' }} onChange={(r) => setScene(st.scene_id, { prop_motion: r })} cols={[['prop', 'Prop'], ['motion', 'Motion']]} />
                <div className="row gap wrap">
                  <label className="row gap"><input type="checkbox" checked={!!s.physics?.gravity} onChange={(e) => setScene(st.scene_id, { physics: { ...s.physics, gravity: e.target.checked } })} /> Gravity</label>
                  <label className="row gap"><input type="checkbox" checked={!!s.physics?.ground_contact} onChange={(e) => setScene(st.scene_id, { physics: { ...s.physics, ground_contact: e.target.checked } })} /> Ground contact</label>
                  <label>Wind (0–1) <input type="number" min={0} max={1} step={0.1} value={s.physics?.wind ?? 0} onChange={(e) => setScene(st.scene_id, { physics: { ...s.physics, wind: Number(e.target.value) } })} /></label>
                  <label>Easing <input value={s.timing?.easing ?? ''} onChange={(e) => setScene(st.scene_id, { timing: { easing: e.target.value || undefined } })} placeholder="ease_in_out" /></label>
                </div>
                <label>Continuity with other scenes<input value={s.continuity ?? ''} onChange={(e) => setScene(st.scene_id, { continuity: e.target.value })} /></label>
                <Rows title="Depth layers" rows={s.layers ?? []} blank={{ name: '', depth: 'middle' }} onChange={(r) => setScene(st.scene_id, { layers: r as NonNullable<SceneDir['layers']> })} cols={[['name', 'Layer'], ['depth', 'Depth', 'select:background,middle,foreground']]} />
                <Rows title="Joints and pivots (0–1 across the character)" rows={s.joints ?? []} blank={{ name: '', parent: '', pivot_x: 0.5, pivot_y: 0.5 }} onChange={(r) => setScene(st.scene_id, { joints: r })} cols={[['name', 'Joint'], ['parent', 'Parent'], ['pivot_x', 'Pivot x', 'number'], ['pivot_y', 'Pivot y', 'number'], ['min_deg', 'Min °', 'optnum'], ['max_deg', 'Max °', 'optnum']]} />
                <label>Masks (one per line)<textarea rows={2} value={lines(s.masks)} onChange={(e) => setScene(st.scene_id, { masks: toList(e.target.value) })} /></label>
                <label>Constraints (one per line)<textarea rows={2} value={lines(s.constraints)} onChange={(e) => setScene(st.scene_id, { constraints: toList(e.target.value) })} /></label>
                <div><Btn small onClick={() => derive(st.scene_id)}>Derive requirements from this plan</Btn> <span className="muted small">Adds the assets the plan needs; your own entries are kept.</span></div>
                <label>Notes<textarea rows={2} value={s.notes ?? ''} onChange={(e) => setScene(st.scene_id, { notes: e.target.value })} /></label>
              </div>
            )}
          </Card>
        );
      })}
      {impact && (
        <Modal title="Review the impact before saving" onClose={() => setImpact(null)}>
          <p>Saving this change marks the scenes below for revision. Scenes that are not listed keep their approvals, and approved versions stay in history.</p>
          <ul>
            {impact.map((m) => {
              const n = storyScenes.findIndex((s) => s.scene_id === m.scene_id) + 1;
              return <li key={m.scene_id}><strong>Scene {n || m.scene_id}</strong>: {m.changes.join(', ')} — {m.artwork ? 'artwork and motion need another pass' : m.motion ? 'motion only, artwork is kept' : 'no regeneration'}{m.approved_asset_affected ? ' (approved visual will need your re-approval)' : ''}</li>;
            })}
          </ul>
          <div className="row gap"><span className="grow" /><Btn onClick={() => setImpact(null)}>Cancel</Btn><Btn kind="primary" onClick={save}>Save and mark for revision</Btn></div>
        </Modal>
      )}
    </div>
  );
}

/** A small structured list editor: one row per entry, typed columns, add and remove. */
function Rows<T extends Record<string, any>>({ title, rows, blank, cols, onChange }: { title: string; rows: T[]; blank: T; cols: [string, string, string?][]; onChange: (r: T[]) => void }) {
  const set = (i: number, k: string, v: any) => onChange(rows.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  return (
    <fieldset className="stack">
      <legend>{title}</legend>
      {rows.map((r, i) => (
        <div key={i} className="row gap wrap dir-row">
          {cols.map(([k, label, kind]) => kind?.startsWith('select:')
            ? <select key={k} aria-label={label} value={r[k]} onChange={(e) => set(i, k, e.target.value)}>{kind.slice(7).split(',').map((o) => <option key={o}>{o}</option>)}</select>
            : <input key={k} aria-label={label} placeholder={label} type={kind === 'number' || kind === 'optnum' ? 'number' : 'text'} step={kind === 'number' || kind === 'optnum' ? 0.1 : undefined} value={r[k] ?? ''} onChange={(e) => set(i, k, kind === 'number' ? Number(e.target.value) : kind === 'optnum' ? (e.target.value === '' ? undefined : Number(e.target.value)) : e.target.value)} />)}
          <Btn small kind="ghost" onClick={() => onChange(rows.filter((_, j) => j !== i))} aria-label={`Remove ${title} ${i + 1}`}>Remove</Btn>
        </div>
      ))}
      <div><Btn small onClick={() => onChange([...rows, { ...blank }])}>Add</Btn></div>
    </fieldset>
  );
}
