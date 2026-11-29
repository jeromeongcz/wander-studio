import { useRef, useState } from 'react';
import { api } from '../api';
import { withReopen } from '../actions';
import { useAsync } from '../hooks';
import { useProject } from '../pages/Project';
import { Btn, Card, Pill, fmtSec, useToast } from '../ui';

interface Mix {
  narration_gain_db?: number;
  music?: { clip_id: string; start?: number; gain_db?: number; fade_in?: number; fade_out?: number; loop?: boolean }[];
  sfx?: { clip_id: string; at: number; gain_db?: number }[];
  ducking?: { enabled: boolean; amount?: number; release_ms?: number };
  music_scenes?: { start: number; end: number; gain_db: number }[];
  ambience?: { clip_id: string; gain_db?: number; fade_in?: number; fade_out?: number }[];
  loudness?: { enabled: boolean; target_lufs?: number; two_pass?: boolean };
}
type Fix = { kind: 'stage'; stage: string; label: string } | { kind: 'mix'; label: string; mix: Mix };
interface Finding { id: string; severity: 'error' | 'warn' | 'info'; track: string; scene_id?: string; at: number; message: string; fix?: Fix }
interface Edit { artifactId: string; versionId: string | null; label: string }

// The undo list survives leaving the page: editing approved narration reopens the Voice step, which locks Compose until it is approved again.
const KEY = (id: string) => `wander-editor-undo:${id}`;
const loadUndo = (id: string): Edit[] => { try { const v = JSON.parse(sessionStorage.getItem(KEY(id)) ?? '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };
const saveUndo = (id: string, v: Edit[]) => { try { sessionStorage.setItem(KEY(id), JSON.stringify(v.slice(-20))); } catch { /* private mode: undo just lasts this visit */ } };

const TONE = { error: 'bad', warn: 'warn', info: 'info' } as const;
const pct = (s: number, total: number) => `${Math.max(0, Math.min(100, (s / (total || 1)) * 100))}%`;

/**
 * One timeline for everything in the video: scenes, narration, captions, music and sound effects on a shared time axis
 * with the preview's playhead, per-track controls, undo for the edits made here, and the deterministic inspection
 * findings with a targeted correction for each. Edits go through the same endpoints as the steps that own them.
 */
export function TrackEditor({ comp, lang, timeline, time, onTime, captions, onCaptions, onChanged }: { comp: { id: string; current_version_id: string | null }; lang: string; timeline: any; time: number; onTime: (t: number) => void; captions: boolean; onCaptions: (on: boolean) => void; onChanged: () => void }) {
  const { project, find } = useProject();
  const { push, fail } = useToast();
  const audio = find('audio', lang);
  const found = useAsync(() => api.get<{ findings: Finding[] }>(`/artifacts/${comp.id}/timeline-findings`), [comp.id, comp.current_version_id]);
  const [undo, setUndoState] = useState<Edit[]>(() => loadUndo(comp.id));
  const [selSfx, setSelSfx] = useState<number | null>(null);
  const setUndo = (f: (u: Edit[]) => Edit[]) => setUndoState((u) => { const n = f(u); saveUndo(comp.id, n); return n; });
  const mix: Mix = timeline.audio?.mix ?? {};
  const total: number = timeline.duration;
  const words: { start: number; end: number }[] = timeline.captions?.words ?? [];
  const chunks: { start: number; duration: number }[] = timeline.audio?.chunks ?? [];
  const findings = found.data?.findings ?? [];

  /** Change the mix (owned by the narration step). Approved narration asks first; the previous version stays for Undo. */
  const applyMix = async (next: Mix, label: string) => {
    if (!audio) return;
    try {
      const before = audio.current_version_id;
      await withReopen((reopen) => api.put(`/artifacts/${audio.id}/mix`, { mix: next, reopen, base_version_id: audio.current_version_id ?? '' }));
      setUndo((u) => [...u, { artifactId: audio.id, versionId: before, label }]);
      push('ok', `${label}. Narration changed, so it needs your approval again in Voice & captions; then rebuild the timeline.`);
      onChanged();
    } catch (e) { fail(e); }
  };
  const undoLast = async () => {
    const last = undo[undo.length - 1];
    if (!last?.versionId) return;
    try {
      await api.post(`/artifacts/${last.artifactId}/restore`, { versionId: last.versionId });
      setUndo((u) => u.slice(0, -1));
      push('ok', `Undid: ${last.label}`);
      onChanged();
    } catch (e) { fail(e); }
  };
  const [drag, setDrag] = useState<{ i: number; at: number } | null>(null);
  const moved = useRef(false);
  const gain = mix.narration_gain_db ?? 0;
  const muted = gain <= -40;
  const step = (db: number) => Math.max(-40, Math.min(12, (muted ? 0 : gain) + db));

  const row = (label: string, controls: React.ReactNode, lane: React.ReactNode) => (
    <div className="te-row" role="group" aria-label={`${label} track`}>
      <div className="te-head"><b>{label}</b><div className="row gap wrap">{controls}</div></div>
      <div className="te-lane" onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); onTime(Math.max(0, Math.min(total, ((e.clientX - r.left) / r.width) * total))); }}>
        {lane}
        <i className="te-playhead" style={{ left: pct(time, total) }} />
      </div>
    </div>
  );
  const block = (start: number, dur: number, text: string, key: string | number, on = false) => (
    <span key={key} className={`te-block${on ? ' on' : ''}`} style={{ left: pct(start, total), width: pct(dur, total) }} title={`${text} · ${fmtSec(start)}`}>{text}</span>
  );

  return (
    <Card title="Timeline editor" actions={<><Pill tone={findings.some((f) => f.severity === 'error') ? 'bad' : findings.length ? 'warn' : 'good'}>{findings.length ? `${findings.length} finding${findings.length === 1 ? '' : 's'}` : 'No findings'}</Pill>
      <Btn small disabled={!undo.length || !undo[undo.length - 1].versionId} onClick={undoLast} title={undo.length ? `Undo: ${undo[undo.length - 1].label}` : 'Nothing to undo'}>Undo</Btn></>}>
      <div className="stack">
        <p className="muted small" style={{ margin: 0 }}>Click a track to move the preview. Audio changes belong to the narration step: approved narration asks first, and Undo restores the previous version (which stays in history).</p>
        {row('Scenes', <span className="muted small">{timeline.scenes.length} scenes</span>, timeline.scenes.map((s: any) => block(s.start, s.duration, `${s.index + 1}`, s.scene_id, time >= s.start && time < s.start + s.duration)))}
        {row('Narration',
          <>
            <Btn small onClick={() => applyMix({ ...mix, narration_gain_db: step(-1) }, 'Lowered narration')} aria-label="Lower narration gain">−</Btn>
            <span className="small" aria-live="polite">{muted ? 'Muted' : `${gain} dB`}</span>
            <Btn small onClick={() => applyMix({ ...mix, narration_gain_db: step(1) }, 'Raised narration')} aria-label="Raise narration gain">+</Btn>
            <label className="small"><input type="checkbox" checked={muted} onChange={(e) => applyMix({ ...mix, narration_gain_db: e.target.checked ? -40 : 0 }, e.target.checked ? 'Muted narration' : 'Unmuted narration')} /> Mute</label>
          </>,
          chunks.map((c, i) => block(c.start, c.duration, `Part ${i + 1}`, i)))}
        {row('Captions', <label className="small"><input type="checkbox" checked={captions} onChange={(e) => onCaptions(e.target.checked)} /> Show in preview</label>,
          words.length ? block(words[0].start, words[words.length - 1].end - words[0].start, `${words.length} words`, 'c') : null)}
        {row('Music',
          <label className="small"><input type="checkbox" checked={!!mix.ducking?.enabled} onChange={(e) => applyMix({ ...mix, ducking: { ...mix.ducking, enabled: e.target.checked } }, e.target.checked ? 'Turned on ducking' : 'Turned off ducking')} /> Duck under narration</label>,
          (mix.music ?? []).map((m, i) => block(m.start ?? 0, total - (m.start ?? 0), `Music ${i + 1} · ${m.gain_db ?? 0} dB`, i)))}
        {(mix.music ?? []).length > 0 && (
          <details className="te-scene-music">
            <summary>Music level per scene{(mix.music_scenes ?? []).some((r) => r.gain_db !== 0) ? ' (adjusted)' : ''}</summary>
            <div className="row gap wrap" style={{ marginTop: 6 }}>
              {timeline.scenes.map((sc: any) => {
                const cur = (mix.music_scenes ?? []).find((r) => Math.abs(r.start - sc.start) < 0.01 && Math.abs(r.end - (sc.start + sc.duration)) < 0.01)?.gain_db ?? 0;
                return (
                  <label key={sc.scene_id} className="small">Scene {sc.index + 1} (dB)
                    <input type="number" min={-40} max={12} step={1} defaultValue={cur} key={`${sc.scene_id}:${cur}`} aria-label={`Music level for scene ${sc.index + 1}`} style={{ width: 70 }}
                      onBlur={(e) => {
                        const v = Math.max(-40, Math.min(12, Number(e.target.value)));
                        if (!Number.isFinite(v) || v === cur) return;
                        const others = (mix.music_scenes ?? []).filter((r) => !(Math.abs(r.start - sc.start) < 0.01 && Math.abs(r.end - (sc.start + sc.duration)) < 0.01));
                        const next = v === 0 ? others : [...others, { start: sc.start, end: sc.start + sc.duration, gain_db: v }];
                        applyMix({ ...mix, music_scenes: next }, `Changed the music level for scene ${sc.index + 1}`);
                      }} />
                  </label>
                );
              })}
            </div>
            <p className="muted small" style={{ marginBottom: 0 }}>Added to the music's own level, before ducking. 0 leaves a scene as it is.</p>
          </details>
        )}
        {row('Ambience', <span className="muted small">{(mix.ambience ?? []).length} loop{(mix.ambience ?? []).length === 1 ? '' : 's'}</span>,
          (mix.ambience ?? []).map((a, i) => block(0, total, `Ambience ${i + 1} · ${a.gain_db ?? -24} dB`, i)))}
        {row('Master loudness', <label className="small"><input type="checkbox" checked={!!mix.loudness?.enabled} onChange={(e) => applyMix({ ...mix, loudness: { enabled: e.target.checked, target_lufs: mix.loudness?.target_lufs ?? -16 } }, e.target.checked ? 'Turned on loudness normalization' : 'Turned off loudness normalization')} /> Normalize{mix.loudness?.enabled ? ` to ${mix.loudness.target_lufs ?? -16} LUFS` : ''}</label>, null)}
        {row('Sound effects', <span className="muted small">{(mix.sfx ?? []).length} placed{selSfx !== null && mix.sfx?.[selSfx] ? ' · editing one' : ''}</span>,
          (mix.sfx ?? []).map((x, i) => <button key={i} type="button" className={`te-marker${selSfx === i ? ' on' : ''}`} style={{ left: pct(drag?.i === i ? drag.at : x.at, total), touchAction: 'none', cursor: 'grab' }} title={`Sound effect at ${fmtSec(x.at)}. Click to edit, drag to move.`} aria-label={`Edit sound effect ${i + 1} at ${fmtSec(x.at)}`} aria-pressed={selSfx === i}
            onPointerDown={(e) => { e.stopPropagation(); (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); moved.current = false; setDrag({ i, at: x.at }); }}
            onPointerMove={(e) => { if (drag?.i !== i) return; const r = (e.currentTarget.parentElement as HTMLElement).getBoundingClientRect(); const at = Math.round(Math.max(0, Math.min(total, ((e.clientX - r.left) / r.width) * total)) * 20) / 20; if (Math.abs(at - x.at) > 0.04) moved.current = true; setDrag({ i, at }); }}
            onPointerUp={(e) => { e.stopPropagation(); if (drag?.i === i && moved.current && Math.abs(drag.at - x.at) > 0.04) applyMix({ ...mix, sfx: mix.sfx!.map((y, k) => (k === i ? { ...y, at: drag.at } : y)) }, 'Moved a sound effect'); setDrag(null); }}
            onPointerCancel={() => setDrag(null)}
            onKeyDown={(e) => { if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return; e.preventDefault(); const at = Math.max(0, Math.min(total, Math.round((x.at + (e.key === 'ArrowRight' ? 0.1 : -0.1)) * 10) / 10)); applyMix({ ...mix, sfx: mix.sfx!.map((y, k) => (k === i ? { ...y, at } : y)) }, 'Moved a sound effect'); }}
            onClick={(e) => { e.stopPropagation(); if (moved.current) { moved.current = false; return; } setSelSfx(selSfx === i ? null : i); }} />))}
        {selSfx !== null && mix.sfx?.[selSfx] && (() => {
          const x = mix.sfx![selSfx];
          const change = (patch: Partial<NonNullable<Mix['sfx']>[number]>, label: string) => applyMix({ ...mix, sfx: mix.sfx!.map((y, k) => (k === selSfx ? { ...y, ...patch } : y)) }, label);
          return (
            <div className="row gap wrap te-sfx" role="group" aria-label={`Sound effect ${selSfx + 1}`}>
              <label className="small">At (s) <input type="number" min={0} max={total} step={0.1} defaultValue={x.at} key={`${selSfx}:${x.at}`} onBlur={(e) => { const v = Math.max(0, Math.min(total, Number(e.target.value))); if (Number.isFinite(v) && v !== x.at) change({ at: v }, 'Moved a sound effect'); }} /></label>
              <label className="small">Volume (dB) <input type="number" min={-60} max={12} step={1} defaultValue={x.gain_db ?? -6} key={`${selSfx}:g:${x.gain_db}`} onBlur={(e) => { const v = Number(e.target.value); if (Number.isFinite(v) && v !== (x.gain_db ?? -6)) change({ gain_db: v }, 'Changed a sound effect volume'); }} /></label>
              <Btn small kind="danger" onClick={() => { applyMix({ ...mix, sfx: mix.sfx!.filter((_, k) => k !== selSfx) }, 'Removed a sound effect'); setSelSfx(null); }}>Remove</Btn>
              <Btn small kind="ghost" onClick={() => setSelSfx(null)}>Done</Btn>
            </div>
          );
        })()}
      </div>
      <h4 style={{ marginBottom: 4 }}>Inspection findings</h4>
      {found.loading ? <p className="muted small">Checking the timeline…</p> : !findings.length ? <p className="muted small">The timeline passed every check: visuals, timing, captions and audio.</p> : (
        <ul className="te-findings">
          {findings.map((f) => (
            <li key={f.id}>
              <Pill tone={TONE[f.severity]}>{f.severity}</Pill>
              <span className="grow">{f.message} <span className="muted small">({f.track} · {fmtSec(f.at)})</span></span>
              <Btn small kind="ghost" onClick={() => onTime(f.at)}>Show</Btn>
              {f.fix?.kind === 'stage' && <a className="btn btn-sm" href={`#/p/${project.id}/${f.fix.stage}`}>{f.fix.label}</a>}
              {f.fix?.kind === 'mix' && <Btn small kind="primary" onClick={() => applyMix(f.fix!.kind === 'mix' ? (f.fix as { mix: Mix }).mix : mix, f.fix!.label)}>{f.fix.label}</Btn>}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
