import './shape-motion.css';
import type { ReactNode } from 'react';
import { MotionLanes } from './MotionLanes';
import { ProceduralMotion } from './ProceduralMotion';
import { MotionCorrectionPanel } from './MotionCorrection';
import { GenerationOverride } from '../WorkflowControls';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, url } from '../api';
import { saveArtifact, withReopen } from '../actions';
import { useAsync, useInterval } from '../hooks';
import { Btn, CopyBtn, Field, Icon, Loading, Modal, Pill, Tabs, useToast, AiIcon } from '../ui';
import { MAX_REFERENCE_IMAGES, prepareSceneReference, topLevelSvgGroups } from './animatedReferences';
import type { SceneReferenceImage } from './animatedReferences';
import { listAnimatedVectors, VECTOR_KINDS } from '../animatedLibrary';
import type { VectorKind } from '../animatedLibrary';
import { ask, askText } from '../ask';
import { CustomSvgModal } from './CustomSvgModal';

const MAX_REFINEMENT_LAYERS = 6;
const GROUP_ID = /^[A-Za-z_][A-Za-z0-9_.:-]{0,79}$/;

const STYLES = {
  'archival-sepia': 'Archival Sepia',
  'dark-folklore': 'Dark Folklore Horror',
  'cinematic-25d': 'Cinematic Semi-realistic 2.5D',
  'professional-cartoon': 'Professional 2D Cartoon',
  anime: 'Anime-inspired',
  folklore: 'Folklore',
  'graphic-novel': 'Graphic Novel',
  'historical-graphic-novel': 'Historical Graphic Novel',
  'cinematic-anime': 'Cinematic Anime',
  'painterly-storybook': 'Painterly Storybook',
  'engraved-horror': 'Engraved Horror',
  custom: 'Custom Art Direction',
  watercolor: 'Watercolor Illustration',
  documentary: 'Documentary Illustration',
  'motion-graphics': 'Motion Graphics',
  minimalist: 'Minimalist Vector',
} as const;
const MODES = { static: 'Static SVG (current workflow)', animated: 'Animated SVG', mixed: 'Mixed (choose per scene)' } as const;
const QUALITIES = { draft: 'Draft', standard: 'Standard', professional: 'Professional', studio: 'Studio' } as const;
const COMPLEXITIES = { basic: 'Basic: environment and simple motion', standard: 'Standard: characters and objects', advanced: 'Advanced: articulated characters and interactions' } as const;
const PRESETS = { draft: 'Draft · 360p', preview: 'Preview · 480p', balanced: 'Balanced · 720p', professional: 'Professional · 1080p', ultra: 'Ultra · 4K' } as const;
const STRATEGIES = { 'single-pass': 'Single pass (faster)', 'multi-pass': 'Multi-pass (recommended for final scenes)' } as const;
const CAPABILITIES = {
  character: 'Character animation', environment: 'Environmental animation', dialogue: 'Dialogue and lip-sync', camera: 'Cinematic camera movement',
  advancedShading: 'Advanced shading and textures', visualReview: 'Review rendered artwork when supported', reuseApproved: 'Reuse approved assets',
} as const;
type Capability = keyof typeof CAPABILITIES;
const OPTIONAL_STAGES = {
  referenceAnalysis:'Reference analysis', artDirection:'Art direction', composition:'Composition planning',
  anatomy:'Anatomy cleanup', environmentMaterials:'Materials cleanup', lighting:'Lighting refinement',
  texture:'Texture refinement', renderedReview:'Rendered quality review', targetedCorrections:'Targeted corrections',
  animationPreparation:'Animation preparation',
} as const;
type OptionalStage = keyof typeof OPTIONAL_STAGES;

export interface AnimatedSvgSettings {
  mode: keyof typeof MODES;
  quality: keyof typeof QUALITIES;
  style: keyof typeof STYLES;
  fps: 24 | 30 | 60;
  complexity: keyof typeof COMPLEXITIES;
  character: boolean;
  environment: boolean;
  dialogue: boolean;
  camera: boolean;
  detail: number;
  strategy: keyof typeof STRATEGIES;
  advancedShading: boolean;
  visualReview: boolean;
  reuseApproved: boolean;
  customDirection: string;
  stages?: Partial<Record<OptionalStage, boolean>>;
  maxRevisions?: number;
  textOutputTokenLimit?: number;
  reviewFallback?: 'source-only' | 'skip';
}
export const DEFAULT_ANIMATED_SVG: AnimatedSvgSettings = {
  mode: 'static', quality: 'professional', style: 'dark-folklore', fps: 30, complexity: 'standard',
  character: true, environment: true, dialogue: false, camera: true,
  detail: 70, strategy: 'multi-pass', advancedShading: true, visualReview: true, reuseApproved: true, customDirection: '',
};

export type AnimatedSettingsPart = 'quality' | 'capabilities' | 'advanced';
/** `parts` lets Creative Studio show the same controls in separate sections; left out, everything renders as before. */
export function AnimatedSvgSettingsFields({ value, change, parts, legend }: { value: AnimatedSvgSettings; change: (value: AnimatedSvgSettings) => void; parts?: AnimatedSettingsPart[]; legend?: string | null }) {
  const show = (p: AnimatedSettingsPart) => !parts || parts.includes(p);
  const set = <K extends keyof AnimatedSvgSettings>(key: K, val: AnimatedSvgSettings[K]) => change({ ...value, [key]: val });
  const opts = (list: Record<string, string>) => Object.entries(list).map(([v, label]) => <option key={v} value={v}>{label}</option>);
  return (
    <fieldset className="choices">
      {legend !== null && <legend>{legend ?? '5. Illustration & Animation Quality'}</legend>}
      {show('quality') && <>
      <div className="form">
        <Field label="Visual generation mode"><select value={value.mode} onChange={(e) => set('mode', e.target.value as AnimatedSvgSettings['mode'])}>{opts(MODES)}</select></Field>
        <Field label="Illustration quality"><select value={value.quality} onChange={(e) => set('quality', e.target.value as AnimatedSvgSettings['quality'])}>{opts(QUALITIES)}</select></Field>
        <Field label="Visual art style"><select value={value.style} onChange={(e) => set('style', e.target.value as AnimatedSvgSettings['style'])}>{opts(STYLES)}</select></Field>
        <Field label="Animation complexity"><select value={value.complexity} onChange={(e) => set('complexity', e.target.value as AnimatedSvgSettings['complexity'])}>{opts(COMPLEXITIES)}</select></Field>
        <Field label="Generation strategy"><select value={value.strategy} onChange={(e) => set('strategy', e.target.value as AnimatedSvgSettings['strategy'])}>{opts(STRATEGIES)}</select></Field>
        <Field label="Animation frame rate"><select value={value.fps} onChange={(e) => set('fps', Number(e.target.value) as AnimatedSvgSettings['fps'])}>{[24, 30, 60].map((n) => <option key={n}>{n}</option>)}</select></Field>
      </div>
      <Field label={`Detail preference · ${value.detail}%`} wide><input aria-label="Illustration detail preference" type="range" min={0} max={100} value={value.detail} onChange={(e) => set('detail', Number(e.target.value))} /></Field>
      <Field label="Custom art direction (optional)" wide><textarea rows={2} maxLength={1600} value={value.customDirection} onChange={(e) => set('customDirection', e.target.value)} placeholder="Specify silhouette, palette, light, composition, textures and other techniques." /></Field>
      </>}
      {show('capabilities') && (
      <div className="row gap wrap" role="group" aria-label="Animation and illustration capabilities">
        {(Object.keys(CAPABILITIES) as Capability[]).map((key) => <label key={key} className="row gap small"><input type="checkbox" checked={value[key]} onChange={(e) => set(key, e.target.checked)} /> {CAPABILITIES[key]}</label>)}
      </div>
      )}
      {show('advanced') && <>
      <details className="stack">
        <summary>Optional generation and review passes</summary>
        <div className="form">
          {(Object.keys(OPTIONAL_STAGES) as OptionalStage[]).map((stage) => <Field key={stage} label={OPTIONAL_STAGES[stage]}>
            <select value={value.stages?.[stage] === undefined ? 'auto' : value.stages[stage] ? 'on' : 'off'} onChange={(e) => {
              const next = {...value.stages};
              if (e.target.value === 'auto') delete next[stage]; else next[stage] = e.target.value === 'on';
              set('stages', next);
            }}><option value="auto">Use workflow default</option><option value="on">On</option><option value="off">Off</option></select>
          </Field>)}
          <Field label="Output tokens per text request" hint="Optional. Supported by Ollama, OpenRouter, and compatible endpoints that honor max_tokens. Leave blank for the provider default.">
            <input type="number" min={1} max={128000} step={1} value={value.textOutputTokenLimit ?? ''} onChange={(e) => set('textOutputTokenLimit', e.target.value ? Number(e.target.value) : undefined)} />
          </Field>
          <Field label="Automatic correction limit"><select value={value.maxRevisions ?? 1} onChange={(e) => set('maxRevisions', Number(e.target.value))}>
            {[0,1,2,3].map(n => <option key={n} value={n}>{n}</option>)}
          </select></Field>
          <Field label="When pixel review is unavailable"><select value={value.reviewFallback ?? 'source-only'} onChange={(e) => set('reviewFallback', e.target.value as 'source-only'|'skip')}>
            <option value="source-only">Use source review, clearly labeled</option><option value="skip">Skip review</option>
          </select></Field>
        </div>
      </details>
      <div className="row gap wrap">
        <p className="hint">{MODES[value.mode]} · {QUALITIES[value.quality]} · {value.fps} FPS. Static remains the default; animated clips are reviewed separately.</p>
        <CopyBtn text={JSON.stringify(value, null, 2)} label="Copy configuration" />
      </div>
      </>}
    </fieldset>
  );
}

