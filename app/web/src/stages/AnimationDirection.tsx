import { useEffect, useState } from 'react';
import { api } from '../api';
import { saveArtifact, ArtifactBar } from '../actions';
import { useAsync } from '../hooks';
import { useProject } from '../pages/Project';
import { Btn, Card, Empty, Loading, useToast } from '../ui';

type Mode = 'static' | 'animated';
interface SceneDir { scene_id: string; mode: Mode; notes?: string }

/**
 * Animation Direction: planning only. The person chooses which scenes stay still and which are animated; artwork,
 * rigging and motion are made later in Visuals & Animation. Static scenes are an explicit choice that skips animation.
 */
export function AnimationDirectionStage() {
  const { find, reload } = useProject();
  const art = find('animation_direction');
  const sb = find('storyboard')!;
  const { push, fail } = useToast();
  const sbDoc = useAsync(() => api.get<any>(`/artifacts/${sb.id}`), [sb.id, sb.current_version_id]);
  const doc = useAsync(() => (art ? api.get<any>(`/artifacts/${art.id}`) : Promise.resolve(null)), [art?.id, art?.current_version_id]);
  const [mode, setMode] = useState<Mode>('static');
  const [scenes, setScenes] = useState<SceneDir[]>([]);
  const [dirty, setDirty] = useState(false);
  const storyScenes: { scene_id: string; title: string }[] = (sbDoc.data?.content?.scenes ?? []).filter((s: any) => s.scene_id);

  useEffect(() => {
    if (dirty || doc.loading) return;
    const c = doc.data?.content;
    if (c) { setMode(c.mode); setScenes(c.scenes); }
  }, [doc.data, doc.loading, dirty]);

  if (!art) return <Empty>This video has no animation direction yet. Reload the page.</Empty>;
  if (sbDoc.loading || doc.loading) return <Loading what="Loading animation direction" />;
  if (!storyScenes.length) return <Empty>Save the storyboard first. Each scene is planned here as still or animated.</Empty>;

  const modeOf = (id: string): Mode => scenes.find((s) => s.scene_id === id)?.mode ?? (mode === 'animated' ? 'animated' : 'static');
  const setScene = (id: string, m: Mode) => { setScenes((cur) => [...cur.filter((s) => s.scene_id !== id), { ...(cur.find((s) => s.scene_id === id) ?? { scene_id: id }), mode: m }]); setDirty(true); };
  const content = () => ({ schema: 1, mode, scenes: mode === 'static' ? [] : storyScenes.map((s) => ({ ...(scenes.find((x) => x.scene_id === s.scene_id) ?? {}), scene_id: s.scene_id, mode: modeOf(s.scene_id) })) });
  const save = async () => {
    try {
      const r = await saveArtifact(art.id, content());
      setDirty(false);
      push('ok', r.changed ? 'Animation direction saved' : 'No changes to save');
      reload();
    } catch (e) { fail(e); }
  };

  return (
    <div className="stack">
      <ArtifactBar artifact={art} onChanged={reload} actions={<Btn kind="primary" onClick={save} disabled={!dirty && !!art.current_version_id}>Save direction</Btn>} />
      <Card title="Plan the motion">
        <p className="muted">This step only plans. Pictures, rigging and animation are made in Visuals &amp; Animation. Changing an approved direction asks first and marks only the scene work that depends on it for revision.</p>
        <div className="row gap wrap" role="radiogroup" aria-label="Direction mode">
          <label><input type="radio" name="dir-mode" checked={mode === 'static'} onChange={() => { setMode('static'); setDirty(true); }} /> Static scenes (skip animation)</label>
          <label><input type="radio" name="dir-mode" checked={mode === 'animated'} onChange={() => { setMode('animated'); setDirty(true); }} /> Animated scenes</label>
        </div>
        {mode === 'animated' && (
          <ul className="stack" style={{ listStyle: 'none', padding: 0 }}>
            {storyScenes.map((s, i) => (
              <li key={s.scene_id} className="row gap wrap">
                <strong>{i + 1}. {s.title}</strong>
                <span className="grow" />
                <select aria-label={`Scene ${i + 1} mode`} value={modeOf(s.scene_id)} onChange={(e) => setScene(s.scene_id, e.target.value as Mode)}>
                  <option value="animated">Animated</option>
                  <option value="static">Still</option>
                </select>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
