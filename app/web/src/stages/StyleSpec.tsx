import { useEffect, useState } from 'react';
import { api } from '../api';
import { Btn, Card, Field, Pill, useToast } from '../ui';

interface Spec { art_style?: string; palette?: string[]; shading?: string; outlines?: string; lighting?: string; detail?: string; perspective?: string; depth?: string; gradients?: string; shadows?: string; texture?: string; locked?: boolean }
const FIELDS: [keyof Spec, string][] = [['art_style', 'Art style'], ['shading', 'Shading'], ['outlines', 'Outlines'], ['lighting', 'Lighting'], ['detail', 'Detail'], ['perspective', 'Perspective'], ['depth', 'Depth'], ['gradients', 'Gradients'], ['shadows', 'Shadows'], ['texture', 'Texture']];

/**
 * One description of the look of the whole video, added in words to every drawing request, with an optional palette that each scene's
 * real colours are compared with before you approve it. Saving never changes existing or approved scenes.
 */
export function StyleSpecCard({ projectId, storyboardId }: { projectId: string; storyboardId?: string }) {
  const { push, fail } = useToast();
  const [spec, setSpec] = useState<Spec>({});
  const [palette, setPalette] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [check, setCheck] = useState<{ scenes: { index: number; title?: string; has_picture: boolean; checked: boolean; palette_match: number | null; findings: { id: string; severity: string; message: string }[] }[] } | null>(null);
  useEffect(() => {
    api.get<{ style: Spec | null }>(`/projects/${projectId}/style-spec`).then((r) => { setSpec(r.style ?? {}); setPalette((r.style?.palette ?? []).join(' ')); setLoaded(true); }).catch(() => setLoaded(true));
  }, [projectId]);
  const save = async (next: Spec | null) => {
    try {
      const colours = palette.split(/[\s,]+/).filter(Boolean);
      const body = next === null ? null : { ...Object.fromEntries(Object.entries(next).filter(([k, v]) => k !== 'palette' && v !== '' && v !== undefined)), ...(colours.length ? { palette: colours } : {}) };
      const r = await api.put<{ style: Spec | null; note: string }>(`/projects/${projectId}/style-spec`, { style: body });
      setSpec(r.style ?? {}); if (r.style === null) setPalette('');
      push('ok', r.style ? `Saved the project style. ${r.note}` : 'Removed the project style.');
    } catch (e) { fail(e); }
  };
  const runCheck = async () => { try { setCheck(await api.get(`/artifacts/${storyboardId}/style-check`)); } catch (e) { fail(e); } };
  if (!loaded) return null;
  return (
    <Card title="Visual style" actions={spec.locked ? <Pill tone="info">Locked</Pill> : undefined}>
      <div className="form">
        <p className="muted small" style={{ margin: 0 }}>Describe the look of the whole video once. It is added to every drawing request, so scenes start from the same look. Saving does not change scenes you already have.</p>
        {FIELDS.map(([key, label]) => (
          <Field key={key} label={label}><input aria-label={label} maxLength={160} value={(spec[key] as string | undefined) ?? ''} onChange={(e) => setSpec({ ...spec, [key]: e.target.value })} /></Field>
        ))}
        <Field label="Palette" hint="Up to 12 colours like #335577, separated by spaces. Scenes are compared with it before you approve them; black, white and greys are always allowed."><input aria-label="Palette" value={palette} onChange={(e) => setPalette(e.target.value)} /></Field>
        <label className="row gap small"><input type="checkbox" checked={!!spec.locked} onChange={(e) => setSpec({ ...spec, locked: e.target.checked })} /> Lock: keep every scene consistent with this style, and warn when a scene asks for a different look</label>
        <div className="row gap wrap">
          <Btn kind="primary" small onClick={() => save(spec)}>Save style</Btn>
          <Btn small kind="ghost" onClick={() => save(null)}>Remove style</Btn>
          {storyboardId && <Btn small onClick={runCheck}>Check scenes against the palette</Btn>}
        </div>
        {check && (
          <ul className="te-findings" aria-label="Style check">
            {check.scenes.map((s) => (
              <li key={s.index}>
                <Pill tone={!s.checked ? 'neutral' : s.findings.some((f) => f.severity === 'warn') ? 'warn' : 'good'}>{!s.has_picture ? 'no picture yet' : s.palette_match === null ? 'not scored' : `${Math.round(s.palette_match * 100)}% in palette`}</Pill>
                <span className="grow">Scene {s.index + 1}{s.title ? ` · ${s.title}` : ''}{s.findings.map((f) => ` — ${f.message}`).join('')}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}