type RecordState = 'draft' | 'approved' | 'rendered' | 'attached';
type ObjectRecord = Record<string, unknown>;
interface AnimatedRecord {
  revision: string;
  state: RecordState;
  svg?: string;
  animation?: ObjectRecord;
  rig?: ObjectRecord;
  scene?: ObjectRecord;
  duration?: number;
  video?: unknown;
  assetId?: string;
  passes?: unknown[];
  hasArtworkPrompt?: boolean;
  hasMotionPrompt?: boolean;
  artworkApproved?: boolean;
  parentRevision?: string;
  artworkHash?: string;
  artworkSource?: {kind:string;assetId?:string;revision?:string};
  job?: { id: string };
  layers?: string[];
}
interface Job {
  id: string;
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  progress?: number;
  kind?: string;
  params?: { sceneId?: string; operation?: 'artwork' | 'motion' | 'refine-motion' };
  result?: { warnings?: string[] };
  created_at?: string;
  message?: string | null;
  error?: { message?: string; recovery?: string };
  checkpoints?: {stage:string;state:string}[];
  waiting_for_exit?: boolean;
  superseded_by?: string | null;
}
const busyJob = (j?: Job) => j?.state === 'queued' || j?.state === 'running';
const stringify = (v?: ObjectRecord) => v ? JSON.stringify(v, null, 2) : '';
const parse = (text: string, label: string, optional = false) => {
  if (!text.trim() && optional) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new Error(`${label} is not valid JSON.`); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${label} must be a JSON object.`);
  return parsed;
};
const readFile = async (file: File, max: number) => {
  if (file.size > max) throw new Error('This file is too large. Pick a smaller SVG or JSON file.');
  return file.text();
};

function PackageField({ label, value, change, accept, max, required }: { label: string; value: string; change: (s: string) => void; accept: string; max: number; required?: boolean }) {
  const { fail } = useToast();
  return (
    <Field label={label} wide>
      <input aria-label={`Choose ${label} file`} type="file" accept={accept} onChange={async (e) => {
        const file = e.currentTarget.files?.[0];
        e.currentTarget.value = '';
        if (file) { try { change(await readFile(file, max)); } catch (err) { fail(err); } }
      }} />
      <textarea aria-label={label} value={value} onChange={(e) => change(e.target.value)} required={required} spellCheck={false} rows={4} className="animated-code" />
    </Field>
  );
}

function MotionToolGroup({ title, summary, children }: { title: string; summary: string; children: ReactNode }) {
  return <details className="shape-motion-tool">
    <summary><span><strong>{title}</strong><small>{summary}</small></span></summary>
    <div className="shape-motion-tool-body">{children}</div>
  </details>;
}

export function AnimatedSvgScenePanel({ artifactId, projectId, sceneId, index, title, brief, targetDuration, approvedStoryboard, progress, hasApprovedStill, projectStrategy, refreshToken, onAttached }: { progress?: ReactNode;
  artifactId: string; projectId: string; sceneId?: string; index: number; title: string; brief: string; targetDuration: number; approvedStoryboard: boolean; hasApprovedStill?: boolean; projectStrategy?: AnimatedSvgSettings['strategy']; refreshToken?: number; onAttached: () => void;
}) {
  const path = `/artifacts/${artifactId}/animated-svg/${index}`;
  const data = useAsync(() => api.get<(AnimatedRecord | null)[]>(`/artifacts/${artifactId}/animated-svg`), [artifactId, refreshToken]);
  const jobs = useAsync(() => api.get<Job[]>(`/jobs?project_id=${projectId}`), [projectId, refreshToken]);
  const library = useAsync(listAnimatedVectors, []);
  const history = useAsync(() => api.get<{revision:string;saved_at:string;state:string;current:boolean;parentRevision?:string;artworkHash?:string;hasAnimation?:number;hasVideo?:number}[]>(`${path}/history`), [path]);
  const provider = useAsync(() => api.get<{ active: string | null; selectedModel?: string | null }>('/llm/active'), []);
  const { push, fail } = useToast();
  const record = data.data?.[index] ?? null;
  const revision = record?.revision;
  const [jobId, setJob] = useState<string>();
  const [resumeSaved, setResumeSaved] = useState(false);
  const [repairStage, setRepairStage] = useState('');
  const recent = (jobs.data ?? []).filter((j) => sceneId && j.params?.sceneId === sceneId && j.kind?.startsWith('animated_svg_'))
    .sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))[0];
  const pending = (jobId ?? record?.job?.id) ? jobs.data?.find((j) => j.id === (jobId ?? record?.job?.id)) : recent;
  const working = !!(jobId && !pending) || busyJob(pending);
  useEffect(() => { setResumeSaved(false); setRepairStage(''); }, [pending?.id]);
  const completedJob = useRef<string | undefined>(undefined);
  const [prompt, setPrompt] = useState(brief);
  const [references, setReferences] = useState('');
  const [providerPrompt, setProviderPrompt] = useState<{revision: string; stage: 'artwork' | 'motion'; prompt: string}>();
  const [referenceImages, setReferenceImages] = useState<SceneReferenceImage[]>([]);
  const [preparingImages, setPreparingImages] = useState(false);
  const [reviewPreview, setReviewPreview] = useState(false);
  const [artworkStrategy, setArtworkStrategy] = useState<'inherit' | AnimatedSvgSettings['strategy']>('inherit');
  const [correctionMode,setCorrectionMode]=useState<'engine'|'ai'>('engine');
  const [motionVisibility, setMotionVisibility] = useState(1.5);
  const [workflowOverride,setWorkflowOverride]=useState<{model?:string;reasoning?:string}|undefined>();
  const [motionBrief, setMotionBrief] = useState('');
  const [motionPreset, setMotionPreset] = useState('float');
  const [presetTargets, setPresetTargets] = useState<string[]>([]);
  const [inspection, setInspection] = useState<{ findings: { id: string; severity: 'error' | 'warn' | 'info'; message: string; at?: number; fix?: { operation: 'smooth' | 'clamp'; targets: string[]; label: string } }[]; passed: boolean; max_slip_px: number; max_balance_ratio: number | null; visibility_score: number | null; loops: boolean | null; feet: string[]; sampled: number } | null>(null);
  const [inspecting, setInspecting] = useState(false);
  type Framing = { findings: { id: string; severity: 'error' | 'warn' | 'info'; message: string }[]; passed: boolean; worst_margin: number };
  const [framing, setFraming] = useState<{ joint: string; current: { camera: { movement: string }; report: Framing }; suggested: { camera: Record<string, unknown>; report: Framing } } | null>(null);
  const [framingBusy, setFramingBusy] = useState(false);
  const presets = useAsync(() => api.get<{ id: string; name: string; kind: string; edit: Record<string, unknown> }[]>('/motion-presets'), []);
  const [presetId, setPresetId] = useState('');
  const savePreset = async (edit: Record<string, unknown>) => {
    const name = await askText({ title: 'Name this preset', message: 'For example “Windy tree sway”. It is kept on this computer and can be applied to any scene whose artwork has the same group names.', confirm: 'Save preset' });
    if (!name?.trim()) return;
    try { await api.post('/motion-presets', { name: name.trim(), edit }); presets.reload(); push('ok', `Saved the preset “${name.trim()}”.`); } catch (e) { fail(e); }
  };
  const [rigMap, setRigMap] = useState<{ actor: string; text: string; start?: number; end?: number; joints: string[]; note: string | null }[] | null>(null);
  const [secondary, setSecondary] = useState<{ physics: unknown[]; applied: string[]; skipped: string[] } | null>(null);
  const [aiFix, setAiFix] = useState('');
  const [compareMode, setCompareMode] = useState(false);
  const [artEdit, setArtEdit] = useState({ op: 'replace-colour', from: '', to: '', tolerance: '0', target: '', dx: '0', dy: '0', scale: '1' });
  const [artEditBusy, setArtEditBusy] = useState(false);
  const [fixMode, setFixMode] = useState<'engine' | 'ai'>('engine');
  const [allowAiRepair, setAllowAiRepair] = useState(false);
  const [aiFixBusy, setAiFixBusy] = useState(false);
  const [planMotion, setPlanMotion] = useState<{ environment?: unknown; camera?: unknown; characters?: unknown[]; applied: string[]; unmatched: string[]; needs_pivot: { target: string; why: string }[] } | null>(null);
  const [coverage, setCoverage] = useState<{ planned: number; matched: number; passed: boolean; findings: { id: string; severity: 'error' | 'warn' | 'info'; message: string }[] } | null>(null);
  const [motionEditBusy, setMotionEditBusy] = useState(false);
  const [keyEdit, setKeyEdit] = useState<{revision:string; trackId:string; keyIndex:number; time:string; value:string; ease:string}>();
  useEffect(() => {
    setPresetTargets([]);
    setKeyEdit(undefined);
  }, [path]);
  const [dialogueCues, setDialogueCues] = useState('');
  const [dialogueRecognizer, setDialogueRecognizer] = useState('phonetic');
  const [timingAudio, setTimingAudio] = useState<File>();
  const [analyzingTiming, setAnalyzingTiming] = useState(false);
  const [motionTargets, setMotionTargets] = useState<string[]>([]);
  const savedMotion = useAsync(() => api.get<{id:string;name:string}[]>('/animated-motion-library'), []);
  const [clipRoles, setClipRoles] = useState('');
  const [clipName, setClipName] = useState('');
  const [clipData, setClipData] = useState('');
  const [clipBindings, setClipBindings] = useState('');
  const [artworkPreviewed, setArtworkPreviewed] = useState<string>();
  const [artworkPreviewError, setArtworkPreviewError] = useState(false);
  const [artworkPreviewFallback, setArtworkPreviewFallback] = useState<{ revision: string; src: string }>();
  const [artworkLightbox, setArtworkLightbox] = useState(false);
  const [reuseSource, setReuseSource] = useState('');
  const [reuseGroup, setReuseGroup] = useState('');
  const [reuseTarget, setReuseTarget] = useState('');
  const [targetLayers, setTargetLayers] = useState<string[]>([]);
  const [refineFeedback, setRefineFeedback] = useState('');
  const topLayers = useMemo(() => topLevelSvgGroups(record?.svg), [record?.svg]);
  const [reuseIndex, setReuseIndex] = useState('');
  const [libraryId, setLibraryId] = useState('');
  const [libraryTarget, setLibraryTarget] = useState('');
  const [librarySourceGroup, setLibrarySourceGroup] = useState('');
  const [libraryName, setLibraryName] = useState('');
  const [libraryKind, setLibraryKind] = useState<VectorKind>('character');
  const libraryEntries = Array.isArray(library.data) ? library.data : [];
  const [tab, setTab] = useState<'artwork' | 'animation' | 'layers' | 'render'>('artwork');
  const [svg, setSvg] = useState('');
  const [animation, setAnimation] = useState('');
  const [rig, setRig] = useState('');
  const [scene, setScene] = useState('');
  const [editing, setEditing] = useState(false);
  const editRevision = useRef<string | undefined>(undefined);
  const [time, setTime] = useState(0);
  const [previewTime, setPreviewTime] = useState(0);
  const [previewFrame, setPreviewFrame] = useState<{ src: string; revision: string; time: number }>();
  const [motionLightbox, setMotionLightbox] = useState(false);
  const [motionFullscreen, setMotionFullscreen] = useState(false);
  const motionLightboxRef = useRef<HTMLDivElement>(null);
  const [playing, setPlaying] = useState(false);
  const playbackStartedAt = useRef(0);
  const playbackTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const queuePreviewFrameRef = useRef<() => void>(() => {});
  const [previewError, setPreviewError] = useState(false);
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const [previewedRevision, setPreviewedRevision] = useState<string>();
  const [preset, setPreset] = useState<keyof typeof PRESETS>('balanced');

  useInterval(() => { jobs.reload(); data.reload(); }, working ? 1700 : null);
  useEffect(() => {
    if (pending && !busyJob(pending) && pending.id !== completedJob.current) {
      completedJob.current = pending.id;
      data.reload();
      if (jobId === pending.id) {
        if (pending.state === 'succeeded') {
          const successMessage = pending.kind === 'animated_svg_render'
            ? 'Animation render completed.'
            : pending.params?.operation === 'refine-motion'
              ? 'Motion refinement succeeded. A new motion draft is ready to review; the artwork was preserved.'
              : pending.params?.operation === 'motion'
                ? 'Motion generation succeeded. Review the new motion draft.'
                : 'Layered artwork generated. Review and approve the new draft.';
          if (pending.result?.warnings?.length) push('warn', `${successMessage} Some optional stages were skipped.`, pending.result.warnings);
          else push('ok', successMessage);
        } else if (pending.state === 'failed') {
          const failure = pending.error?.message ?? 'The animated SVG job failed.';
          fail(new Error(pending.params?.operation === 'refine-motion' ? `Motion refinement failed: ${failure}` : failure));
        } else if (pending.state === 'cancelled') {
          push('warn', pending.params?.operation === 'refine-motion'
            ? 'Motion refinement was cancelled. No new motion draft was saved.'
            : 'The animated SVG job was cancelled. No new result was saved.');
        }
      }
    }
  }, [pending, data.reload, jobId, push, fail]);
  useEffect(() => {
    setPlaying(false); setTime(0); setPreviewTime(0); setPreviewFrame(undefined); setPreviewError(false); setMotionLightbox(false);
    history.reload();
    setTargetLayers([]);
    setMotionTargets([]);setCorrectionMode('engine');
    setArtworkPreviewError(false);
    setArtworkPreviewed(undefined);
    setArtworkPreviewFallback(undefined);
    setProviderPrompt(undefined);
    setLibrarySourceGroup('');
    setLibraryName('');
  }, [revision]);
  useEffect(() => () => {
    if (artworkPreviewFallback) URL.revokeObjectURL(artworkPreviewFallback.src);
  }, [artworkPreviewFallback]);
  useEffect(() => {
    if (previewError) return;
    if (playing) { setPreviewTime(time); return; }
    const timer = setTimeout(() => { setPreviewTime(time); setPreviewError(false); }, 220);
    return () => clearTimeout(timer);
  }, [time, playing, previewError]);
  useEffect(() => {
    const syncFullscreen = () => setMotionFullscreen(document.fullscreenElement === motionLightboxRef.current?.closest('.modal'));
    document.addEventListener('fullscreenchange', syncFullscreen);
    return () => document.removeEventListener('fullscreenchange', syncFullscreen);
  }, []);

  const start = async (action: 'generate' | 'render', body: ObjectRecord) => {
    const hasAnimationWork = (jobs.data ?? []).some((job) => job.kind?.startsWith('animated_svg_') && (job.state === 'queued' || job.state === 'running'));
    const r = await api.post<{ job: { id: string } }>(`${path}/${action}`, { revision, ...body });
    setJob(r.job.id);
    jobs.reload();
    data.reload();
    if (action === 'generate') {
      const label = body.operation === 'motion' ? 'Motion generation' : body.operation === 'refine-motion' ? 'Motion refinement' : 'Animated artwork';
      push(hasAnimationWork ? 'warn' : 'ok', hasAnimationWork ? `${label} queued. It will start after the current animation job.` : `${label} started.`);
    }
  };
  const mutate = async (action: 'import' | 'approve' | 'approve-artwork' | 'from-still' | 'library/place-character' | 'restore' | 'attach' | 'reuse', body?: ObjectRecord) => {
    if (action === 'attach') await withReopen((reopen) => api.post(`${path}/attach`, { revision, reopen, ...body }));
    else await api.post(`${path}/${action}`, { revision, ...body });
    data.reload();
    if (action === 'attach') onAttached();
  };
  // The revision the popup was opened on, so artwork saved meanwhile is never silently replaced. null: the popup is closed.
  const [customSvg, setCustomSvg] = useState<{ revision: string | undefined } | null>(null);
  const saveCustomSvg = async (markup: string) => {
    if (record && !await ask({ title: 'Replace this artwork?', confirm: 'Save draft', message: `Your SVG becomes a new artwork draft that needs your approval.${record.animation ? ' The current motion is not carried over.' : ''} Earlier revisions stay in history.` })) return;
    await mutate('import', { revision: customSvg?.revision, svg: markup, artworkOnly: true });
    setCustomSvg(null);
    setTab('artwork');
    push('ok', 'Saved as an artwork draft. Review it, then approve the artwork.');
  };
  const beginEdit = () => {
    editRevision.current = record?.revision;
    setSvg(record?.svg ?? '');
    setAnimation(stringify(record?.animation));
    setRig(stringify(record?.rig));
    setScene(stringify(record?.scene));
    setTab('artwork');
    setEditing(true);
  };
  const savePackage = async () => {
    if (!svg.trim()) throw new Error('Supply the layered SVG.');
    if (record && record.state !== 'draft' && !await ask({ title: 'Save as a new draft?', confirm: 'Save draft', message: 'Save this as a new draft? It must be approved again before rendering.' })) return;
    await mutate('import', {
      revision: editRevision.current, svg, artworkOnly: !animation.trim(), animation: parse(animation, 'Animation', true), rig: parse(rig, 'Rig', true), scene: parse(scene, 'Scene metadata', true),
    });
    setEditing(false);
    push('ok', 'Animated package saved as a draft.');
  };
  const addReferences = async (files: File[]) => {
    if (files.length === 0) return;
    if (files.length + referenceImages.length > MAX_REFERENCE_IMAGES) {
      fail(new Error(`You can use up to ${MAX_REFERENCE_IMAGES} reference images for one scene.`));
      return;
    }
    setPreparingImages(true);
    try {
      // Decode serially: simultaneous high-resolution images waste RAM on low-powered devices.
      const prepared: SceneReferenceImage[] = [];
      for (const file of files) prepared.push(await prepareSceneReference(file));
      setReferenceImages((old) => [...old, ...prepared].slice(0, MAX_REFERENCE_IMAGES));
    } catch (error) { fail(error); }
    finally { setPreparingImages(false); }
  };
  const generateScene = async (operation: 'artwork' | 'motion' | 'refine-motion', targeted = false) => {
    if(operation==='refine-motion'&&correctionMode!=='ai')throw new Error('Choose AI Assisted explicitly to send a semantic motion correction.');
    const isArt = operation === 'artwork';
    const isMotionRefinement = operation === 'refine-motion';
    // Refresh before displaying consent: Settings may have changed in another tab.
    const active = await api.get<{ active: string | null; selectedModel?: string | null }>('/llm/active');
    if (!active.active) throw new Error('Select an AI provider in Settings first.');
    provider.setData(active);
    const providerName = active.active;
    const intent = isMotionRefinement ? 'Refine motion on the selected targets?' : !isArt ? 'Generate motion for this approved artwork?' : targeted ? 'Refine the selected artwork layers only?' : 'Generate layered artwork?';
    if (!await ask({ title: 'Send this scene to AI?', confirm: 'Generate', ai: true, message: `${intent} The scene brief and reference notes will be sent to ${providerName}. The result will need fresh human approval.` })) return;
    const images = isArt ? referenceImages : [];
    if (images.length && !await ask({ title: 'Send reference images?', confirm: 'Send images', ai: true, message: `Send ${images.length} resized reference image(s) to ${providerName} for analysis? Only include images you have permission to share.` })) return;
    const strategy = isArt && !targeted && artworkStrategy !== 'inherit' ? artworkStrategy : undefined;
    const allowReview = isArt && reviewPreview && strategy !== 'single-pass';
    if (allowReview && !await ask({ title: 'Send previews for review?', confirm: 'Send previews', ai: true, message: `Send rendered artwork previews to ${providerName} for visual review?` })) return;
    const libraryReuse = isArt && !targeted && libraryId ? { id: libraryId, targetId: libraryTarget.trim() } : undefined;
    const reuseLayer = isArt && !targeted && reuseSource ? { fromIndex: Number(reuseSource), sourceGroupId: reuseGroup, targetId: reuseTarget.trim() } : undefined;
    let cues:unknown;
    if(operation==='motion'&&dialogueCues.trim()){
      try { cues = JSON.parse(dialogueCues); } catch { throw new Error('Dialogue cues must be a valid JSON array.'); }
      if(!Array.isArray(cues)) throw new Error('Dialogue cues must be a JSON array.');
    }
    await start('generate', {
      operation, brief: isArt ? (targeted ? refineFeedback.trim() : prompt) : motionBrief,
      ...(isArt ? { referenceNotes: references } : {}),
      consent: true, expectedProvider: providerName, workflowOverride, ...(allowAiRepair ? { allowAiRepair: true } : {}),
      ...(resumeSaved && pending && !pending.superseded_by && ['failed','cancelled'].includes(pending.state) ? {resumeJobId:pending.id, ...(repairStage ? {fromStage:repairStage} : {})} : {}),
      ...(strategy ? { artworkStrategy: strategy } : {}),
      ...(images.length ? { references: images, referenceVisionConsent: true } : {}),
      ...(allowReview ? { reviewVisionConsent: true } : {}),
      ...(reuseLayer ? { reuseLayer } : {}),
      ...(libraryReuse ? { libraryReuse } : {}),
      ...(targeted || isMotionRefinement ? { targetLayerIds: isArt ? targetLayers : motionTargets } : {}),
      ...(cues ? { dialogueCues: cues } : {}),
    });
  };
  const correctWithAI = async () => {
    if (!await ask({ title: 'Correct this motion with AI?', confirm: 'Correct motion', ai: true, message: 'Ask the selected AI provider to correct this motion?\n\nSent: your instruction, this scene\'s artwork group names, rig joint names, the planned beats and the motion track numbers. No picture data, project name or paths.\nIf the provider is Claude Code, it uses your Claude plan. The result is a new draft revision you can review or undo.' })) return;
    setAiFixBusy(true);
    try {
      const started = await api.post<{ job: { id: string } }>(`${path}/motion/ai-correct`, { revision, instruction: aiFix });
      let job: { state: string; error?: { message?: string } | null; result?: { edits?: string[]; reason?: string } } = { state: 'queued' };
      do { await new Promise(r => setTimeout(r, 800)); job = await api.get(`/jobs/${started.job.id}`); } while (job.state === 'queued' || job.state === 'running');
      if (job.state !== 'succeeded') throw new Error(job.state === 'cancelled' ? 'Cancelled. Nothing was changed.' : job.error?.message ?? 'The correction failed. Nothing was changed.');
      data.reload(); history.reload(); setAiFix(''); setPlaying(false);
      push('ok', `Saved a motion draft for review (${(job.result?.edits ?? []).join(', ')}).${job.result?.reason ? ' ' + job.result.reason : ''}`);
    } catch (e) { fail(e); } finally { setAiFixBusy(false); }
  };
  const editArtwork = async () => {
    setArtEditBusy(true);
    try {
      const e = artEdit;
      const body: Record<string, unknown> = { revision, operation: e.op };
      if (e.op === 'replace-colour') Object.assign(body, { from: e.from.trim(), to: e.to.trim(), tolerance: Number(e.tolerance) });
      if (e.op === 'transform-layer') Object.assign(body, { target: e.target.trim(), ...(Number(e.dx) || Number(e.dy) ? { dx: Number(e.dx), dy: Number(e.dy) } : {}), ...(Number(e.scale) !== 1 ? { scale: Number(e.scale) } : {}) });
      const r = await api.post<{ summary: string }>(`${path}/artwork/edit`, body);
      data.reload(); history.reload();
      push('ok', `${r.summary} Saved as a new draft; approve the artwork again before using it.`);
    } catch (err) { fail(err); } finally { setArtEditBusy(false); }
  };
  const localMotion = async (edit: ObjectRecord) => {
    setMotionEditBusy(true);
    try {
      const result = await api.post<{ revision: string; report?: { changed: { factor: number }[]; skipped: {target:string;property:string;reason:string}[] } }>(`${path}/motion/edit`, { revision, ...edit });
      data.reload();
      history.reload();
      setKeyEdit(undefined);
      setPlaying(false);
      const changed = result.report?.changed ?? [];
      const weakest = changed.length ? Math.min(...changed.map(track => track.factor)) : undefined;
      const skipped = result.report?.skipped.length ?? 0;
      const detail = weakest === undefined ? '' : ` ${changed.length} track(s) strengthened by at least ${weakest.toFixed(2)}×.${skipped ? ` ${skipped} unchanged.` : ''}`;
      push('ok', 'Saved a motion draft for review.' + detail, result.report?.skipped.map(track => [track.target, track.property].filter(Boolean).join(' · ') + ' — ' + track.reason));
    } catch (error) { fail(error); }
    finally { setMotionEditBusy(false); }
  };
  const duration = record?.duration ?? (typeof record?.animation?.duration === 'number' ? record.animation.duration : targetDuration);
  const maxTime = Number.isFinite(duration) ? Math.max(0, duration - 0.001) : 0;
  const queuePreviewFrame = () => {
    if (playbackTimer.current) clearTimeout(playbackTimer.current);
    if (!playing || tab !== 'animation' || previewError) return;
    playbackTimer.current = setTimeout(() => {
      const next = Math.min(maxTime, (performance.now() - playbackStartedAt.current) / 1000);
      setTime(next);
      if (next >= maxTime) setPlaying(false);
    }, 100);
  };
  queuePreviewFrameRef.current = queuePreviewFrame;
  useEffect(() => {
    if (!playing) return;
    if (tab !== 'animation' || !record?.animation || previewError || maxTime <= 0) { setPlaying(false); return; }
    playbackStartedAt.current = performance.now() - (time >= maxTime - 0.02 ? 0 : time) * 1000;
    queuePreviewFrame();
    return () => { if (playbackTimer.current) clearTimeout(playbackTimer.current); };
  }, [playing, tab, revision, previewError, maxTime, !!record?.animation]);
  const tracks = Array.isArray(record?.animation?.tracks) ? record.animation.tracks as ObjectRecord[] : [];
  const previousMotion = record?.parentRevision ? history.data?.find((entry) => entry.revision === record.parentRevision) : undefined;
  const canUndoMotionRefinement = !!record?.animation && !!previousMotion?.hasAnimation && !!record.artworkHash && previousMotion.artworkHash === record.artworkHash;
  const layerIds = record?.layers ?? (record?.svg ? [...new Set([...record.svg.matchAll(/<g\b[^>]*\bid=["']([^"'<>]+)["']/g)].map((m) => m[1]))] : []);
  const hasVideo = record?.state === 'rendered' || record?.state === 'attached';
  const reusable = (data.data ?? []).flatMap((entry, i) => i < index && entry && entry.state !== 'draft' ? [i] : []);
  const reuseEntry = reuseSource ? data.data?.[Number(reuseSource)] : undefined;
  const reuseGroupIds = useMemo(() => reuseEntry?.layers ?? topLevelSvgGroups(reuseEntry?.svg), [reuseEntry]);
  const reuseReady = !reuseSource || (reusable.includes(Number(reuseSource)) && reuseGroupIds.includes(reuseGroup) && GROUP_ID.test(reuseTarget.trim()));
  const libraryReady = !libraryId || (libraryEntries.some((entry) => entry.id === libraryId) && GROUP_ID.test(libraryTarget.trim()) && (!reuseSource || reuseTarget.trim() !== libraryTarget.trim()));
  const saveLibraryGroup = async () => {
    if ((record?.state === 'draft' && !record.artworkApproved) || !revision || !layerIds.includes(librarySourceGroup) || !libraryName.trim()) return;
    await api.post(`${path}/library`, { revision, groupId: librarySourceGroup, name: libraryName.trim(), kind: libraryKind });
    library.reload();
    setLibrarySourceGroup('');
    setLibraryName('');
    push('ok', 'Approved layer copied to the local vector library.');
  };
  const partFiles = record ? ['scene.svg', ...(record.animation ? ['animation.json'] : []), ...(record.rig ? ['rig.json'] : []), 'scene.json'] : [];
  const packageUrl = (file: string) => url(`${path}/package/${file}?revision=${encodeURIComponent(revision ?? '')}`);
  const artworkPreviewUrl = url(`${path}/preview?revision=${encodeURIComponent(revision ?? '')}&artwork=1`);
  const visibleArtworkPreviewUrl = artworkPreviewFallback && artworkPreviewFallback.revision === revision ? artworkPreviewFallback.src : artworkPreviewUrl;
  const handleArtworkPreviewError = () => {
    if (record?.svg && artworkPreviewFallback?.revision !== revision && revision) {
      setArtworkPreviewFallback({ revision, src: URL.createObjectURL(new Blob([record.svg], { type: 'image/svg+xml' })) });
      return;
    }
    setArtworkPreviewError(true);
  };
  const previewUrl = url(`${path}/preview?revision=${encodeURIComponent(revision ?? '')}&time=${previewTime}&attempt=${previewAttempt}`);
  useEffect(() => {
    if (tab !== 'animation' || !record?.animation || !revision) return;
    const controller = new AbortController();
    void fetch(previewUrl, { signal: controller.signal }).then(async (response) => {
      if (!response.ok) throw new Error(`Preview frame failed: HTTP ${response.status}`);
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      const src = URL.createObjectURL(blob);
      const image = new Image();
      image.src = src;
      try { await image.decode(); } catch (error) { URL.revokeObjectURL(src); throw error; }
      if (controller.signal.aborted) { URL.revokeObjectURL(src); return; }
      setPreviewFrame({ src, revision, time: previewTime });
      setPreviewedRevision(revision);
      queuePreviewFrameRef.current();
    }).catch(() => {
      if (!controller.signal.aborted) { setPlaying(false); setPreviewError(true); }
    });
    return () => controller.abort();
  }, [previewUrl, tab, revision, !!record?.animation]);
  useEffect(() => () => { if (previewFrame) URL.revokeObjectURL(previewFrame.src); }, [previewFrame]);

  const exactPrompt = (stage: 'artwork' | 'motion') => {
    if (!revision || !(stage === 'artwork' ? record?.hasArtworkPrompt : record?.hasMotionPrompt)) return null;
    const visible = providerPrompt?.revision === revision && providerPrompt.stage === stage ? providerPrompt.prompt : undefined;
    return <div className="stack">
      <Btn small onClick={async () => {
        if (visible) { setProviderPrompt(undefined); return; }
        const result = await api.get<{prompt: string}>(`${path}/prompt/${stage}?revision=${encodeURIComponent(revision)}`);
        setProviderPrompt({revision, stage, prompt: result.prompt});
      }}>{visible ? 'Hide' : 'Show'} exact {stage} prompt</Btn>
      {visible && <>
        <p className="hint">This is the exact {stage === 'artwork' ? 'base artwork' : 'motion'} prompt sent for this revision, including any earlier planning details. It does not include image bytes.</p>
        <textarea className="animated-code" aria-label={`Exact ${stage} prompt`} value={visible} readOnly rows={6} />
        <CopyBtn text={visible} label={`Copy exact ${stage} prompt`} />
      </>}
    </div>;
  };

  const motionRequest = <>
    {exactPrompt('motion')}
    <Field label="Motion direction (optional)" wide><textarea value={motionBrief} onChange={e => setMotionBrief(e.target.value)} maxLength={3000} rows={2} placeholder="Describe beats, contacts, holds, atmosphere or camera, or leave blank to focus on the selected tracks." /></Field>
    <details className="stack"><summary>Dialogue timing &amp; walk tips</summary>
      <p className="hint">With Advanced complexity and a side-profile rig with separate thigh, shin and foot groups, you can request up to four planted steps.</p>
      <Field label="Scene-relative viseme cues (JSON array)" wide><textarea value={dialogueCues} onChange={e => setDialogueCues(e.target.value)} maxLength={7000} rows={3} placeholder='[{"start":0.2,"end":0.4,"shape":"open"}]' /></Field>
      <p className="hint">Enable dialogue in the project settings. Enter your own cues, or estimate them from a WAV excerpt that starts at this scene’s first frame. Review the estimates before sending timing to the AI. The WAV is processed locally, not sent to the provider.</p>
      <div className="form">
        <Field label="Scene WAV excerpt"><input type="file" accept=".wav,audio/wav,audio/x-wav" disabled={analyzingTiming} onChange={e=>setTimingAudio(e.target.files?.[0])}/></Field>
        <Field label="Speech recognizer"><select value={dialogueRecognizer} onChange={e=>setDialogueRecognizer(e.target.value)} disabled={analyzingTiming}>
          <option value="phonetic">Multilingual phonetic</option><option value="pocketSphinx">English</option>
        </select></Field>
      </div>
      <Btn busy={analyzingTiming} disabled={!timingAudio || working} onClick={async()=>{
        if(!timingAudio)return;
        if(timingAudio.size>12*1024*1024)throw new Error('Choose a WAV no larger than 12 MB.');
        setAnalyzingTiming(true);
        try {
          const result=await api.postBinary<{cues:unknown[]}>(`${path}/dialogue-cues?recognizer=${dialogueRecognizer}`,timingAudio);
          setDialogueCues(JSON.stringify(result.cues,null,2));push('ok','Estimated cues are ready for review.');
        }finally{setAnalyzingTiming(false);}
      }}>Estimate cues locally</Btn>
    </details>
    <Btn kind={record?.animation ? "ghost" : "primary"} disabled={!provider.data?.active || working} onClick={() => generateScene('motion')}><AiIcon /> {record?.animation ? 'Generate replacement motion' : 'Generate motion for approved artwork'}</Btn>
    {!provider.data?.active && <p className="hint">Choose an AI provider in Settings to generate motion. Local tools below don’t need one.</p>}
  </>;

  const stage = {
    artwork: { number: '01', title: 'Build the artwork', detail: 'Create and approve the layered drawing that the motion will use.' },
    animation: { number: '02', title: 'Motion Editor', detail: 'Edit motion on the timeline, preview the scene, and use local correction tools before approval.' },
    layers: { number: '03', title: 'Work with layers', detail: 'Inspect groups, refine artwork and save reusable elements.' },
    render: { number: '04', title: 'Render the scene', detail: 'Export the finished clip and place it in the composition.' },
  }[tab];

  return (
    <section aria-label={`Animated SVG · Scene ${index + 1}${title ? ` · ${title}` : ''}`}>
      <div className="stack animated-svg-studio">
        <Tabs value={tab} onChange={setTab} items={[
          { id: 'artwork', label: <><span className="animated-step-number">1</span> Artwork</> },
          { id: 'animation', label: <><span className="animated-step-number">2</span> Animation</> },
          { id: 'layers', label: <><span className="animated-step-number">3</span> Layers</> },
          { id: 'render', label: <><span className="animated-step-number">4</span> Render</> },
        ]} />
        {progress}
        <div className="animated-studio-main">
        {data.loading && !data.data && <Loading />}
        {data.error && <div className="notice bad" role="alert">{data.error.message}</div>}
        {!data.error && <div className="animated-studio-status">
          <div className="row gap wrap">
          {record && <Pill tone={record.state === 'draft' ? 'warn' : 'good'}>{record.state}</Pill>}
          <Pill>{duration.toFixed(2)} s</Pill>
          {layerIds.length > 0 && <Pill>{layerIds.length} layer{layerIds.length === 1 ? '' : 's'}</Pill>}
          {record?.assetId && <Pill tone="good">In Asset Library</Pill>}
          {working && <span className="muted small" role="status">{pending?.message ?? (pending?.state === 'running' ? 'Working…' : 'Queued…')}</span>}
          </div>
        </div>}
        {working && typeof pending?.progress === 'number' && <progress aria-label="Current animation job progress" max={1} value={Math.max(0, Math.min(1, pending.progress))} />}
        {jobs.error && working && <div className="notice warn">Could not check the job. <Btn small onClick={jobs.reload}>Retry status</Btn></div>}
        {pending?.state === 'cancelled' && <p role="status" className="notice warn">The last animation job was cancelled.</p>}
        {busyJob(pending) && pending && <div><Btn small onClick={async () => { await api.post(`/jobs/${pending.id}/cancel`); jobs.reload(); }}>Cancel current job</Btn></div>}
        {pending?.state === 'failed' && <div role="alert" className="notice bad">{pending.error?.message ?? 'The animation job failed.'}{pending.error?.recovery && <div>{pending.error.recovery}</div>}</div>}
        {pending?.kind === 'animated_svg_generate' && !pending.superseded_by && ['failed','cancelled'].includes(pending.state) && !!pending.checkpoints?.length && <div className="form">
          <label><input type="checkbox" checked={resumeSaved} onChange={e=>setResumeSaved(e.target.checked)} disabled={working || pending.waiting_for_exit} /> Resume saved responses when I confirm generation again</label>
          {resumeSaved && <Field label="Recovery point"><select value={repairStage} onChange={e=>setRepairStage(e.target.value)}>
            <option value="">Keep all completed responses</option>
            {pending.checkpoints.map(stage=><option key={stage.stage} value={stage.stage}>Repair from {stage.stage}</option>)}
          </select></Field>}
          <p className="hint">Keep the same scene, provider, settings and references. Repairing a stage repeats it and later work; earlier saved responses remain available. The result still needs your approval.</p>
        </div>}

        <div className="animated-stage">
        <div className="animated-stage-heading"><span className="animated-stage-index">{stage.number}</span><div><h3>{stage.title}</h3><p>{stage.detail}</p></div></div>
        {tab === 'artwork' && <>
          <div className="animated-artwork-grid">
          <div className="animated-artwork-preview">
            <div className="animated-preview-heading"><span>Layered artwork preview</span><Pill tone={record?.artworkApproved ? 'good' : 'warn'}>{record?.artworkApproved ? 'Artwork approved' : record ? 'Awaiting approval' : 'No artwork yet'}</Pill></div>
            {record && revision ? <>
            {!artworkPreviewError && <button type="button" className="animated-artwork-zoom" onClick={() => setArtworkLightbox(true)} aria-label="Open layered artwork preview full size" title="Open full size">
              <img className="animated-preview" key={visibleArtworkPreviewUrl} src={visibleArtworkPreviewUrl} alt="Current layered artwork without motion" onLoad={() => setArtworkPreviewed(revision)} onError={handleArtworkPreviewError} />
              <span>Click to enlarge</span>
            </button>}
            {artworkPreviewError && <p role="status" className="notice warn">Neither the rendered preview nor the saved SVG could be displayed. Refresh the scene and check the server error details if it continues.</p>}
            {!record.artworkApproved && <Btn kind="primary" disabled={working || artworkPreviewError || artworkPreviewed !== revision} onClick={() => mutate('approve-artwork')}>Approve previewed artwork</Btn>}
            </> : <div className="animated-empty-preview">Your layered artwork will appear here.</div>}
          </div>
          <div className="animated-artwork-direction">
          <Field label="Scene art direction" wide><textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} maxLength={4000} rows={3} placeholder="Anatomy, materials, foreground, background, lighting and mood…" /></Field>
          <GenerationOverride onChange={setWorkflowOverride}/>
          <Field label="Reference notes (optional)" wide><textarea value={references} onChange={(e) => setReferences(e.target.value)} maxLength={3000} rows={2} placeholder="Describe an approved character, background, costume, palette or style reference." /></Field>
          <Field label="Reference images (optional)" hint="Choose up to two PNG, JPEG, or WebP files. They are resized on this device and not sent until you explicitly agree. A compatible vision model is required." wide>
            <input type="file" accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp" multiple disabled={preparingImages || working || referenceImages.length >= MAX_REFERENCE_IMAGES}
              onChange={(e) => {
                const files = Array.from(e.currentTarget.files ?? []);
                e.currentTarget.value = '';
                void addReferences(files);
              }} />
          </Field>
          {preparingImages && <p role="status" className="muted small">Preparing references on this device…</p>}
          {referenceImages.length > 0 && <div className="row gap wrap" aria-label="Selected reference images">
            {referenceImages.map((ref, i) => <figure key={i} className="animated-reference">
              <img src={`data:${ref.mime};base64,${ref.base64}`} alt={`Resized reference: ${ref.label}`} />
              <figcaption title={ref.label}>{ref.label}</figcaption>
              <Btn small disabled={working || preparingImages} onClick={() => setReferenceImages((v) => v.filter((_, n) => n !== i))}>Remove reference {i + 1}</Btn>
            </figure>)}
          </div>}
          <Field label="Layered artwork passes" hint="Applies to this scene’s new artwork runs while this panel is open. It does not change the project, regular stills, or motion." wide>
            <select value={artworkStrategy} disabled={working} onChange={(e) => setArtworkStrategy(e.target.value as typeof artworkStrategy)}>
              <option value="inherit">Use Script default ({(projectStrategy ?? DEFAULT_ANIMATED_SVG.strategy) === 'single-pass' ? 'Single pass' : 'Multi-pass'})</option>
              <option value="single-pass">Single pass (one drawing call)</option>
              <option value="multi-pass">Multi-pass (planning and enabled review passes)</option>
            </select>
          </Field>
          {artworkStrategy === 'single-pass' && <p className="hint">Skips optional planning, AI review and automatic refinements. Adding reference images can still require a separate analysis call.</p>}
          <label className="row gap small"><input type="checkbox" checked={reviewPreview} disabled={working}
            onChange={(e) => setReviewPreview(e.target.checked)} /> Allow the model to review rendered previews (optional; compatible vision model required)</label>
          </div>
          </div>
          {reusable.some((i) => data.data?.[i]?.layers?.length) && <details className="stack animated-reuse">
            <summary>Keep one approved artwork layer during generation</summary>
            <div className="form">
              <Field label="Source scene"><select value={reuseSource} disabled={working} onChange={(e) => {
                setReuseSource(e.target.value); setReuseGroup(''); setReuseTarget('');
              }}>
                <option value="">No locked layer</option>
                {reusable.filter((i) => data.data?.[i]?.layers?.length).map((i) => <option key={i} value={i}>Scene {i + 1}</option>)}
              </select></Field>
              {reuseSource && <>
                <Field label="Approved group"><select value={reuseGroup} disabled={working} onChange={(e) => { setReuseGroup(e.target.value); setReuseTarget(e.target.value); }}>
                  <option value="">Choose a group</option>{reuseGroupIds.map((id) => <option key={id}>{id}</option>)}
                </select></Field>
                <Field label="Layer ID in the new scene"><input value={reuseTarget} disabled={working} onChange={(e) => setReuseTarget(e.target.value)}
                  maxLength={80} pattern="[A-Za-z_][A-Za-z0-9_.:\-]{0,79}" placeholder="e.g. lantern_traveler" /></Field>
              </>}
            </div>
            {reuseSource && !reuseReady && <p className="hint">Choose a source group and a receiving ID. Start the ID with a letter or underscore, then use letters, digits, dots, colons, hyphens, or underscores.</p>}
          </details>}
          <details className="stack animated-reuse">
            <summary>Keep an approved layer from the shared vector library</summary>
            {library.loading && !library.data && <Loading what="Loading approved vector layers" />}
            {library.error && <div className="notice warn">Could not load the vector library. <Btn small onClick={library.reload}>Retry</Btn></div>}
            {!library.loading && !library.error && libraryEntries.length === 0 && <p className="hint">No approved layers saved. Save artwork from this menu’s Layers section after approval.</p>}
            {libraryEntries.length > 0 && <div className="form">
              <Field label="Library asset"><select value={libraryId} disabled={working} onChange={(e) => {
                const id = e.target.value;
                setLibraryId(id);
                setLibraryTarget(libraryEntries.find((entry) => entry.id === id)?.groupId ?? '');
              }}>
                <option value="">No library layer</option>
                {libraryEntries.map((entry) => <option key={entry.id} value={entry.id}>{entry.name} · {VECTOR_KINDS[entry.kind] ?? entry.kind}{entry.hasRig ? ' · rigged' : ''}</option>)}
              </select></Field>
              {libraryId && <Field label="Library layer ID in the new scene"><input value={libraryTarget} disabled={working}
                onChange={(e) => setLibraryTarget(e.target.value)} maxLength={80} placeholder="e.g. lantern_traveler" /></Field>}
            </div>}
            {libraryId && !libraryReady && <p className="hint">Use a valid receiving group ID distinct from any scene-layer reuse ID.</p>}
            {libraryEntries.some(entry=>entry.id===libraryId&&entry.hasRig) && record && <>
              <p className="hint">Enter an existing group ID to replace it with this character and its rig. Other layers stay in place. Review the new artwork before generating motion.</p>
              <Btn disabled={working || !layerIds.includes(libraryTarget.trim())} onClick={async()=>{
                if(!await ask({ title: 'Place this character?', confirm: 'Place', message: 'Place this rigged character in a new artwork draft? The current revision stays in history.' }))return;
                await mutate('library/place-character',{libraryId,targetId:libraryTarget.trim()});
                push('ok','Character and rig placed in a new artwork draft.');
              }}>Place rigged character without AI</Btn>
            </>}
          </details>
          <div className="row gap wrap animated-primary-actions">
            <Btn kind="primary" disabled={!provider.data?.active || !prompt.trim() || !reuseReady || !libraryReady || working || preparingImages || !!data.error || (data.loading && !data.data)}
              onClick={() => generateScene('artwork')}><AiIcon /> Generate layered artwork</Btn>
            <label className="small row gap" title="Broken drawing markup is first repaired locally without asking the AI. Only if that fails, tick this to let the AI try once more (one extra request)."><input type="checkbox" checked={allowAiRepair} onChange={e => setAllowAiRepair(e.target.checked)} /> Allow one AI repair if the drawing can't be fixed locally</label>
            {hasApprovedStill && <Btn disabled={working} onClick={async () => {
              if (record && !await ask({ title: 'Start a new draft?', confirm: 'Start draft', message: 'Start a new layered draft from the approved still? The existing revision stays in history.' })) return;
              await mutate('from-still');
            }}>Copy approved still SVG</Btn>}
            <Btn disabled={working || !!data.error || (data.loading && !data.data)} onClick={() => setCustomSvg({ revision: record?.revision })}>Custom SVG…</Btn>
            <Btn disabled={working} onClick={beginEdit}>{record ? 'Edit or replace package…' : 'Import layered SVG + JSON…'}</Btn>
          </div>
          {provider.data && !provider.data.active && <p className="hint">Select Codex, Claude, Ollama, or another available provider in <a href="#/settings">Settings</a> to generate. Import is always available.</p>}
          {provider.data?.active && <p className="hint">Provider: {provider.data.active}{provider.data.selectedModel ? ` · ${provider.data.selectedModel}` : ''}</p>}
          {reusable.length > 0 && <div className="row gap wrap">
            <Field label="Reuse approved artwork and motion"><select value={reuseIndex} onChange={(e) => setReuseIndex(e.target.value)}>
              <option value="">Choose a previous scene</option>{reusable.map((i) => <option key={i} value={i}>Scene {i + 1}</option>)}
            </select></Field>
            <Btn disabled={!reuseIndex || working} onClick={async () => {
              if (record && !await ask({ title: 'Replace this scene?', confirm: 'Replace', message: 'Replace this scene’s package with a draft copy of the selected scene?' })) return;
              await mutate('reuse', { fromIndex: Number(reuseIndex) });
              setReuseIndex('');
              setTab('animation');
              push('ok', 'Copied as a new draft. Review and adjust its timing before approval.');
            }}>Copy previous scene</Btn>
          </div>}
          {exactPrompt('artwork')}
          {record?.passes && record.passes.length > 0 && <details><summary>Generation passes ({record.passes.length})</summary><pre>{JSON.stringify(record.passes, null, 2)}</pre></details>}
        </>}
        {tab === 'animation' && <>
          <div className="animated-motion-grid shape-motion-overview">
          <div className="animated-motion-preview">
          <div className="animated-preview-heading"><span>Motion preview</span><div className="row gap"><Pill>{time.toFixed(2)} / {duration.toFixed(2)} s</Pill>{record?.animation && previewFrame?.revision === revision && <Btn small onClick={() => setMotionLightbox(true)}>Enlarge</Btn>}</div></div>
          {record?.animation && previewFrame && previewFrame.revision === revision && <button type="button" className="animated-motion-zoom" onClick={() => setMotionLightbox(true)} aria-label="Open animation preview enlarged" title="Open enlarged preview"><img className="animated-preview" src={previewFrame.src} alt={`Scene ${index + 1} at ${previewFrame.time.toFixed(2)} seconds`} /></button>}
          {record?.animation && previewFrame?.revision !== revision && !previewError && <div className="animated-preview-loading" role="status">Loading preview frame…</div>}
          {record?.animation && previewError && <div className="notice warn">This frame could not be previewed. <Btn small onClick={() => { setPreviewError(false); setPreviewAttempt((x) => x + 1); }}>Retry frame</Btn></div>}
          {record?.animation ? <div className="animated-playback"><Btn small disabled={previewError || maxTime <= 0} onClick={() => {
            if (playing) setPlaying(false);
            else { if (time >= maxTime - 0.02) setTime(0); setPlaying(true); }
          }}><Icon name={playing ? 'pause' : 'play'} small /> {playing ? 'Pause' : 'Play'}</Btn>
            <Btn small disabled={maxTime <= 0} onClick={() => { setPlaying(false); setPreviewError(false); setTime(0); }}>Restart</Btn>
            <Field label={`Preview playhead · ${time.toFixed(2)} s`} wide><input type="range" aria-label="Preview playhead in seconds" min={0} max={maxTime} step={0.02} value={time} onChange={(e) => { setPlaying(false); setPreviewError(false); setTime(Number(e.target.value)); }} /></Field>
          </div> : <p className="animated-empty-preview">Generate or import motion to preview this scene.</p>}
          </div>
          <section className="animated-motion-direction shape-motion-actions" aria-label="Motion actions">
          {record?.animation ? <>
            <header><h4>Review motion</h4>
              <p>{record.state === 'draft' ? 'Play or scrub the preview, then approve when the motion is ready.' : 'This motion is approved. Edits create a new draft for review.'}</p>
              <span className="small muted">{tracks.length} motion track{tracks.length === 1 ? '' : 's'} · {duration.toFixed(2)} s</span>
            </header>
          {record?.state === 'draft' && record.animation && <Btn kind="primary" disabled={working || previewError || previewedRevision !== revision} onClick={() => mutate('approve')}>Approve previewed animation</Btn>}
            {record.state === 'draft' && previewedRevision !== revision && <p className="hint">Approval unlocks when the preview loads.</p>}
            {record.animation && tracks.length > 0 && <div className="shape-motion-quick">
              <h5>Make motion more visible</h5>
              <p className="hint">Pick up to six moving layers. This uses the local animation engine, not AI.</p>
              <Field label="Motion visibility" hint="Rig limits may cap the increase.">
                <select value={motionVisibility} disabled={working} onChange={e => setMotionVisibility(Number(e.target.value))}>
                  <option value="1.5">Clearer · 1.5×</option>
                  <option value="2">Bold · 2×</option>
                  <option value="4">Very bold · 4×</option>
                  <option value="5">Extreme · 5×</option>
                  <option value="6">Maximum · 6×</option>
                </select>
              </Field>
              <div className="shape-motion-targets" role="group" aria-label="Moving layers">
                {[...new Set(tracks.map(t => String(t.target)))].map(id => <label className="shape-motion-target" key={id}>
                  <input type="checkbox" checked={motionTargets.includes(id)} disabled={working || (!motionTargets.includes(id) && motionTargets.length >= 6)}
                    onChange={e => setMotionTargets(old => e.target.checked ? [...old,id] : old.filter(x => x !== id))}/><code>{id}</code>
                </label>)}
              </div>
              <div className="row gap wrap">
                <Btn disabled={working || motionEditBusy || !motionTargets.length} onClick={() => localMotion({ operation:'amplify', targets:motionTargets, multiplier:motionVisibility })}>Apply strength</Btn>
                {canUndoMotionRefinement && <Btn disabled={working || motionEditBusy} title="Restore the previous motion as a draft" onClick={async () => {
                  if (!previousMotion || !await ask({ title: 'Undo motion change?', confirm: 'Undo', message: 'Undo the latest motion change? This restores the previous motion as a new draft and keeps the artwork unchanged.' })) return;
                  await localMotion({ operation:'undo', sourceRevision:previousMotion.revision });
                }}>Undo latest</Btn>}
                {previousMotion?.hasAnimation && <Btn kind="ghost" onClick={() => setCompareMode(!compareMode)} aria-pressed={compareMode}>{compareMode ? 'Hide before / after' : 'Compare with previous'}</Btn>}
              </div>
              {compareMode && previousMotion?.hasAnimation && (
                <div className="row gap wrap" aria-label="Before and after" style={{ alignItems: 'flex-start' }}>
                  {[['Before (previous revision)', previousMotion.revision], ['After (this draft)', revision ?? '']].map(([label, rev]) => (
                    <figure key={label} style={{ margin: 0 }}>
                      <img className="animated-preview" alt={`${label} at ${previewTime.toFixed(1)} seconds`} style={{ maxWidth: 220 }} src={url(`${path}/preview?revision=${encodeURIComponent(rev)}&time=${previewTime}`)} />
                      <figcaption className="muted small">{label} · {previewTime.toFixed(1)}s</figcaption>
                    </figure>
                  ))}
                  <p className="muted small grow">Both show the same moment. Move the preview time above to compare other moments. Nothing here changes either revision.</p>
                </div>
              )}
            </div>}
          </> : record?.artworkApproved ? <>
            <header><h4>Create motion</h4><p>Describe how the scene should move. Generation uses the approved artwork without redrawing it.</p></header>
            {motionRequest}
          </> : <header><h4>Approve the artwork first</h4><p>Finish the layered artwork before generating motion for this scene.</p></header>}
          </section>
          </div>
          {record?.animation && <section className="motion-editor-timeline" aria-label="Motion Editor timeline">
            <MotionLanes path={path} revision={record.revision} busy={working || motionEditBusy} playhead={time}
              onSeek={seconds => { setPlaying(false); setPreviewError(false); setTime(Math.max(0, Math.min(maxTime, seconds))); }}
              onRetime={seconds => localMotion({operation:'retime',duration:seconds})}
              onMoveKey={(trackId, keyIndex, time) => localMotion({operation:'keyframe',trackId,keyIndex,time})} />
          </section>}
          {record && <section className="shape-motion-toolbox" aria-label="Motion tools">
          <header><h4>Motion tools</h4><p>Open a section when you need it.</p></header>
          {record.animation && <>
          <MotionToolGroup title="Advanced keyframes" summary="Edit exact keyframe values and easing">
            
          {tracks.length > 0 && <details className="stack"><summary>Edit individual keyframes</summary>
            {tracks.map((track,idx)=><div key={String(track.id ?? idx)} className="row gap wrap">
              <code>{String(track.target)} · {String(track.property)}</code>
              {Array.isArray(track.keys) && (track.keys as {time:number; value:unknown; ease?:string}[]).map((key,i)=><span key={i} className="row gap">
                <button type="button" className="chip" title={`Preview at ${key.time.toFixed(2)} seconds`} onClick={() => { setPlaying(false); setPreviewError(false); setTime(key.time); }}>{key.time.toFixed(2)}s</button>
                {record?.artworkApproved && typeof track.id === 'string' && ['translate','rotate','scale','opacity'].includes(String(track.property)) && !/^(walk|ik)-v1-/.test(track.id) &&
                  <Btn small disabled={working || motionEditBusy} onClick={() => setKeyEdit({revision:record.revision,trackId:String(track.id),keyIndex:i,time:String(key.time),value:JSON.stringify(key.value),ease:key.ease ?? ''})}>Edit</Btn>}
              </span>)}
            </div>)}
          </details>}
          </MotionToolGroup>
          </>}
          {record.artworkApproved && record.animation && <>
          <MotionToolGroup title="Advanced corrections" summary="Fine-tune local motion or opt in to AI">
            {tracks.length > 0 && <MotionCorrectionPanel key={revision} path={path} revision={String(revision)} duration={duration} layers={layerIds} topLayers={topLayers}
                targets={motionTargets} setTargets={setMotionTargets} mode={correctionMode} setMode={setCorrectionMode} brief={motionBrief} setBrief={setMotionBrief}
                working={working||motionEditBusy} aiAvailable={!!provider.data?.active} onAI={()=>generateScene('refine-motion')} onApplied={()=>{data.reload();history.reload();}}
                onUndo={canUndoMotionRefinement?async()=>{if(previousMotion&&await ask({ title: 'Restore previous motion?', confirm: 'Restore', message: 'Restore the previous motion as a new draft?' }))await localMotion({operation:'undo',sourceRevision:previousMotion.revision});}:undefined}/>}
            <details className="stack"><summary>AI correction from a written instruction</summary>
            {record.artworkApproved && record.animation && <div className="row gap wrap" role="radiogroup" aria-label="Motion correction mode">
              <b className="small">Motion correction mode</b>
              <label className="small row gap"><input type="radio" name={`fixmode-${index}`} checked={fixMode === 'engine'} onChange={() => setFixMode('engine')} /> Animation Engine (default: local rules, no AI requests)</label>
              <label className="small row gap"><input type="radio" name={`fixmode-${index}`} checked={fixMode === 'ai'} onChange={() => setFixMode('ai')} /> AI Assisted (opt-in: sends a request to the selected provider)</label>
            </div>}
            {record.artworkApproved && record.animation && fixMode === 'ai' && <div className="stack" aria-label="Correct motion with AI">
              <label>Describe the change in your own words
                <textarea rows={2} maxLength={500} value={aiFix} placeholder="e.g. make the walk heavier, or have the wave come after he turns" onChange={e => setAiFix(e.target.value)} disabled={aiFixBusy} />
              </label>
              <div className="row gap wrap">
                <Btn small disabled={aiFixBusy || working || motionEditBusy || aiFix.trim().length < 4 || !provider.data?.active} onClick={correctWithAI}><AiIcon /> {aiFixBusy ? 'Working out the edits…' : 'Correct with AI…'}</Btn>
                <span className="muted small">{provider.data?.active ? 'The AI can only choose from the local edits above (strengthen, smooth, limit, retime, presets, one keyframe, procedural, physics); every one is checked against this artwork and rig, and if any fails nothing is saved.' : 'Choose an AI provider in Settings first.'}</span>
              </div>
            </div>}
            </details>
          </MotionToolGroup>
          </>}
          {record.artworkApproved && <>
          <MotionToolGroup title="Presets & reuse" summary="Add secondary movement, use the plan or transfer motion">
            <details className="stack"><summary>Reuse motion without replacing artwork</summary>
              <p className="hint">Transfer reusable track timing, opacity and transforms by role. Drawings, path geometry and source pivots are not copied.</p>
              {!!record.animation && record.state !== 'draft' && <>
                <Field label="Source roles (JSON object)" wide><textarea value={clipRoles} maxLength={5000} rows={2} onChange={e=>setClipRoles(e.target.value)} placeholder='{"lantern":"source_lantern"}'/></Field>
                <Btn disabled={working || !clipRoles.trim()} onClick={async () => {
                  const clip = await api.post(`${path}/motion-clip/export`, {revision,roles:parse(clipRoles,'Motion roles')});
                  setClipData(JSON.stringify(clip,null,2)); push('ok','Reusable motion JSON is ready to copy.');
                }}>Export reusable motion</Btn>
              </>}
              {!!record.animation && record.state !== 'draft' && <div className="row gap wrap">
                <Field label="Preset name"><input value={clipName} onChange={e=>setClipName(e.target.value)} maxLength={100}/></Field>
                <Btn disabled={working || !clipName.trim() || !clipRoles.trim()} onClick={async()=>{
                  await api.post(`${path}/motion-clip/save`,{revision,name:clipName,roles:parse(clipRoles,'Motion roles')});
                  savedMotion.reload();setClipName('');push('ok','Saved to the local motion library.');
                }}>Save reusable motion preset</Btn>
              </div>}
              {(savedMotion.data?.length ?? 0)>0 && <Field label="Load saved motion">
                <select value="" onChange={async e=>{
                  try{
                    const clip=await api.get(`/animated-motion-library/${encodeURIComponent(e.target.value)}`);
                    setClipData(JSON.stringify(clip,null,2));
                  }catch(err){fail(err);}
                }}><option value="" disabled>Choose a saved motion preset</option>{savedMotion.data?.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select>
              </Field>}
              <Field label="Reusable motion clip JSON" wide><textarea value={clipData} maxLength={240000} rows={3} onChange={e=>setClipData(e.target.value)}/></Field>
              {!!clipData && <CopyBtn label="Copy motion clip JSON" text={clipData}/>}
              <Field label="Destination bindings (JSON object)" wide><textarea value={clipBindings} maxLength={8000} rows={2} onChange={e=>setClipBindings(e.target.value)} placeholder='{"lantern":{"target":"new_lantern","pivot":[100,150]}}'/></Field>
              <Btn disabled={working || !clipData.trim() || !clipBindings.trim()} onClick={async () => {
                if(!await ask({ title: 'Use this motion?', confirm: 'Use motion', message: 'Bind this reusable motion as a new draft? The current artwork remains unchanged.' }))return;
                await api.post(`${path}/motion-clip/bind`,{revision,clip:parse(clipData,'Reusable motion'),bindings:parse(clipBindings,'Destination bindings')});
                data.reload();push('ok','Motion bound without changing the artwork. Review the new draft.');
              }}>Bind motion to this artwork</Btn>
            </details>
            <details className="stack">
              <summary>Add local secondary motion</summary>
              <Field label="Preset" hint={motionPreset === 'parallax' ? 'Select top-level groups back to front. Leave extra artwork beyond the edges of the frame.' : 'Use layers such as leaves, fabric, or props. Sway, breathing and blinking need a rig joint for their pivot.'}>
                <select value={motionPreset} onChange={e => { setMotionPreset(e.target.value); setPresetTargets([]); }}>
                  <option value="float">Gentle float</option>
                  <option value="sway">Rigged sway</option>
                  <option value="parallax">Sideways parallax</option>
                  <option value="breathing">Breathing (rig joint)</option>
                  <option value="blink">Blinking (rig joint)</option>
                </select>
              </Field>
              <div className="row gap wrap">
                {(motionPreset === 'parallax' ? topLayers : layerIds).slice(0,120).map(id => {
                  const order = presetTargets.indexOf(id);
                  return <label key={id} className="row gap small"><input type="checkbox" checked={order >= 0}
                    disabled={working || motionEditBusy || (order < 0 && presetTargets.length >= 6)}
                    onChange={() => setPresetTargets(old => order >= 0 ? old.filter(item => item !== id) : [...old,id])} />
                    <code>{id}</code>{motionPreset === 'parallax' && order >= 0 && <span>{order + 1}</span>}
                  </label>;
                })}
              </div>
              <Btn disabled={working || motionEditBusy || presetTargets.length < (motionPreset === 'parallax' ? 2 : 1)}
                onClick={() => localMotion({operation:'preset',preset:motionPreset,targets:presetTargets})}>Apply preset</Btn>
            </details>
            {record.artworkApproved && <ProceduralMotion onSavePreset={savePreset} layerIds={layerIds} joints={((record.rig as { joints?: { id: string; target: string; pivot: [number, number] }[] } | undefined)?.joints) ?? []} busy={working || motionEditBusy} onApply={edit => localMotion(edit)} />}
            {record.artworkApproved && (presets.data?.length ?? 0) > 0 && <div className="row gap wrap" aria-label="Preset library">
              <label className="small">Preset library
                <select value={presetId} onChange={e => setPresetId(e.target.value)} aria-label="Saved motion preset">
                  <option value="">Choose a saved preset…</option>
                  {presets.data!.map(p => <option key={p.id} value={p.id}>{p.name} ({p.kind})</option>)}
                </select>
              </label>
              <Btn small kind="primary" disabled={!presetId || working || motionEditBusy} onClick={() => { const p = presets.data!.find(x => x.id === presetId); if (p) localMotion(p.edit); }}>Apply preset</Btn>
              <Btn small kind="danger" disabled={!presetId} onClick={async () => { if (!await ask({ title: 'Delete preset?', confirm: 'Delete', danger: true, message: 'Delete this preset from the library? Scenes it was applied to keep their motion.' })) return; try { await api.del(`/motion-presets/${presetId}`); setPresetId(''); presets.reload(); } catch (e) { fail(e); } }}>Delete</Btn>
              <span className="muted small">Applying runs the normal motion editor on this artwork, so a preset that names groups this scene does not have is refused with a reason.</span>
            </div>}
            {record.artworkApproved && <div className="stack" aria-label="Motion from the plan">
              <div className="row gap wrap">
                <Btn small onClick={async () => { try { setPlanMotion(await api.get(`${path}/plan-motion`)); } catch (e) { fail(e); } }}>Suggest motion from the plan</Btn>
                {planMotion && (!!planMotion.environment || !!planMotion.camera) && <Btn small kind="primary" disabled={working || motionEditBusy} onClick={() => localMotion({ operation: 'procedural', ...(planMotion.environment ? { environment: planMotion.environment } : {}), ...(planMotion.camera ? { camera: planMotion.camera } : {}) })}>Apply the suggestion</Btn>}
                {planMotion && !!planMotion.characters?.length && <Btn small kind="primary" disabled={working || motionEditBusy} onClick={() => localMotion({ operation: 'characters', characters: planMotion.characters })} title="Characters approach, reach or pass, as the plan's interactions say">Apply character interactions</Btn>}
                <span className="muted small">Matches the plan's environment motion, wind and depth layers to this artwork's named groups. Fixed rules, no AI; applying makes a new draft revision.</span>
              </div>
              <div className="row gap wrap">
                <Btn small onClick={async () => { try { setRigMap((await api.get<{ actions: any[] }>(`${path}/action-rig-map`)).actions); } catch (e) { fail(e); } }} title="Report which rig joints the plan's actions involve. Nothing is generated.">Match plan actions to the rig</Btn>
              </div>
              {rigMap && <ul className="te-findings" aria-label="Plan actions and rig joints">
                {rigMap.length === 0 && <li><span className="grow">The plan has no timed actions for this scene.</span></li>}
                {rigMap.map((a, i) => <li key={i}><Pill tone={a.joints.length ? 'good' : 'neutral'}>{a.joints.length ? a.joints.join(', ') : 'no joint'}</Pill><span className="grow">{a.actor}: {a.text}{a.start !== undefined ? ` (${a.start}s${a.end !== undefined ? `–${a.end}s` : ''})` : ''}{a.note ? ` — ${a.note}` : ''}</span></li>)}
              </ul>}
              <div className="row gap wrap">
                <Btn small onClick={async () => { try { setSecondary(await api.get(`${path}/secondary-motion`)); } catch (e) { fail(e); } }}>Suggest hair and cloth follow-through</Btn>
                {secondary && secondary.physics.length > 0 && <Btn small kind="primary" disabled={working || motionEditBusy} onClick={() => localMotion({ operation: 'physics', physics: secondary.physics })}>Apply follow-through</Btn>}
              </div>
              {secondary && <ul className="te-findings">
                {secondary.applied.map(t => <li key={'s' + t}><Pill tone="good">will add</Pill><span className="grow">{t}</span></li>)}
                {secondary.skipped.map(t => <li key={'k' + t}><Pill tone="neutral">skipped</Pill><span className="grow">{t}</span></li>)}
                {!secondary.applied.length && !secondary.skipped.length && <li><span className="grow">No hair or cloth parts were found by name (hair, cape, scarf, skirt, tail...).</span></li>}
              </ul>}
              {planMotion && <ul className="te-findings">
                {planMotion.applied.map(t => <li key={'a' + t}><Pill tone="good">will add</Pill><span className="grow">{t}</span></li>)}
                {planMotion.needs_pivot.map(n => <li key={'p' + n.target}><Pill tone="warn">needs you</Pill><span className="grow">{n.why}</span></li>)}
                {planMotion.unmatched.map(t => <li key={'u' + t}><Pill tone="neutral">skipped</Pill><span className="grow">{t}</span></li>)}
                {!planMotion.applied.length && !planMotion.needs_pivot.length && !planMotion.unmatched.length && <li><span className="grow">The plan has nothing for this scene to suggest.</span></li>}
              </ul>}
            </div>}
          </MotionToolGroup>
          </>}
          {record.artworkApproved && <>
          <MotionToolGroup title="Checks" summary="Review rig coverage, framing and saved motion">
            {record.artworkApproved && <div className="stack" aria-label="Rig coverage">
              <div className="row gap wrap">
                <Btn small onClick={async () => { try { setCoverage(await api.get(`${path}/rig-coverage`)); } catch (e) { fail(e); } }}>Check rig against the plan</Btn>
                {coverage && <Pill tone={coverage.planned === 0 ? 'neutral' : coverage.passed ? (coverage.findings.some(f => f.severity === 'warn') ? 'warn' : 'good') : 'bad'}>{coverage.planned === 0 ? 'No joints planned' : `${coverage.matched} of ${coverage.planned} planned joints in the rig`}</Pill>}
                <span className="muted small">Compares the rig's joints, parents, pivots and angle limits with the joints Animation Direction planned for this scene.</span>
              </div>
              {coverage && <ul className="te-findings">{coverage.findings.map(f => <li key={f.id}><Pill tone={f.severity === 'error' ? 'bad' : f.severity === 'warn' ? 'warn' : 'info'}>{f.severity}</Pill><span className="grow">{f.message}</span></li>)}</ul>}
            </div>}
            {record.animation && <div className="stack" aria-label="Camera framing">
              <div className="row gap wrap">
                <Btn small disabled={framingBusy || working} onClick={async () => { setFramingBusy(true); try { setFraming(await api.get(`${path}/camera-framing`)); } catch (e) { fail(e); } finally { setFramingBusy(false); } }}>{framingBusy ? 'Checking…' : 'Check camera framing'}</Btn>
                <span className="muted small">Follows the subject (the rig's hips) through the clip and checks the scene's camera keeps it in frame. Nothing is changed unless you apply the suggestion.</span>
              </div>
              {framing && <div className="stack">
                <div className="row gap wrap"><Pill tone={framing.current.report.passed ? (framing.current.report.findings.length ? 'warn' : 'good') : 'bad'}>Current camera ({framing.current.camera.movement}): {framing.current.report.passed ? (framing.current.report.findings.length ? 'close to the edge' : 'keeps the subject framed') : 'loses the subject'}</Pill></div>
                <ul className="te-findings">{framing.current.report.findings.map(f => <li key={f.id}><Pill tone={f.severity === 'error' ? 'bad' : 'warn'}>{f.severity}</Pill><span className="grow">{f.message}</span></li>)}</ul>
                {(!framing.current.report.passed || framing.current.report.findings.length > 0) && framing.suggested.report.passed && <div className="notice row gap wrap">
                  <span className="grow">A tracking camera that follows the subject keeps it framed (closest to an edge: {Math.round(framing.suggested.report.worst_margin * 100)}% of the window).</span>
                  <Btn small kind="primary" onClick={async () => {
                    try {
                      const doc = await api.get<{ content: { scenes: { camera?: unknown }[] } }>(`/artifacts/${artifactId}`);
                      doc.content.scenes[index].camera = framing.suggested.camera;
                      await saveArtifact(artifactId, doc.content);
                      push('ok', 'Tracking camera applied to this scene');
                      setFraming(null);
                    } catch (e) { fail(e); }
                  }}>Use this camera</Btn>
                </div>}
              </div>}
            </div>}
            {record.animation && <div className="stack" aria-label="Motion inspection">
              <div className="row gap wrap">
                <Btn small disabled={inspecting || working} onClick={async () => { setInspecting(true); try { setInspection(await api.get(`${path}/inspect-motion`)); } catch (e) { fail(e); } finally { setInspecting(false); } }}>{inspecting ? 'Inspecting…' : 'Inspect motion'}</Btn>
                {inspection && <Pill tone={inspection.passed ? (inspection.findings.some(f => f.severity === 'warn') ? 'warn' : 'good') : 'bad'}>{inspection.passed ? (inspection.findings.some(f => f.severity === 'warn') ? 'Passed with notes' : 'Passed') : 'Problems found'}</Pill>}
                <span className="muted small">Measures the saved motion locally: feet sliding, balance, snaps and shaking, how visible the motion is, parts passing through each other, joint limits, and whether it loops. Nothing is changed until you choose a fix.</span>
              </div>
              {inspection && <ul className="te-findings">
                {inspection.findings.map(f => <li key={f.id}><Pill tone={f.severity === 'error' ? 'bad' : f.severity === 'warn' ? 'warn' : 'info'}>{f.severity}</Pill><span className="grow">{f.message}</span>{f.fix && <Btn small disabled={working || motionEditBusy} title="Saves a new draft revision; the earlier one stays and Undo works" onClick={async () => { await localMotion({ operation: f.fix!.operation, targets: f.fix!.targets }); setInspection(null); }}>{f.fix.label}</Btn>}</li>)}
                {!inspection.findings.length && <li className="muted small">{inspection.feet.length ? `${inspection.sampled} frames checked: feet hold their ground (largest slip ${inspection.max_slip_px} px) and the weight stays supported.` : 'No problems found.'}</li>}
              </ul>}
            </div>}
          </MotionToolGroup>
          </>}
          {record.artworkApproved && record.animation && <>
          <MotionToolGroup title="Generate replacement motion" summary="Change the direction or add dialogue cues">
            {motionRequest}
          </MotionToolGroup>
          </>}
          <MotionToolGroup title="Artwork & JSON" summary="Local artwork edits and manual animation data">
            {record && <details className="stack" aria-label="Edit artwork locally">
              <summary>Edit artwork locally (no AI)</summary>
              <div className="row gap wrap">
                <label className="small">Edit <select aria-label="Artwork edit" value={artEdit.op} onChange={e => setArtEdit({ ...artEdit, op: e.target.value })}><option value="replace-colour">Replace a colour</option><option value="optimize">Make the file smaller</option><option value="transform-layer">Move or scale a layer</option></select></label>
                {artEdit.op === 'replace-colour' && <>
                  <label className="small">From <input aria-label="Colour to replace" placeholder="#3366cc" value={artEdit.from} onChange={e => setArtEdit({ ...artEdit, from: e.target.value })} style={{ width: 90 }} /></label>
                  <label className="small">To <input aria-label="New colour" placeholder="#112233" value={artEdit.to} onChange={e => setArtEdit({ ...artEdit, to: e.target.value })} style={{ width: 90 }} /></label>
                  <label className="small">Include near colours (0 to 0.3) <input aria-label="Colour tolerance" inputMode="decimal" value={artEdit.tolerance} onChange={e => setArtEdit({ ...artEdit, tolerance: e.target.value })} style={{ width: 60 }} /></label>
                </>}
                {artEdit.op === 'transform-layer' && <>
                  <label className="small">Layer <select aria-label="Layer to edit" value={artEdit.target} onChange={e => setArtEdit({ ...artEdit, target: e.target.value })}><option value="">Choose…</option>{layerIds.map(id => <option key={id}>{id}</option>)}</select></label>
                  <label className="small">Move x <input aria-label="Move horizontally" inputMode="decimal" value={artEdit.dx} onChange={e => setArtEdit({ ...artEdit, dx: e.target.value })} style={{ width: 60 }} /></label>
                  <label className="small">y <input aria-label="Move vertically" inputMode="decimal" value={artEdit.dy} onChange={e => setArtEdit({ ...artEdit, dy: e.target.value })} style={{ width: 60 }} /></label>
                  <label className="small">Scale <input aria-label="Scale" inputMode="decimal" value={artEdit.scale} onChange={e => setArtEdit({ ...artEdit, scale: e.target.value })} style={{ width: 60 }} /></label>
                </>}
                <Btn small kind="primary" disabled={artEditBusy || working || (artEdit.op === 'replace-colour' && (!artEdit.from || !artEdit.to)) || (artEdit.op === 'transform-layer' && !artEdit.target)} onClick={editArtwork}>Apply</Btn>
              </div>
              <span className="muted small">Plain rules, no AI request. The result is a new draft revision of the artwork (the old one stays in history) and must be approved again. A layer the motion moves cannot be moved or scaled here.</span>
            </details>}
          {record && <Btn disabled={working} onClick={beginEdit}>Edit animation JSON…</Btn>}
          </MotionToolGroup>
          </section>}
          {keyEdit && <Modal title="Edit motion keyframe" onClose={() => setKeyEdit(undefined)}>
            <div className="form">
              <Field label="Time in seconds"><input type="number" min={0} max={duration} step="any" value={keyEdit.time} onChange={e => setKeyEdit({ ...keyEdit,time:e.target.value })}/></Field>
              <Field label="Value" hint="Use a number or [x, y], matching the current keyframe."><input value={keyEdit.value} onChange={e => setKeyEdit({ ...keyEdit,value:e.target.value })}/></Field>
              <Field label="Easing"><select value={keyEdit.ease} onChange={e => setKeyEdit({ ...keyEdit,ease:e.target.value })}>
                {['','linear','smooth','easeIn','easeOut','step'].map(ease => <option key={ease} value={ease}>{ease || 'Default'}</option>)}
              </select></Field>
            </div>
            <Btn kind="primary" disabled={working || motionEditBusy || !keyEdit.time.trim() || !keyEdit.value.trim()} onClick={async () => {
              try { await localMotion({operation:'keyframe',revision:keyEdit.revision,trackId:keyEdit.trackId,keyIndex:keyEdit.keyIndex,time:Number(keyEdit.time),value:JSON.parse(keyEdit.value),ease:keyEdit.ease || null}); }
              catch (error) { fail(error); }
            }}>Save motion draft</Btn>
          </Modal>}
        </>}
        {tab === 'layers' && <>
          {layerIds.length ? <><h3>Artwork layers</h3><ul className="animated-layers">{layerIds.slice(0, 120).map((id) => <li key={id}><code>{id}</code></li>)}</ul>{layerIds.length > 120 && <p className="muted small">Showing the first 120 layers.</p>}</> : <p className="muted small">No named layers to show yet.</p>}
          {topLayers.length > 0 && <fieldset className="choices animated-refine">
            <legend>Refine selected artwork layers</legend>
            <p className="muted small">Choose up to {MAX_REFINEMENT_LAYERS} top-level groups for a targeted refinement. The result returns as a new draft for preview and approval.</p>
            <div className="row gap wrap">
              {topLayers.map((id) => {
                const checked = targetLayers.includes(id);
                return <label key={id} className="row gap small"><input type="checkbox" checked={checked}
                  disabled={working || (!checked && targetLayers.length >= MAX_REFINEMENT_LAYERS)}
                  onChange={() => setTargetLayers((old) => checked ? old.filter((layer) => layer !== id) : [...old, id])} /> <code>{id}</code></label>;
              })}
            </div>
            <Field label="Refinement feedback" wide><textarea value={refineFeedback} onChange={(e) => setRefineFeedback(e.target.value)} maxLength={3000}
              rows={3} placeholder="For example: improve the character's hand anatomy and make the cloth catch warm rim light." /></Field>
            <Btn disabled={!revision || !provider.data?.active || !targetLayers.length || !refineFeedback.trim() || working || preparingImages}
              onClick={() => generateScene('artwork', true)}><AiIcon /> Refine selected layers</Btn>
          </fieldset>}
          {history.data && history.data.length > 0 && <details className="stack">
            <summary>Revision history ({history.data.length})</summary>
            <ul>{history.data.map(item => <li key={item.revision}>
              <code>{item.revision.slice(0,8)}</code> · {item.state}{item.current ? ' · current' : ' '}
              {!item.current && <>
                <a className="btn btn-sm" href={url(`${path}/package/scene.svg?revision=${encodeURIComponent(item.revision)}`)} download={`scene-${item.revision.slice(0,8)}.svg`}>Download SVG</a>
                {!!item.hasVideo && <a className="btn btn-sm" href={url(`${path}/package/scene.mp4?revision=${encodeURIComponent(item.revision)}`)} download={`scene-${item.revision.slice(0,8)}.mp4`}>Download MP4</a>}
                <Btn small disabled={working} onClick={async () => {
                  if(await ask({ title: 'Restore this revision?', confirm: 'Restore', message: 'Restore this revision as a new draft for review?' })) await mutate('restore', {sourceRevision:item.revision});
                }}>Restore as draft</Btn>
              </>}
            </li>)}</ul>
          </details>}
          {tracks.length > 0 && <details><summary>Track timing and keyframes</summary><pre>{JSON.stringify(tracks, null, 2)}</pre></details>}
          {record?.rig && <details><summary>Character rig</summary><pre>{stringify(record.rig)}</pre></details>}
          {record?.scene && <details><summary>Scene and continuity metadata</summary><pre>{stringify(record.scene)}</pre></details>}
          {record && layerIds.length > 0 && <fieldset className="choices animated-library-save">
            <legend>Save approved artwork to Asset Library</legend>
            {record.state === 'draft' && !record.artworkApproved ? <p className="hint">Preview and approve the artwork before sharing a vector group across projects.</p> : <>
              <p className="muted small">This saves the artwork and linked definitions to the local vector library. Character groups also retain their approved joints. Motion tracks are saved separately.</p>
              <div className="form">
                <Field label="Artwork group for library"><select disabled={working} value={librarySourceGroup}
                  onChange={(e) => { setLibrarySourceGroup(e.target.value); if (!libraryName) setLibraryName(e.target.value.replace(/[_-]+/g, ' ')); }}>
                  <option value="">Select a named group</option>{layerIds.map((id) => <option key={id}>{id}</option>)}
                </select></Field>
                <Field label="Library name"><input disabled={working} value={libraryName} onChange={(e) => setLibraryName(e.target.value)} maxLength={80} /></Field>
                <Field label="Library category"><select disabled={working} value={libraryKind} onChange={(e) => setLibraryKind(e.target.value as VectorKind)}>
                  {Object.entries(VECTOR_KINDS).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                </select></Field>
              </div>
              <Btn disabled={working || !librarySourceGroup || !libraryName.trim()} onClick={saveLibraryGroup}>Copy approved group to library</Btn>
            </>}
          </fieldset>}
          {record && <details>
            <summary>Download scene package files</summary>
            <div className="row gap wrap" style={{ marginTop: '.5rem' }}>
              {partFiles.map((file) => <a key={file} className="btn btn-sm" href={packageUrl(file)} download={file}>{file}</a>)}
              <a className="btn btn-sm" href={previewUrl} download="preview.png">preview.png</a>
              {hasVideo && <a className="btn btn-sm" href={url(`${path}/video?revision=${encodeURIComponent(revision ?? '')}`)} download="scene.mp4">scene.mp4</a>}
            </div>
          </details>}
        </>}
        {tab === 'render' && <>
          <Field label="Rendering preset"><select value={preset} onChange={(e) => setPreset(e.target.value as keyof typeof PRESETS)}>{Object.entries(PRESETS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></Field>
          <p className="muted small">Higher resolutions take longer on CPU. The MP4 is rendered locally without executing SVG scripts.</p>
          {hasVideo && <video className="animated-preview" controls preload="metadata" src={url(`${path}/video?revision=${encodeURIComponent(revision ?? '')}`)} aria-label="Rendered scene video" />}
          <div className="row gap wrap">
            <Btn busy={working} kind="primary" disabled={!record || record.state === 'draft' || record.state === 'attached'} onClick={() => start('render', { preset })}>Render MP4</Btn>
            {hasVideo && <a className="btn" download={`scene-${index + 1}.mp4`} href={url(`${path}/video?revision=${encodeURIComponent(revision ?? '')}`)}>Download scene clip</a>}
            <Btn disabled={!hasVideo || !approvedStoryboard || record?.state === 'attached' || working} title={!approvedStoryboard ? 'Approve the storyboard first' : undefined} onClick={async () => {
              await mutate('attach');
              push('ok', 'Animated clip attached. Approve the visual in Visuals, then rebuild the composition timeline.');
            }}>Use in composition</Btn>
          </div>
          {!approvedStoryboard && <p className="hint">Approve the storyboard before attaching the clip to composition.</p>}
        </>}
        </div>
        {editing && <section className="stack animated-import" aria-label="Edit layered scene package">
          <h3>Layered scene package</h3>
          <p className="muted small">The artwork must be a standalone, inert SVG. Its named groups are animated by the JSON tracks, not by scripts embedded in the SVG.</p>
          <PackageField label="Layered SVG" value={svg} change={setSvg} accept=".svg,image/svg+xml" max={700_000} required />
          <PackageField label="Animation JSON (optional for artwork-only draft)" value={animation} change={setAnimation} accept=".json,application/json" max={250_000} />
          <PackageField label="Rig JSON (optional)" value={rig} change={setRig} accept=".json,application/json" max={100_000} />
          <PackageField label="Scene JSON (optional)" value={scene} change={setScene} accept=".json,application/json" max={100_000} />
          <div className="row gap"><Btn kind="primary" disabled={working || !svg.trim() || !animation.trim()} onClick={savePackage}>Save as draft</Btn><Btn kind="ghost" onClick={() => setEditing(false)}>Cancel editing</Btn></div>
        </section>}
        </div>
      </div>
      {customSvg && <CustomSvgModal scene={index + 1} disabled={working} onSave={saveCustomSvg} onClose={() => setCustomSvg(null)} />}
      {artworkLightbox && record && revision && <Modal title={`Layered artwork · Scene ${index + 1}`} wide onClose={() => setArtworkLightbox(false)}>
        <img className="animated-artwork-full" src={visibleArtworkPreviewUrl} alt={`Full size layered artwork for scene ${index + 1}`} onError={handleArtworkPreviewError} />
      </Modal>}
      {motionLightbox && record?.animation && <Modal title={`Motion preview · Scene ${index + 1}`} wide onClose={() => setMotionLightbox(false)}>
        <div className="animated-motion-lightbox" ref={motionLightboxRef}>
          {previewFrame && previewFrame.revision === revision
            ? <img className="animated-preview" src={previewFrame.src} alt={`Enlarged scene ${index + 1} at ${previewFrame.time.toFixed(2)} seconds`} />
            : <div className="animated-preview-loading" role="status">Loading preview frame…</div>}
          <div className="animated-playback">
            <Btn small disabled={previewError || maxTime <= 0} onClick={() => {
              if (playing) setPlaying(false);
              else { if (time >= maxTime - 0.02) setTime(0); setPlaying(true); }
            }}><Icon name={playing ? 'pause' : 'play'} small /> {playing ? 'Pause' : 'Play'}</Btn>
            <Field label={`Preview playhead · ${time.toFixed(2)} s`} wide><input type="range" aria-label="Enlarged preview playhead in seconds" min={0} max={maxTime} step={0.02} value={time} onChange={(e) => { setPlaying(false); setPreviewError(false); setTime(Number(e.target.value)); }} /></Field>
            <Btn small onClick={async () => {
              const dialog = motionLightboxRef.current?.closest<HTMLElement>('.modal');
              try {
                if (document.fullscreenElement) await document.exitFullscreen();
                else await dialog?.requestFullscreen();
              } catch (error) { fail(error); }
            }}>{motionFullscreen ? 'Exit full screen' : 'Full screen'}</Btn>
          </div>
        </div>
      </Modal>}
    </section>
  );
}
