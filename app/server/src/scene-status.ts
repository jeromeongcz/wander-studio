// Dependency facts about scenes: what each scene's visual was approved against (a recorded basis of content
// fingerprints), why it is stale now, and what changing an artifact would affect. Read-only except recordBasis, which
// runs when the person approves a scene visual. No AI and no provider settings are involved, so changing a provider
// or model never makes anything stale.
import { createHash } from 'node:crypto';
import { Engine, canonical } from './engine.ts';
import type { Artifact } from './engine.ts';
import { sceneFingerprints } from './studios/animation-direction.ts';
import type { AnimationDirectionContent } from './studios/animation-direction.ts';
import type { StoryboardContent } from './studios/storyboard.ts';

const hash = (v: unknown) => createHash('sha256').update(canonical(v)).digest('hex');

interface Basis { storyboard_fp: string; artwork_fp: string; motion_fp: string; anim_rig_fp: string | null; anim_motion_fp: string | null; audio_fp: string | null }
/** Where the saved animation's fingerprints come from (the animation service); optional so plain still projects need nothing. */
export interface AnimationSource { fingerprints(storyboardId: string, sceneId: string): { rig: string; motion: string } | null }

/** Only the parts of a storyboard scene that change the picture (not camera, transition or timing). */
function storyboardFp(engine: Engine, projectId: string, sceneId: string): string {
  const [sb] = engine.list(projectId, { kind: 'storyboard' });
  const c = sb ? (engine.getContent(sb.id) as StoryboardContent | null) : null;
  const s = c?.scenes?.find((x) => x.scene_id === sceneId);
  return hash(s ? { d: s.visual_description, t: s.asset_type, v: s.visual_style ?? null, l: s.look ?? null, seg: s.script_segment_id } : null);
}

/** The measured narration length of the scene in every language (to a twentieth of a second, so rounding noise is not a change). */
function audioFp(engine: Engine, sceneId: string): string | null {
  const rows = engine.db.prepare('SELECT lang_code, audio_seconds FROM scene_timing WHERE scene_id = ? ORDER BY lang_code').all(sceneId) as { lang_code: string; audio_seconds: number }[];
  // 'none' is a recorded fact (no narration was measured yet), different from an unrecorded basis (null)
  return rows.length ? hash(rows.map((r) => [r.lang_code, Math.round(r.audio_seconds * 20) / 20])) : 'none';
}

function currentBasis(engine: Engine, projectId: string, sceneId: string, animation?: AnimationSource): Basis {
  const [dir] = engine.list(projectId, { kind: 'animation_direction' });
  const content = dir ? (engine.getContent(dir.id) as AnimationDirectionContent | null) : null;
  const f = sceneFingerprints(content, sceneId);
  const [sb] = engine.list(projectId, { kind: 'storyboard' });
  const anim = animation && sb ? animation.fingerprints(sb.id, sceneId) : null;
  return { storyboard_fp: storyboardFp(engine, projectId, sceneId), artwork_fp: f.artwork, motion_fp: f.motion, anim_rig_fp: anim?.rig ?? null, anim_motion_fp: anim?.motion ?? null, audio_fp: audioFp(engine, sceneId) };
}

/** Remember what this scene visual is approved against. Called when the person approves it. */
export function recordBasis(engine: Engine, asset: Artifact, animation?: AnimationSource): void {
  if (asset.kind !== 'scene_asset' || !asset.scene_id) return;
  const b = currentBasis(engine, asset.project_id, asset.scene_id, animation);
  engine.db.prepare(`INSERT INTO scene_basis (artifact_id, scene_id, storyboard_fp, artwork_fp, motion_fp, anim_rig_fp, anim_motion_fp, audio_fp, version_id, recorded_at) VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(artifact_id) DO UPDATE SET storyboard_fp = excluded.storyboard_fp, artwork_fp = excluded.artwork_fp, motion_fp = excluded.motion_fp, anim_rig_fp = excluded.anim_rig_fp, anim_motion_fp = excluded.anim_motion_fp, audio_fp = excluded.audio_fp, version_id = excluded.version_id, recorded_at = excluded.recorded_at`)
    .run(asset.id, asset.scene_id, b.storyboard_fp, b.artwork_fp, b.motion_fp, b.anim_rig_fp, b.anim_motion_fp, b.audio_fp, asset.current_version_id, new Date().toISOString());
}

/** Projects from before basis tracking: approved scene visuals keep their approval; their basis is today's plan. Idempotent. */
export function backfillSceneBasis(engine: Engine, animation?: AnimationSource): number {
  const rows = engine.db.prepare(`SELECT a.* FROM artifacts a WHERE a.kind = 'scene_asset' AND a.scene_id IS NOT NULL AND a.state IN ('approved','awaiting_review')
    AND NOT EXISTS (SELECT 1 FROM scene_basis b WHERE b.artifact_id = a.id)`).all() as unknown as Artifact[];
  for (const a of rows) recordBasis(engine, a, animation);
  // approvals recorded before the animation and audio fingerprints existed: today's state becomes their basis, once
  const old = engine.db.prepare(`SELECT a.* FROM artifacts a JOIN scene_basis b ON b.artifact_id = a.id WHERE a.kind = 'scene_asset' AND b.anim_rig_fp IS NULL AND b.anim_motion_fp IS NULL AND b.audio_fp IS NULL`).all() as unknown as Artifact[];
  for (const a of old) {
    const now = currentBasis(engine, a.project_id, a.scene_id!, animation);
    if (now.anim_rig_fp || now.anim_motion_fp || now.audio_fp !== 'none') engine.db.prepare('UPDATE scene_basis SET anim_rig_fp = ?, anim_motion_fp = ?, audio_fp = ? WHERE artifact_id = ?').run(now.anim_rig_fp, now.anim_motion_fp, now.audio_fp === 'none' ? null : now.audio_fp, a.id); // an approval from before these existed has no recorded 'no narration' fact
  }
  return rows.length;
}

