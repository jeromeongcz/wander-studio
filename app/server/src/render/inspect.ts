// Deterministic inspection of a built timeline: no AI, no rendering. Each finding names the track it is on, where it
// is (seconds) and, where one is safe, a targeted correction. Corrections never change approved work by themselves;
// the person applies them, and editing approved work still asks first.
import type { Timeline } from './timeline.ts';
import type { MixSpec } from '../audio/mix.ts';

export type FindingStage = 'storyboard' | 'visuals' | 'audio' | 'captions';
export type Finding = {
  id: string;
  severity: 'error' | 'warn' | 'info';
  track: 'scenes' | 'narration' | 'captions' | 'music' | 'sfx' | 'mix';
  scene_id?: string;
  at: number; // seconds on the timeline, for jumping the preview
  message: string;
  /** Where the problem is fixed: another step, or a corrected mix the person can apply. */
  fix?: { kind: 'stage'; stage: FindingStage; label: string } | { kind: 'mix'; label: string; mix: MixSpec };
};

export const LIMITS = { shortScene: 1, longScene: 12, narrationGainDb: 6, musicGainDb: -12, clipGap: 0.3 } as const;

export function inspectTimeline(t: Timeline): Finding[] {
  const out: Finding[] = [];
  const add = (f: Finding) => out.push(f);
  const mix: MixSpec = t.audio?.mix ?? {};
  let prevSha: string | null = null;

  t.scenes.forEach((s, i) => {
    const n = i + 1;
    if (!s.asset) add({ id: `no-asset:${s.scene_id}`, severity: 'error', track: 'scenes', scene_id: s.scene_id, at: s.start, message: `Scene ${n} has no approved visual.`, fix: { kind: 'stage', stage: 'visuals', label: 'Add its visual' } });
    if (s.duration < LIMITS.shortScene) add({ id: `short:${s.scene_id}`, severity: 'warn', track: 'scenes', scene_id: s.scene_id, at: s.start, message: `Scene ${n} is only ${s.duration.toFixed(1)}s; viewers may not register it.`, fix: { kind: 'stage', stage: 'storyboard', label: 'Adjust the scene' } });
    if (s.duration > LIMITS.longScene) add({ id: `long:${s.scene_id}`, severity: 'info', track: 'scenes', scene_id: s.scene_id, at: s.start, message: `Scene ${n} runs ${s.duration.toFixed(1)}s on one picture; consider splitting it.`, fix: { kind: 'stage', stage: 'storyboard', label: 'Split the scene' } });
    if (s.timing_source === 'estimate') add({ id: `estimate:${s.scene_id}`, severity: 'info', track: 'narration', scene_id: s.scene_id, at: s.start, message: `Scene ${n} timing is estimated; it is not measured from narration yet.`, fix: { kind: 'stage', stage: 'audio', label: 'Generate narration' } });
    const clip = s.asset?.animated?.duration_seconds;
    if (clip !== undefined && s.duration - clip > LIMITS.clipGap) add({ id: `clip-short:${s.scene_id}`, severity: 'warn', track: 'scenes', scene_id: s.scene_id, at: s.start, message: `Scene ${n}'s animation is ${clip.toFixed(1)}s but the scene runs ${s.duration.toFixed(1)}s; the last frame holds.`, fix: { kind: 'stage', stage: 'visuals', label: 'Extend the motion' } });
    if (s.asset && prevSha === s.asset.sha256) add({ id: `repeat:${s.scene_id}`, severity: 'info', track: 'scenes', scene_id: s.scene_id, at: s.start, message: `Scenes ${n - 1} and ${n} show the same picture back to back.` });
    prevSha = s.asset?.sha256 ?? null;
  });

  if (!t.captions?.enabled) add({ id: 'captions-off', severity: 'warn', track: 'captions', at: 0, message: 'Captions are switched off for this video.', fix: { kind: 'stage', stage: 'captions', label: 'Review captions' } });
  else {
    const words = t.captions.words ?? [];
    const late = words.find((w) => w.start > t.duration);
    if (late) add({ id: 'captions-late', severity: 'error', track: 'captions', at: Math.min(late.start, t.duration), message: `Captions run past the end of the video (from ${late.start.toFixed(1)}s).`, fix: { kind: 'stage', stage: 'captions', label: 'Re-align captions' } });
    if (!words.length) add({ id: 'captions-empty', severity: 'error', track: 'captions', at: 0, message: 'Captions are on but there are no caption words.', fix: { kind: 'stage', stage: 'captions', label: 'Align captions' } });
  }

  // ---- readability, pacing, transitions and platform guidance (QC-01); each is measured from the timeline itself ----
  if (t.captions?.enabled) {
    const st = t.captions.style;
    if (st && st.font_scale < 0.6) add({ id: 'captions-small', severity: 'warn', track: 'captions', at: 0, message: `Captions are set to ${Math.round(st.font_scale * 100)}% of the standard size, which is hard to read on a phone.`, fix: { kind: 'stage', stage: 'captions', label: 'Make captions larger' } });
    if (st && !st.pill?.enabled) {
      const lum = (hex: string) => { const n = /^#?([0-9a-f]{6})$/i.exec(hex)?.[1]; if (!n) return null; const c = [0, 2, 4].map((i) => { const v = parseInt(n.slice(i, i + 2), 16) / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
      const a = lum(st.color), b = lum(st.stroke_color);
      if (a !== null && b !== null && st.stroke_width > 0) { const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05); if (ratio < 3) add({ id: 'captions-contrast', severity: 'warn', track: 'captions', at: 0, message: `Caption text and its outline are too alike (contrast ${ratio.toFixed(1)}:1; 3:1 or more reads well over a picture). Change the colours or use a background pill.`, fix: { kind: 'stage', stage: 'captions', label: 'Change caption colours' } }); }
    }
    const words = t.captions.words ?? [];
    if (words.length > 20 && t.duration > 0) {
      const span = Math.max(1, words.at(-1)!.end - words[0].start);
      const wps = words.length / span;
      if (wps > 3.6) add({ id: 'pace-fast', severity: 'warn', track: 'narration', at: words[0].start, message: `The narration runs at about ${Math.round(wps * 60)} words a minute, which is fast to follow. Shorten the script or lengthen the video.`, fix: { kind: 'stage', stage: 'audio', label: 'Review narration' } });
      else if (wps < 1.2) add({ id: 'pace-slow', severity: 'info', track: 'narration', at: words[0].start, message: `The narration runs at about ${Math.round(wps * 60)} words a minute, which is slow; viewers may drift away.` });
    }
  }
  t.scenes.forEach((s, i) => {
    const d = s.transition_in?.duration ?? 0;
    if (i > 0 && d > 0 && d > s.duration * 0.5) add({ id: `transition-long:${s.scene_id}`, severity: 'warn', track: 'scenes', scene_id: s.scene_id, at: s.start, message: `The transition into scene ${i + 1} lasts ${d.toFixed(1)}s, more than half of the scene (${s.duration.toFixed(1)}s), so the scene is mostly transition.`, fix: { kind: 'stage', stage: 'storyboard', label: 'Shorten the transition' } });
  });
  if (t.format?.width && t.format?.height) {
    const vertical = t.format.height > t.format.width;
    if (vertical && t.duration > 60) add({ id: 'long-for-short-form', severity: 'info', track: 'scenes', at: 0, message: `This vertical video is ${t.duration.toFixed(0)}s. Short-form platforms often favour or limit clips of about a minute or less; check the current rules of where you will publish.` });
    if (t.format.width % 2 || t.format.height % 2) add({ id: 'odd-size', severity: 'error', track: 'scenes', at: 0, message: `The video size ${t.format.width}x${t.format.height} has an odd side; common encoders and platforms need even dimensions.` });
  }

  const narrationEnd = t.audio?.chunks?.reduce((m, c) => Math.max(m, c.start + c.duration), 0) ?? 0;
  if (!t.audio?.chunks?.length) add({ id: 'no-narration', severity: 'warn', track: 'narration', at: 0, message: 'There is no narration on the timeline.', fix: { kind: 'stage', stage: 'audio', label: 'Generate narration' } });
  else if (narrationEnd > t.duration + 0.05) add({ id: 'narration-overrun', severity: 'error', track: 'narration', at: t.duration, message: `Narration runs to ${narrationEnd.toFixed(1)}s but the video ends at ${t.duration.toFixed(1)}s.`, fix: { kind: 'stage', stage: 'audio', label: 'Re-time narration' } });

  if ((mix.narration_gain_db ?? 0) > LIMITS.narrationGainDb) add({ id: 'narration-loud', severity: 'warn', track: 'mix', at: 0, message: `Narration is boosted ${mix.narration_gain_db} dB, which risks clipping.`, fix: { kind: 'mix', label: 'Reset narration gain', mix: { ...mix, narration_gain_db: 0 } } });
  const loud = (mix.music ?? []).filter((m) => (m.gain_db ?? 0) > LIMITS.musicGainDb);
  if (loud.length && mix.ducking?.enabled !== true) add({ id: 'music-loud', severity: 'warn', track: 'music', at: 0, message: 'Music is loud and does not duck under the narration.', fix: { kind: 'mix', label: 'Turn on ducking', mix: { ...mix, ducking: { ...mix.ducking, enabled: true } } } });
  const stray = (mix.sfx ?? []).filter((x) => x.at > t.duration || x.at < 0);
  if (stray.length) add({ id: 'sfx-outside', severity: 'error', track: 'sfx', at: Math.min(Math.max(stray[0].at, 0), t.duration), message: `${stray.length} sound effect(s) are placed outside the video.`, fix: { kind: 'mix', label: 'Remove them', mix: { ...mix, sfx: (mix.sfx ?? []).filter((x) => x.at >= 0 && x.at <= t.duration) } } });

  if (t.audio?.chunks?.length && !mix.loudness?.enabled) add({ id: 'loudness-off', severity: 'info', track: 'mix', at: 0, message: 'Loudness is not normalized, so narration and music levels depend on how they were recorded.', fix: { kind: 'mix', label: 'Normalize to -16 LUFS', mix: { ...mix, loudness: { enabled: true, target_lufs: -16 } } } });

  const rank = { error: 0, warn: 1, info: 2 } as const;
  return out.sort((a, b) => rank[a.severity] - rank[b.severity] || a.at - b.at);
}
