import { useState } from 'react';
import { api } from '../../api';
import { ask, askText } from '../../ask';
import { useAsync } from '../../hooks';
import { Btn, useToast } from '../../ui';
import type { EditorOp, OpMotion } from '../../../../shared/src/motion-ops';
import type { Artwork } from './artwork';
import { applySubject, copySubject, isSubjectMotion, overwrites } from './subjectPresets';
import type { SubjectMotion } from './subjectPresets';
import { PRESET_DRAG } from './Stage';

interface Saved { id: string; name: string; kind: string; edit: unknown }

/** The saved subject presets and the on-screen copy, shared by the panel, the toolbar and drops on the preview. */
export function useSubjectPresets({ motion, artwork, centreFor, onCommit }: {
  motion: OpMotion; artwork: Artwork | null; centreFor: (id: string) => [number, number] | null; onCommit: (ops: EditorOp[]) => void;
}) {
  const { push, fail } = useToast();
  const list = useAsync(() => api.get<Saved[]>('/motion-presets'), []);
  const [copied, setCopied] = useState<SubjectMotion>();
  const saved = (list.data ?? []).filter((p) => isSubjectMotion(p.edit)) as (Saved & { edit: SubjectMotion })[];

  const apply = async (source: SubjectMotion, targets: string[]) => {
    if (!artwork || !targets.length) return;
    const replaced = targets.flatMap((t) => overwrites(motion, source, t).map((what) => `${artwork.nodes.get(t)?.name ?? t}: ${what}`));
    if (replaced.length && !await ask({ title: 'Replace existing motion?', confirm: 'Replace', message: `This replaces:\n\n${replaced.join('\n')}\n\nYou can undo it.` })) return;
    onCommit(targets.flatMap((t) => applySubject(motion, source, t, artwork.size, centreFor(t), artwork.nodes.get(t)?.joint?.pivot)));
  };
  const copy = (target: string) => {
    const found = artwork && copySubject(motion, target, artwork.size);
    if (found) { setCopied(found); push('ok', 'Motion copied. Select another layer and paste.'); }
    else push('warn', 'This layer has no keys or segments to copy.');
  };
  const save = async (target: string) => {
    const found = artwork && copySubject(motion, target, artwork.size);
    if (!found) { push('warn', 'This layer has no keys or segments to save.'); return; }
    const name = await askText({ title: 'Name this preset', message: 'Saves this layer’s Intro, Main Motion, Outro and keyframes on this computer, to apply to layers in any scene.', confirm: 'Save preset' });
    if (!name?.trim()) return;
    try { await api.post('/motion-presets', { name: name.trim(), edit: found }); list.reload(); push('ok', `Saved the preset “${name.trim()}”.`); } catch (e) { fail(e); }
  };
  const remove = async (id: string) => {
    if (!await ask({ title: 'Delete preset?', confirm: 'Delete', danger: true, message: 'Delete this preset from the library? Layers it was applied to keep their motion.' })) return;
    try { await api.del(`/motion-presets/${id}`); list.reload(); } catch (e) { fail(e); }
  };
  return { saved, copied, apply, copy, save, remove, error: list.error, reload: list.reload };
}

export function PresetsPanel({ presets, selection, disabled }: { presets: ReturnType<typeof useSubjectPresets>; selection: string[]; disabled: boolean }) {
  const one = selection.length === 1 ? selection[0] : null;
  return <fieldset className="me-set" disabled={disabled}>
    <legend>Copy and reuse subject motion</legend>
    <div className="me-chips">
      <Btn small disabled={!one} onClick={() => presets.copy(one!)}>Copy motion</Btn>
      <Btn small disabled={!presets.copied || !selection.length} onClick={() => presets.apply(presets.copied!, selection)}>Paste to selection</Btn>
      <Btn small disabled={!one} onClick={() => presets.save(one!)}>Save as preset…</Btn>
    </div>
    {presets.saved.map((p) => <div key={p.id} className="me-row">
      <button type="button" className="chip grow" draggable title="Press to apply to the selection, or drag onto a layer in the preview" disabled={!selection.length}
        onDragStart={(e) => e.dataTransfer.setData(PRESET_DRAG, `saved:${p.id}`)} onClick={() => presets.apply(p.edit, selection)}>{p.name}</button>
      <Btn small kind="ghost" onClick={() => presets.remove(p.id)}>Delete</Btn>
    </div>)}
    {!presets.saved.length && <p className="muted small">No saved subject presets yet.</p>}
    {presets.error && <p className="muted small">Saved presets could not be loaded. <Btn small onClick={presets.reload}>Retry</Btn></p>}
  </fieldset>;
}
