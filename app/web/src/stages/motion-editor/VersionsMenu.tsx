import { useState } from 'react';
import { api } from '../../api';
import { Btn, useToast } from '../../ui';
import type { OpMotion } from '../../../../shared/src/motion-ops';

interface Entry { revision: string; saved_at: string; state: string; current: boolean; hasAnimation?: number }
/** A saved revision shown on the stage for comparison. Nothing about it is changed. */
export interface Viewing { revision: string; label: string; motion: OpMotion; sameArtwork: boolean }

/** A stored time (UTC) shown in this computer's own time. */
const when = (saved: string) => new Date(`${saved.replace(' ', 'T')}Z`).toLocaleString();

export async function viewRevision(path: string, revision: string, label: string): Promise<Viewing> {
  const found = await api.get<{ animation: OpMotion | null; sameArtwork: boolean }>(`${path}/revisions/${encodeURIComponent(revision)}`);
  if (!found.animation) throw new Error('That revision has no motion.');
  return { revision, label, motion: found.animation, sameArtwork: found.sameArtwork };
}

/** The saved revisions of this scene. Every save is kept; viewing and restoring never rewrite one. */
export function VersionsMenu({ path, revision, original, onView }: { path: string; revision: string; original?: string; onView: (viewing: Viewing) => void }) {
  const { fail } = useToast();
  const [entries, setEntries] = useState<Entry[]>();
  const load = () => void api.get<Entry[]>(`${path}/history`).then(setEntries).catch(fail);
  const open = (id: string, label: string) => viewRevision(path, id, label).then(onView).catch(fail);
  return <>
    {original && original !== revision && <Btn small kind="ghost" title="Show the motion as it was before your first edit, without changing anything" onClick={() => open(original, 'the original motion')}>Before / after</Btn>}
    <details className="me-menu" onToggle={(e) => { if (e.currentTarget.open) load(); }}>
      <summary className="me-tool">Versions</summary>
      <div className="me-versions">
        {!entries && <span className="muted small">Loading…</span>}
        {entries?.map((v) => <div key={v.revision} className="me-row">
          <span className="grow">{when(v.saved_at)} · {v.state}{v.revision === revision ? ' · current' : ''}{v.revision === original ? ' · original' : ''}</span>
          <Btn small disabled={!v.hasAnimation || v.revision === revision} onClick={() => open(v.revision, `the version saved ${when(v.saved_at)}`)}>View</Btn>
        </div>)}
        <span className="muted small">The latest 50 saves.</span>
      </div>
    </details>
  </>;
}
