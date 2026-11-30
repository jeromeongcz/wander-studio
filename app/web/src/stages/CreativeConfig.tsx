import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from '../api';
import { useAsync } from '../hooks';
import { useProject } from '../pages/Project';
import { Btn, Field, Icon, Loading, Pill, useToast } from '../ui';
import { FORMAT_LABEL, langName } from '../types';
import { CinematicDirectionFields, NO_CHOICE, useCinematic } from './Direction';
import type { CinematicChoice } from './Direction';
import { AnimatedSvgSettingsFields, DEFAULT_ANIMATED_SVG } from './AnimatedSvg';
import type { AnimatedSvgSettings } from './AnimatedSvg';
import { PROFILE_LABEL } from './AnimationDirection';

/**
 * The one project configuration for Creative Studio, shared by the Plan tab and the Script tab (and anything else that mounts inside the
 * provider). Everything is read from, and saved to, the server's `/creative/config`, which stores each value in exactly one place. Nothing
 * here regenerates content; settings only take effect when a generation starts.
 */
const LENGTHS = [15, 30, 45, 60, 90, 180];
const SHAPES: Record<string, { w: number; h: number; use: string }> = {
  vertical_9x16: { w: 18, h: 32, use: 'Shorts, Reels, TikTok' },
  horizontal_16x9: { w: 36, h: 20, use: 'YouTube, TV' },
  square_1x1: { w: 28, h: 28, use: 'Feed posts' },
};
const lengthLabel = (s: number) => (s < 60 ? `${s} sec` : s % 60 === 0 ? `${s / 60} min` : `${Math.floor(s / 60)} min ${s % 60} sec`);
export const recommendedScenes = (seconds: number) => Math.max(4, Math.round(seconds / 4));
export const mostScenes = (seconds: number) => Math.min(150, Math.floor(seconds / 2.5));

export interface ServerConfig {
  saved: boolean; seconds: number; scenes: number; picked: number | null; per_scene_seconds: number; max_scenes: number | null; notes: string; formats: string[];
  cinematic: CinematicChoice; animatedSvg: AnimatedSvgSettings; direction: { preset: string; intensity: string; source: 'direction' | 'settings' | 'default' };
  languages: { code: string; base: boolean; required: boolean }[]; optionalLanguages: string[];
  ending: string; ending_styles: { id: string; label: string; description: string }[];
  issues: string[]; provider_notes: string[]; applies_now: string[]; applies_later: string[];
  stale: { script: boolean; storyboard: boolean; direction: boolean };
}
export interface Draft { ending: string; seconds: number; picked: number | null; notes: string; optionalLanguages: string[]; direction: { preset: string; intensity: string }; cinematic: CinematicChoice; animatedSvg: AnimatedSvgSettings }

interface Ctx {
  server: ServerConfig | null;
  draft: Draft | null;
  set: (patch: Partial<Draft>) => void;
  dirty: boolean;
  /** problems with the draft right now (client checks mirror the server's rules; the server re-checks on save) */
  errors: string[];
  save: () => Promise<boolean>;
  discard: () => void;
  saving: boolean;
  scenes: number;
  reload: () => void;
  toggleFormat: (f: string) => Promise<void>;
}
const ConfigCtx = createContext<Ctx>(null as never);
export const useCreativeConfig = () => useContext(ConfigCtx);

const fromServer = (c: ServerConfig): Draft => ({ ending: c.ending ?? 'automatic', seconds: c.seconds, picked: c.picked, notes: c.notes, optionalLanguages: c.optionalLanguages, direction: { preset: c.direction.preset, intensity: c.direction.intensity }, cinematic: { ...NO_CHOICE, ...c.cinematic }, animatedSvg: { ...DEFAULT_ANIMATED_SVG, ...c.animatedSvg } });