export interface SceneStatus {
  scene_id: string;
  index: number;
  title: string;
  asset_artifact_id: string | null;
  state: string;
  direction: 'animated' | 'static' | 'unplanned';
  basis_recorded: boolean;
  /** Why the scene's visual no longer matches what it was approved against. Empty = in step with its plan. */
  stale: string[];
  /** True when only motion changed: the artwork can be kept. */
  artwork_kept: boolean;
}

export function sceneStatus(engine: Engine, projectId: string, animation?: AnimationSource): SceneStatus[] {
  const [sb] = engine.list(projectId, { kind: 'storyboard' });
  const c = sb ? (engine.getContent(sb.id) as StoryboardContent | null) : null;
  const [dirArt] = engine.list(projectId, { kind: 'animation_direction' });
  const dir = dirArt ? (engine.getContent(dirArt.id) as AnimationDirectionContent | null) : null;
  const assets = engine.list(projectId, { kind: 'scene_asset' });
  return (c?.scenes ?? []).flatMap((s, index) => {
    if (!s.scene_id) return [];
    const asset = assets.find((a) => a.scene_id === s.scene_id) ?? null;
    const planned = dir?.scenes?.find((x) => x.scene_id === s.scene_id);
    const row = asset ? (engine.db.prepare('SELECT * FROM scene_basis WHERE artifact_id = ?').get(asset.id) as Basis | undefined) : undefined;
    const now = currentBasis(engine, projectId, s.scene_id, animation);
    const stale: string[] = [];
    if (row) {
      if (row.storyboard_fp !== now.storyboard_fp) stale.push('The storyboard scene changed since this visual was approved');
      if (row.artwork_fp !== now.artwork_fp) stale.push('The planned characters, environment or objects changed');
      if (row.motion_fp !== now.motion_fp) stale.push('The planned motion changed');
      // only compared when it was recorded: a scene approved without these is not reported as stale for lacking them
      if (row.anim_rig_fp !== null && row.anim_rig_fp !== now.anim_rig_fp) stale.push('The rig changed since this scene was approved');
      if (row.anim_motion_fp !== null && row.anim_motion_fp !== now.anim_motion_fp) stale.push('The saved motion changed since this scene was approved');
      if (row.audio_fp === 'none' && now.audio_fp !== 'none') stale.push('Narration was recorded after this scene was approved; the motion may need retiming to it');
      else if (row.audio_fp !== null && row.audio_fp !== now.audio_fp) stale.push('The narration timing changed since this scene was approved; the motion may need retiming');
    }
    const artworkChanged = !!row && (row.storyboard_fp !== now.storyboard_fp || row.artwork_fp !== now.artwork_fp);
    return [{
      scene_id: s.scene_id, index, title: s.title, asset_artifact_id: asset?.id ?? null, state: asset?.state ?? 'not_started',
      direction: planned ? planned.mode : dir?.mode === 'static' ? 'static' : 'unplanned',
      basis_recorded: !!row, stale, artwork_kept: stale.length > 0 && !artworkChanged,
    } satisfies SceneStatus];
  });
}

export interface ImpactItem { id: string; label: string; kind: string; lang: string | null; format: string | null; scene_id: string | null; state: string; would_revoke: boolean }

/** Everything that depends on an artifact and what changing it would do to each (approved or in-review work is revoked). Read-only. */
export function artifactImpact(engine: Engine, id: string): ImpactItem[] {
  engine.get(id);
  return engine.downstream(id).map((d) => ({ id: d.id, label: d.label, kind: d.kind, lang: d.lang_code, format: d.format, scene_id: d.scene_id, state: d.state, would_revoke: d.state === 'approved' || d.state === 'awaiting_review' }))
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label));
}

export interface RenderFreshness { final_render_id: string; lang: string | null; format: string | null; state: string; built_from: string | null; composition_now: string | null; current: boolean; reason: string | null }

/** Whether each finished-video record still matches the composition it was built from (renders as dependency records, DEP-01). Read-only. */
export function renderFreshness(engine: Engine, projectId: string): RenderFreshness[] {
  const comps = engine.list(projectId, { kind: 'composition' });
  return engine.list(projectId, { kind: 'final_render' }).filter((f) => f.current_version_id).map((f) => {
    const content = engine.getContent(f.id) as { composition_version?: string } | null;
    const comp = comps.find((c) => c.lang_code === f.lang_code && c.format === f.format);
    const built = content?.composition_version ?? null;
    const now = comp?.current_version_id ?? null;
    const current = !!built && built === now && comp?.state !== 'needs_revision';
    return { final_render_id: f.id, lang: f.lang_code, format: f.format, state: f.state, built_from: built, composition_now: now, current,
      reason: current ? null : !comp ? 'The composition for this video no longer exists.' : comp.state === 'needs_revision' ? 'The composition needs revision (something it depends on changed), so this video is out of date.' : 'The composition was saved again after this video was rendered.' };
  });
}
