import { useEffect, useState } from 'react';
import { api } from '../api';
import { Btn, Card, Field, Pill, useToast } from '../ui';
import { ask } from '../ask';

const TRAITS = ['face', 'hair', 'clothing', 'proportions', 'accessories'] as const;
interface Sheet { id: string; name: string; traits: Record<string, any>; locks: Record<string, boolean>; views: Record<string, string>; rig_ref: string | null }
const blank = { name: '', traits: {} as Record<string, any>, locks: {} as Record<string, boolean>, views: {} as Record<string, string>, rig_ref: '' };

/** Reusable character identity sheets: the traits that make a character recognisable, a lock per trait, and a palette checked against each scene that names them. */
export function CharacterSheetsCard({ projectId, storyboardId }: { projectId: string; storyboardId?: string }) {
  const { push, fail } = useToast();
  const [sheets, setSheets] = useState<Sheet[]>([]);
  const [edit, setEdit] = useState<{ id?: string; name: string; traits: Record<string, any>; locks: Record<string, boolean>; views: Record<string, string>; rig_ref: string | null } | null>(null);
  const [expr, setExpr] = useState('');
  const [pal, setPal] = useState('');
  const [check, setCheck] = useState<{ checks: { index: number; title?: string; character: string; has_picture: boolean; coverage: number | null; finding: string | null }[]; note: string } | null>(null);
  const load = () => api.get<Sheet[]>(`/projects/${projectId}/characters`).then(setSheets).catch(() => {});
  useEffect(() => { load(); }, [projectId]);
  const open = (s: Sheet | null) => { const v = s ?? { ...blank, rig_ref: '' }; setEdit({ ...v, id: s?.id }); setExpr((v.traits.expressions ?? []).join(', ')); setPal((v.traits.palette ?? []).join(' ')); };
  const save = async () => {
    if (!edit) return;
    try {
      const traits: Record<string, any> = { ...edit.traits };
      const ex = expr.split(',').map((x) => x.trim()).filter(Boolean), colours = pal.split(/[\s,]+/).filter(Boolean);
      if (ex.length) traits.expressions = ex; else delete traits.expressions;
      if (colours.length) traits.palette = colours; else delete traits.palette;
      const body = { name: edit.name, traits, locks: edit.locks, views: Object.fromEntries(Object.entries(edit.views).filter(([, v]) => v)), rig_ref: edit.rig_ref || null };
      if (edit.id) await api.put(`/characters/${edit.id}`, body); else await api.post(`/projects/${projectId}/characters`, body);
      push('ok', `Saved ${edit.name}. New drawing requests for scenes that name this character will include it.`);
      setEdit(null); load();
    } catch (e) { fail(e); }
  };
  return (
    <Card title="Characters" actions={<Btn small onClick={() => open(null)}>New character</Btn>}>
      <p className="muted small" style={{ marginTop: 0 }}>Describe each recurring character once. Their traits are added to the drawing request for every scene whose animation plan names them; locked traits are marked as not to change. Existing and approved scenes are not changed.</p>
      {sheets.length === 0 && !edit && <p className="muted small">No characters yet.</p>}
      <ul className="te-findings">
        {sheets.map((s) => <li key={s.id}><span className="grow"><b>{s.name}</b> <span className="muted small">{Object.keys(s.locks).length ? `${Object.keys(s.locks).length} locked` : 'nothing locked'}{s.traits.palette?.length ? ` · ${s.traits.palette.length} colours` : ''}</span></span><Btn small kind="ghost" onClick={() => open(s)}>Edit</Btn><Btn small kind="danger" onClick={async () => { if (!await ask({ title: 'Delete character sheet?', confirm: 'Delete', danger: true, message: `Delete the sheet for ${s.name}? Scenes already drawn are not changed.` })) return; try { await api.del(`/characters/${s.id}`); load(); } catch (e) { fail(e); } }}>Delete</Btn></li>)}
      </ul>
      {edit && (
        <div className="form" aria-label="Character sheet" style={{ marginTop: 8 }}>
          <Field label="Name (as written in the animation plan)"><input aria-label="Character name" maxLength={60} value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></Field>
          {TRAITS.map((t) => (
            <div key={t} className="row gap wrap" style={{ alignItems: 'flex-end' }}>
              <div className="grow"><Field label={t[0].toUpperCase() + t.slice(1)}><input aria-label={t} maxLength={200} value={edit.traits[t] ?? ''} onChange={(e) => setEdit({ ...edit, traits: { ...edit.traits, [t]: e.target.value } })} /></Field></div>
              <label className="small row gap"><input type="checkbox" checked={!!edit.locks[t]} onChange={(e) => setEdit({ ...edit, locks: { ...edit.locks, [t]: e.target.checked } })} /> Lock</label>
            </div>
          ))}
          <div className="row gap wrap" style={{ alignItems: 'flex-end' }}>
            <div className="grow"><Field label="Colours" hint="Up to 12 colours like #cc3333, separated by spaces."><input aria-label="Colours" value={pal} onChange={(e) => setPal(e.target.value)} /></Field></div>
            <label className="small row gap"><input type="checkbox" checked={!!edit.locks.palette} onChange={(e) => setEdit({ ...edit, locks: { ...edit.locks, palette: e.target.checked } })} /> Lock</label>
          </div>
          <Field label="Expressions" hint="Comma separated. Changing between these is a deliberate change, not a mistake."><input aria-label="Expressions" value={expr} onChange={(e) => setExpr(e.target.value)} /></Field>
          <div className="row gap wrap">
            {(['front', 'side', 'back'] as const).map((v) => <Field key={v} label={`${v[0].toUpperCase() + v.slice(1)} view (approved asset id)`}><input aria-label={`${v} view`} value={edit.views[v] ?? ''} onChange={(e) => setEdit({ ...edit, views: { ...edit.views, [v]: e.target.value } })} /></Field>)}
            <Field label="Rig (library item id)"><input aria-label="Rig reference" value={edit.rig_ref ?? ''} onChange={(e) => setEdit({ ...edit, rig_ref: e.target.value })} /></Field>
          </div>
          <div className="row gap"><Btn kind="primary" small onClick={save}>Save character</Btn><Btn small kind="ghost" onClick={() => setEdit(null)}>Cancel</Btn></div>
        </div>
      )}
      {storyboardId && sheets.length > 0 && <div className="row gap wrap" style={{ marginTop: 8 }}><Btn small onClick={async () => { try { setCheck(await api.get(`/artifacts/${storyboardId}/character-check`)); } catch (e) { fail(e); } }}>Check scenes for each character's colours</Btn></div>}
      {check && (
        <ul className="te-findings" aria-label="Character check">
          {check.checks.length === 0 && <li><span className="grow">No scene's plan names a character with a sheet yet.</span></li>}
          {check.checks.map((c, i) => <li key={i}><Pill tone={c.coverage === null ? 'neutral' : c.finding ? 'warn' : 'good'}>{!c.has_picture ? 'no picture yet' : c.coverage === null ? 'no colours set' : `${Math.round(c.coverage * 100)}% of colours`}</Pill><span className="grow">Scene {c.index + 1} · {c.character}{c.finding ? ` — ${c.finding}` : ''}</span></li>)}
          <li><span className="muted small grow">{check.note}</span></li>
        </ul>
      )}
    </Card>
  );
}