export function CreativeConfigProvider({ children }: { children: ReactNode }) {
  const { project, reload: reloadProject } = useProject();
  const { push, fail } = useToast();
  const loaded = useAsync(() => api.get<ServerConfig>(`/projects/${project.id}/creative/config`), [project.id]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  // settings arrive asynchronously: initialise the draft once they do, and again after every save or reload (never while the person is editing)
  const [dirty, setDirty] = useState(false);
  useEffect(() => { if (loaded.data && !dirty) setDraft(fromServer(loaded.data)); }, [loaded.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const server = loaded.data ?? null;
  const scenes = draft ? draft.picked ?? recommendedScenes(draft.seconds) : 0;
  const errors = useMemo(() => {
    if (!draft) return [];
    const out: string[] = [];
    if (!Number.isInteger(draft.seconds) || draft.seconds < 15 || draft.seconds > 600) out.push('Choose a length between 15 and 600 seconds.');
    else if (!Number.isInteger(scenes) || scenes < 3 || scenes > mostScenes(draft.seconds)) out.push(`For ${lengthLabel(draft.seconds)} choose between 3 and ${mostScenes(draft.seconds)} scenes.`);
    if (draft.notes.length > 600) out.push('Writer instructions are limited to 600 characters.');
    if (!(project.settings.formats ?? ['vertical_9x16']).length) out.push('Choose at least one video dimension.');
    return out;
  }, [draft, scenes, project.settings.formats]);
  const set = (patch: Partial<Draft>) => { setDraft((d) => (d ? { ...d, ...patch } : d)); setDirty(true); };
  const save = async () => {
    if (!draft || errors.length) return false;
    setSaving(true);
    try {
      await api.put(`/projects/${project.id}/creative/config`, { ending: draft.ending, seconds: draft.seconds, scenes: draft.picked, notes: draft.notes, optionalLanguages: draft.optionalLanguages, direction: draft.direction, cinematic: draft.cinematic, animatedSvg: draft.animatedSvg });
      setDirty(false);
      const fresh = await api.get<ServerConfig>(`/projects/${project.id}/creative/config`);
      setDraft(fromServer(fresh));
      loaded.reload(); reloadProject();
      return true;
    } catch (e) { fail(e); return false; } finally { setSaving(false); }
  };
  const discard = () => { if (loaded.data) setDraft(fromServer(loaded.data)); setDirty(false); };
  const toggleFormat = async (f: string) => {
    const formats = project.settings.formats ?? ['vertical_9x16'];
    try {
      if (formats.includes(f)) await api.del(`/projects/${project.id}/formats/${f}`); else await api.post(`/projects/${project.id}/formats`, { format: f });
      reloadProject(); loaded.reload();
    } catch (e) { fail(e); }
  };
  void push;
  return <ConfigCtx.Provider value={{ server, draft, set, dirty, errors, save, discard, saving, scenes, reload: loaded.reload, toggleFormat }}>{children}</ConfigCtx.Provider>;
}

/** A collapsible section with a one-line summary of what is chosen, so the whole configuration can be scanned without opening anything. */
function Section({ title, summary, open, children }: { title: string; summary?: string; open?: boolean; children: ReactNode }) {
  return (
    <details className="cfg-section" open={open}>
      <summary><strong>{title}</strong>{summary && <span className="muted small"> · {summary}</span>}</summary>
      <div className="stack" style={{ marginTop: 8 }}>{children}</div>
    </details>
  );
}

const MODE_LABEL = { static: 'Static SVG', animated: 'Animated SVG', mixed: 'Mixed' } as const;

/** Sections 1 to 7 of Plan & Configuration (generation mode, progress, scene review and approval are in the Creative Studio page itself). */
export function CreativeConfigPanel({ defaultOpen = false }: { defaultOpen?: boolean }) {
  const { project, find } = useProject();
  const { server, draft, set, errors, toggleFormat, scenes } = useCreativeConfig();
  const options = useCinematic();
  const formats = project.settings.formats ?? ['vertical_9x16'];
  if (!draft || !server) return <Loading what="Loading the saved configuration" />;
  const a = draft.animatedSvg;
  const dirDoc = find('animation_direction');
  const requiredLangs = server.languages.filter((l) => draft.optionalLanguages.indexOf(l.code) < 0);
  return (
    <div className="stack">
      {errors.map((e) => <div key={e} className="notice bad" role="alert">{e}</div>)}

      <Section title="1. Video Configuration" open={defaultOpen} summary={`${lengthLabel(draft.seconds)} · ${scenes} scenes · ${formats.map((f) => FORMAT_LABEL[f] ?? f).join(', ')} · ${requiredLangs.map((l) => langName(l.code)).join(', ')}`}>
        <fieldset className="choices">
          <legend>How long is the video?</legend>
          <div className="row gap wrap">
            {LENGTHS.map((s) => <button key={s} type="button" className={`chip${draft.seconds === s ? ' on' : ''}`} aria-pressed={draft.seconds === s} onClick={() => set({ seconds: s })}>{lengthLabel(s)}</button>)}
            <label className="row gap small">or <input type="number" min={15} max={600} value={draft.seconds} style={{ width: 90 }} aria-label="Length in seconds" onChange={(e) => set({ seconds: Math.round(Number(e.target.value)) })} /> seconds</label>
          </div>
          {draft.seconds > 60 && <p className="hint">Over 60 seconds is long-form: it will not fit YouTube Shorts.</p>}
        </fieldset>
        <fieldset className="choices">
          <legend>How many storyboard scenes?</legend>
          <div className="row gap wrap">
            <button type="button" className={`chip${draft.picked === null ? ' on' : ''}`} aria-pressed={draft.picked === null} onClick={() => set({ picked: null })}>Recommended ({recommendedScenes(draft.seconds)})</button>
            {[4, 6, 8, 10, 12, 16, 20].filter((n) => n <= mostScenes(draft.seconds)).map((n) => <button key={n} type="button" className={`chip${draft.picked === n ? ' on' : ''}`} aria-pressed={draft.picked === n} onClick={() => set({ picked: n })}>{n}</button>)}
            <label className="row gap small">or <input type="number" min={3} max={mostScenes(draft.seconds)} value={scenes} style={{ width: 90 }} aria-label="Number of scenes" onChange={(e) => set({ picked: Math.round(Number(e.target.value)) })} /> scenes</label>
          </div>
          {!errors.length && <p className="hint">About {Math.round((draft.seconds / scenes) * 10) / 10} seconds per scene. Each scene gets its own narration and picture description.</p>}
        </fieldset>
        <fieldset className="choices">
          <legend>Which dimensions?</legend>
          <div className="row gap wrap">
            {Object.entries(SHAPES).map(([f, s]) => {
              const on = formats.includes(f);
              return (
                <button key={f} type="button" className={`shape${on ? ' on' : ''}`} aria-pressed={on} onClick={() => toggleFormat(f)}>
                  <span className="shape-box"><i style={{ width: s.w, height: s.h }} /></span>
                  <span><b>{FORMAT_LABEL[f]}</b><span className="muted small">{s.use}</span></span>
                  {on && <Icon name="check" small />}
                </button>
              );
            })}
          </div>
          <p className="hint">Pick one or more. Each gets its own composition and render. Dimensions are saved as soon as you choose them.</p>
        </fieldset>
        <fieldset className="choices">
          <legend>Languages</legend>
          <div className="stack">
            {server.languages.map((l) => (
              <div key={l.code} className="row gap wrap" style={{ alignItems: 'center' }}>
                <strong>{langName(l.code)}</strong>
                {l.base ? <Pill tone="info">Base language, always required</Pill> : (
                  <label className="row gap small"><input type="checkbox" checked={draft.optionalLanguages.indexOf(l.code) < 0} onChange={(e) => set({ optionalLanguages: e.target.checked ? draft.optionalLanguages.filter((x) => x !== l.code) : [...draft.optionalLanguages, l.code] })} /> Required for Creative Studio to be complete</label>
                )}
              </div>
            ))}
            <p className="hint" style={{ margin: 0 }}>An optional language does not hold up approval; its script, voice and captions can still be made later. Add or remove languages in the <a href={`#/p/${project.id}/localize`}>Languages</a> tab.</p>
          </div>
        </fieldset>
      </Section>

      <Section title="Ending Style" open={defaultOpen} summary={server.ending_styles.find((e) => e.id === draft.ending)?.label ?? 'Automatic'}>
        <div className="stack" role="radiogroup" aria-label="Ending style">
          <p className="hint" style={{ margin: 0 }}>How the final scene ends. A call to action is never added unless you choose it. Changing this does not regenerate anything; re-run the script, storyboard or the closing scene to apply it.</p>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))', gap: 8 }}>
            {server.ending_styles.map((e) => (
              <label key={e.id} className="ai-profile" style={{ display: 'block', borderRadius: 10 }} title={e.description}>
                <input type="radio" name="ending-style" checked={draft.ending === e.id} onChange={() => set({ ending: e.id })} /> <strong>{e.label}{e.id === 'automatic' ? ' (recommended)' : ''}</strong>
                <span className="muted small" style={{ display: 'block', fontWeight: 400, marginTop: 2 }}>{e.description}</span>
              </label>
            ))}
          </div>
        </div>
      </Section>

      <Section title="2. Cinematic Direction" open={defaultOpen} summary={[draft.cinematic.camera, draft.cinematic.style, draft.cinematic.transition].join(' / ')}>
        {options.data ? <CinematicDirectionFields opts={options.data} value={draft.cinematic} onChange={(v) => set({ cinematic: v })} onDone={(v) => set({ cinematic: v })} /> : options.error ? <div className="notice bad">{options.error.message}</div> : <Loading />}
      </Section>

      <Section title="3. Illustration & Animation Quality" open={defaultOpen} summary={`${MODE_LABEL[a.mode]} · ${a.quality} · ${a.style} · ${a.complexity} · ${a.fps} FPS`}>
        <AnimatedSvgSettingsFields value={a} change={(v) => set({ animatedSvg: v })} parts={['quality']} legend={null} />
        <p className="hint" style={{ margin: 0 }}>Static SVG is the default. Quality, frame rate, strategy and detail are saved now and used in Visuals &amp; Animation; nothing is drawn or animated in Creative Studio.</p>
      </Section>

      <Section title="4. Animation Capabilities" summary={[a.character && 'characters', a.environment && 'environment', a.dialogue && 'dialogue and lip-sync', a.camera && 'camera', a.advancedShading && 'advanced shading', a.visualReview && 'rendered review', a.reuseApproved && 'reuse approved'].filter(Boolean).join(', ') || 'none'}>
        <AnimatedSvgSettingsFields value={a} change={(v) => set({ animatedSvg: v })} parts={['capabilities']} legend={null} />
      </Section>

      <Section title="5. Animation Direction Preferences" summary={`${PROFILE_LABEL[server.direction.preset as keyof typeof PROFILE_LABEL] ?? server.direction.preset} · ${draft.direction.intensity} intensity`}>
        {server.direction.source === 'direction' ? (
          <p className="small" style={{ margin: 0 }}>This project's animation direction already has its own profile ({PROFILE_LABEL[server.direction.preset as keyof typeof PROFILE_LABEL] ?? server.direction.preset}, {server.direction.intensity} intensity). Change it in the <a href={`#/p/${project.id}/direction`}>Animation Direction</a> tab so a plan you edited is never changed from here.</p>
        ) : (
          <div className="form">
            <Field label="Motion profile" hint="Used when the direction is first planned. Scenes can still override it."><select aria-label="Motion profile" value={draft.direction.preset} onChange={(e) => set({ direction: { ...draft.direction, preset: e.target.value } })}>{Object.entries(PROFILE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
            <Field label="Motion intensity"><select aria-label="Motion intensity" value={draft.direction.intensity} onChange={(e) => set({ direction: { ...draft.direction, intensity: e.target.value } })}>{['subtle', 'medium', 'strong'].map((k) => <option key={k} value={k}>{k}</option>)}</select></Field>
          </div>
        )}
        <p className="hint" style={{ margin: 0 }}>Character, environment and camera motion and dialogue are set under Animation Capabilities. Secondary motion, physics, timing and choreography, joints, layers and masks, and the rigging and artwork requirements are planned per scene in the {dirDoc ? <a href={`#/p/${project.id}/direction`}>Animation Direction</a> : 'Animation Direction'} tab.</p>
      </Section>

      <Section title="6. Advanced Generation Settings" summary={`${a.maxRevisions ?? 1} correction${(a.maxRevisions ?? 1) === 1 ? '' : 's'}${a.textOutputTokenLimit ? ` · ${a.textOutputTokenLimit} tokens` : ''}`}>
        <AnimatedSvgSettingsFields value={a} change={(v) => set({ animatedSvg: v })} parts={['advanced']} legend={null} />
        {server.provider_notes.map((n) => <div key={n} className="notice warn" role="status">{n}</div>)}
        <details className="stack">
          <summary>Where each setting is used</summary>
          <p className="small" style={{ margin: '4px 0' }}><b>Used by Creative Studio now:</b> {server.applies_now.join(', ')}.</p>
          <p className="small" style={{ margin: '4px 0' }}><b>Saved for Visuals &amp; Animation:</b> {server.applies_later.join(', ')}.</p>
        </details>
      </Section>

      <Section title="7. Additional Writer Instructions" open={defaultOpen} summary={draft.notes ? `${draft.notes.length}/600 characters` : 'none'}>
        <Field label="Tone, audience, narration, storytelling, visual presentation or other requirements (optional)" wide>
          <textarea rows={3} maxLength={600} aria-label="Additional writer instructions" value={draft.notes} onChange={(e) => set({ notes: e.target.value })} placeholder="e.g. mysterious tone, aimed at teenagers, narrator speaks to the viewer, painterly illustration style" />
        </Field>
        <p className="hint" style={{ margin: 0 }}>Sent to the writer with the topic, length, language and cinematic direction. {draft.notes.length}/600.</p>
      </Section>
    </div>
  );
}

/** Save/discard bar for the shared draft. Generation saves first, so this is only needed to keep settings without generating. */
export function ConfigSaveBar() {
  const { dirty, errors, save, discard, saving, server } = useCreativeConfig();
  const { push } = useToast();
  return (
    <div className="row gap wrap" style={{ alignItems: 'center' }}>
      <Btn disabled={!dirty || !!errors.length || saving} onClick={async () => { if (await save()) push('ok', 'Configuration saved. Nothing was regenerated.'); }}>{saving ? 'Saving…' : 'Save configuration'}</Btn>
      {dirty && <Btn kind="ghost" onClick={discard}>Discard changes</Btn>}
      <span className="muted small">{dirty ? 'Unsaved changes' : server?.saved ? 'Saved' : 'Using defaults (not saved yet)'}</span>
      {server && (server.stale.script || server.stale.storyboard || server.stale.direction) && (
        <Pill tone="warn">{[server.stale.script && 'script', server.stale.storyboard && 'storyboard', server.stale.direction && 'motion plan'].filter(Boolean).join(', ')} made with other settings</Pill>
      )}
    </div>
  );
}

/** What a run used (from the job's snapshot): the immutable settings, provider, model and effort. */
export function SnapshotSummary({ snapshot, ais }: { snapshot?: { at: string; config: { ending?: string; seconds: number; scenes: number | null; formats: string[]; cinematic: CinematicChoice; animatedSvg: AnimatedSvgSettings; direction: { preset: string; intensity: string } } }; ais?: Record<string, { provider: string; model: string | null; reasoning?: string | null }> }) {
  if (!snapshot) return null;
  const c = snapshot.config;
  return (
    <p className="muted small" style={{ margin: 0 }}>
      Settings used (fixed when this run started): {c.ending ? `${c.ending.replace(/_/g, ' ')} ending, ` : ''}{lengthLabel(c.seconds)}, {c.scenes ?? 'recommended'} scenes, {c.formats.map((f) => FORMAT_LABEL[f] ?? f).join(' + ')}, {MODE_LABEL[c.animatedSvg.mode]}, {c.animatedSvg.style}, {c.animatedSvg.complexity}; cinematic {c.cinematic.camera}/{c.cinematic.style}/{c.cinematic.transition}; motion {c.direction.preset}, {c.direction.intensity}.
      {ais && Object.keys(ais).length > 0 && <> AI: {Object.entries(ais).map(([s, a]) => `${s} ${a.provider}${a.model ? ` · ${a.model}` : ''}${a.reasoning ? ` · ${a.reasoning} effort` : ''}`).join('; ')}.</>}
    </p>
  );
}
