import { useState } from 'react';
import { api } from '../api';
import { Btn, Card, Field, useToast } from '../ui';
import { ask } from '../ask';

/** Keep the newest versions of every item and remove older ones that nothing depends on. Always previews first; asks before removing. */
export function VersionRetentionCard({ projectId }: { projectId: string }) {
  const { push, fail } = useToast();
  const [keep, setKeep] = useState('20');
  const [preview, setPreview] = useState<{ keep: number; artifacts: { artifact_id: string; label: string; removable: number; kept_protected: number }[]; protected: string } | null>(null);
  const total = preview?.artifacts.reduce((n, a) => n + a.removable, 0) ?? 0;
  return (
    <Card title="Saved versions">
      <div className="form">
        <p className="muted small" style={{ margin: 0 }}>Every edit is kept as a version so it can be compared and restored. To save space you can remove old ones.</p>
        <Field label="Keep the newest (per item)" hint="5 to 1000. The current version, approved versions, versions with a review event, labelled versions and versions a scene was approved against are never removed."><input aria-label="Versions to keep" inputMode="numeric" value={keep} onChange={(e) => setKeep(e.target.value)} /></Field>
        <div className="row gap wrap">
          <Btn small onClick={async () => { try { setPreview(await api.get(`/projects/${projectId}/versions/retention?keep=${encodeURIComponent(keep)}`)); } catch (e) { fail(e); } }}>Preview what would be removed</Btn>
          {preview && total > 0 && <Btn small kind="danger" onClick={async () => { if (!await ask({ title: 'Remove old versions?', confirm: 'Remove', danger: true, message: `Remove ${total} old version${total === 1 ? '' : 's'}? This cannot be undone.` })) return; try { await api.post(`/projects/${projectId}/versions/prune`, { keep: Number(keep), confirm: true }); push('ok', `Removed ${total} old version${total === 1 ? '' : 's'}.`); setPreview(null); } catch (e) { fail(e); } }}>Remove {total} old version{total === 1 ? '' : 's'}</Btn>}
        </div>
        {preview && (total === 0 ? <p className="muted small" role="status">Nothing to remove at this setting.</p> : (
          <ul className="te-findings" aria-label="Versions that would be removed">{preview.artifacts.filter((a) => a.removable > 0).map((a) => <li key={a.artifact_id}><span className="grow">{a.label}: {a.removable} would be removed{a.kept_protected ? `, ${a.kept_protected} older kept because something depends on them` : ''}</span></li>)}</ul>
        ))}
      </div>
    </Card>
  );
}
