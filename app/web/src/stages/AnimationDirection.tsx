import { useEffect, useState } from 'react';
import { api } from '../api';
import { saveArtifact, ArtifactBar } from '../actions';
import { useAsync } from '../hooks';
import { useProject } from '../pages/Project';
import { Btn, Card, Empty, Loading, Modal, Pill, useToast } from '../ui';
import { useCinematic } from './Direction';

type Mode = 'static' | 'animated';
type Intensity = 'subtle' | 'medium' | 'strong';
interface Beat { start: number; end: number; actor: string; action: string }
interface Interaction { actor: string; action: string; target?: string }
interface Requirement { type: 'artwork' | 'rig' | 'motion'; name: string; note?: string }
interface SceneDir {
  scene_id: string; mode: Mode; notes?: string; characters?: string[]; environment?: string; objects?: string[];
  interactions?: Interaction[]; camera?: { movement: string; intensity?: Intensity }; beats?: Beat[]; asset_requirements?: Requirement[];
}
interface Direction { schema: 2; mode: Mode; profile: { intensity: Intensity }; scenes: SceneDir[] }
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
    ...(sc.camera?.movement ? { camera: { movement: sc.camera.movement } } : {}),
  };
}

/**
 * Animation Direction Studio: planning only. Per scene the person plans characters, environment, objects,
 * interactions, camera, choreography and the assets Visuals & Animation must make. Nothing is drawn or animated here.
 */
export function AnimationDirectionStage() {
  const { find, reload } = useProject();
  const art = find('animation_direction');
  const sb = find('storyboard')!;
  const { push, fail } = useToast();
  const cinematic = useCinematic();
  const sbDoc = useAsync(() => api.get<any>(`/artifacts/${sb.id}`), [sb.id, sb.current_version_id]);
  const doc = useAsync(() => (art ? api.get<any>(`/artifacts/${art.id}`) : Promise.resolve(null)), [art?.id, art?.current_version_id]);
  const [d, setD] = useState<Direction>({ schema: 2, mode: 'static', profile: { intensity: 'medium' }, scenes: [] });
  const [dirty, setDirty] = useState(false);
  const [loadedVersion, setLoadedVersion] = useState<string>('');
  const [open, setOpen] = useState<string | null>(null);
  const [impact, setImpact] = useState<Impact[] | null>(null);
  const storyScenes: any[] = (sbDoc.data?.content?.scenes ?? []).filter((s: any) => s.scene_id);

  useEffect(() => {
    if (dirty || doc.loading) return;
    const c = doc.data?.content;
    setLoadedVersion(doc.data?.current_version_id ?? '');
    if (c) setD({ schema: 2, mode: c.mode, profile: c.profile ?? { intensity: 'medium' }, scenes: c.scenes });
  }, [doc.data, doc.loading, dirty]);

  if (!art) return <Empty>This video has no animation direction yet. Reload the page.</Empty>;
  if (sbDoc.loading || doc.loading) return <Loading what="Loading animation direction" />;
  if (!storyScenes.length) return <Empty>Save the storyboard first. Each scene is planned here as still or animated.</Empty>;

  const edit = (next: Direction) => { setD(next); setDirty(true); };
  const sceneOf = (id: string): SceneDir => d.scenes.find((s) => s.scene_id === id) ?? { scene_id: id, mode: d.mode === 'animated' ? 'animated' : 'static' };
  const setScene = (id: string, patch: Partial<SceneDir>) => edit({ ...d, scenes: [...d.scenes.filter((s) => s.scene_id !== id), { ...sceneOf(id), ...patch }] });
  const content = (): Direction => ({ ...d, schema: 2, scenes: d.mode === 'static' ? [] : storyScenes.map((s) => sceneOf(s.scene_id)) });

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
      <ArtifactBar artifact={art} onChanged={reload} actions={<Btn kind="primary" onClick={preview} disabled={!dirty && !!art.current_version_id}>Save direction</Btn>} />
      <Card title="Plan the motion">
        <p className="muted">This step only plans. Pictures, rigging and animation are made in Visuals &amp; Animation. Saving a change marks only the scenes it affects (and their renders) for revision; scenes you did not change keep their approvals.</p>
        <div className="row gap wrap" role="radiogroup" aria-label="Direction mode">
          <label><input type="radio" name="dir-mode" checked={d.mode === 'static'} onChange={() => edit({ ...d, mode: 'static' })} /> Static scenes (skip animation)</label>
          <label><input type="radio" name="dir-mode" checked={d.mode === 'animated'} onChange={() => edit({ ...d, mode: 'animated' })} /> Animated scenes</label>
          {d.mode === 'animated' && (
            <>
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
            {!isOpen && <p className="muted small">{[s.characters?.length && `${s.characters.length} character(s)`, s.environment, s.beats?.length && `${s.beats.length} beat(s)`, req.length && `${req.length} asset(s) required`].filter(Boolean).join(' · ') || 'No plan yet.'}</p>}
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
            : <input key={k} aria-label={label} placeholder={label} type={kind === 'number' ? 'number' : 'text'} step={kind === 'number' ? 0.1 : undefined} value={r[k] ?? ''} onChange={(e) => set(i, k, kind === 'number' ? Number(e.target.value) : e.target.value)} />)}
          <Btn small kind="ghost" onClick={() => onChange(rows.filter((_, j) => j !== i))} aria-label={`Remove ${title} ${i + 1}`}>Remove</Btn>
        </div>
      ))}
      <div><Btn small onClick={() => onChange([...rows, { ...blank }])}>Add</Btn></div>
    </fieldset>
  );
}
