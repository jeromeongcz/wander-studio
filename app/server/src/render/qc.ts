// Quality check of an actual rendered video (QC-01). Everything reported here is measured from the file with
// ffprobe/ffmpeg: blank (black) frames, frozen frames, silence, loudness and peak, and whether duration, size, frame
// rate and the audio stream match what the render was supposed to produce. Deterministic; no AI, no network.
import { run } from '../media.ts';

export interface Span { start: number; end: number }
export interface QcExpected { duration: number; width: number; height: number; fps: number; has_audio: boolean }
export interface QcMetrics {
  duration: number | null; width: number | null; height: number | null; fps: number | null; has_audio_stream: boolean;
  black: Span[]; frozen: Span[]; silent: Span[]; loudness_lufs: number | null; true_peak_db: number | null;
}
export interface QcFinding { id: string; severity: 'error' | 'warn' | 'info'; message: string; at?: number }
export interface QcReport { checked_at: string; metrics: QcMetrics; findings: QcFinding[]; passed: boolean }

export const QC = { durationTolerance: 0.5, blackWarn: 0.5, blackError: 2, frozenInfo: 1, frozenWarn: 8, silenceWarn: 3, loudMin: -30, loudMax: -9, peakWarn: -1, peakError: 0 } as const;

/** Parse "key: value" pairs of an ffmpeg detector into spans (start/end, or start + duration). */
export function parseSpans(log: string, startKey: string, endKey: string, durationKey?: string): Span[] {
  const out: Span[] = [];
  let start: number | null = null;
  for (const line of log.split('\n')) {
    const s = line.match(new RegExp(`${startKey}:\\s*(-?[\\d.]+)`));
    if (s) start = Math.max(0, Number(s[1]));
    const e = line.match(new RegExp(`${endKey}:\\s*(-?[\\d.]+)`));
    if (e && start !== null) { out.push({ start, end: Number(e[1]) }); start = null; continue; }
    if (durationKey && start !== null) {
      const d = line.match(new RegExp(`${durationKey}:\\s*(-?[\\d.]+)`));
      if (d) { out.push({ start, end: start + Number(d[1]) }); start = null; }
    }
  }
  if (start !== null) out.push({ start, end: Infinity }); // runs to the end of the file
  return out;
}

export const parseBlack = (log: string): Span[] => [...log.matchAll(/black_start:(-?[\d.]+)\s+black_end:(-?[\d.]+)/g)].map((m) => ({ start: Number(m[1]), end: Number(m[2]) }));
export const parseFrozen = (log: string): Span[] => parseSpans(log, 'lavfi.freezedetect.freeze_start', 'lavfi.freezedetect.freeze_end');
export const parseSilent = (log: string): Span[] => parseSpans(log, 'silence_start', 'silence_end');

/** The ebur128 summary at the end of the log: integrated loudness (LUFS) and true peak (dBFS). */
export function parseLoudness(log: string): { lufs: number | null; peak: number | null } {
  const at = log.lastIndexOf('Summary:');
  const tail = at >= 0 ? log.slice(at) : '';
  const lufs = tail.match(/I:\s*(-?[\d.]+)\s*LUFS/);
  const peak = tail.match(/Peak:\s*(-?[\d.]+)\s*dBFS/);
  return { lufs: lufs ? Number(lufs[1]) : null, peak: peak ? Number(peak[1]) : null };
}

const len = (s: Span, total: number) => (Number.isFinite(s.end) ? s.end : total) - s.start;

/** Turn measurements into findings. Pure, so it is tested without a video. */
export function judge(m: QcMetrics, x: QcExpected): QcFinding[] {
  const out: QcFinding[] = [];
  const total = m.duration ?? x.duration;
  if (m.duration === null) out.push({ id: 'unreadable', severity: 'error', message: 'The video could not be read, so nothing else could be checked.' });
  else if (Math.abs(m.duration - x.duration) > QC.durationTolerance) out.push({ id: 'duration', severity: 'error', message: `The video is ${m.duration.toFixed(1)}s long but the timeline is ${x.duration.toFixed(1)}s.` });
  if (m.width !== null && (m.width !== x.width || m.height !== x.height)) out.push({ id: 'size', severity: 'error', message: `The video is ${m.width}×${m.height} but ${x.width}×${x.height} was expected.` });
  if (m.fps !== null && Math.abs(m.fps - x.fps) > 0.5) out.push({ id: 'fps', severity: 'warn', message: `The frame rate is ${m.fps.toFixed(1)} fps but ${x.fps} was expected.` });
  if (x.has_audio && !m.has_audio_stream) out.push({ id: 'no-audio', severity: 'error', message: 'The video has no audio track.' });
  for (const b of m.black) {
    const l = len(b, total);
    if (l >= QC.blackWarn) out.push({ id: `black:${b.start.toFixed(2)}`, severity: l >= QC.blackError ? 'error' : 'warn', at: b.start, message: `Blank (black) frames for ${l.toFixed(1)}s from ${b.start.toFixed(1)}s.` });
  }
  for (const f of m.frozen) {
    const l = len(f, total);
    if (l >= QC.frozenInfo) out.push({ id: `frozen:${f.start.toFixed(2)}`, severity: l >= QC.frozenWarn ? 'warn' : 'info', at: f.start, message: `The picture does not change for ${l.toFixed(1)}s from ${f.start.toFixed(1)}s${l >= QC.frozenWarn ? '; consider a camera move or a cut.' : ' (normal for a still scene).'}` });
  }
  if (m.has_audio_stream) {
    const silentTotal = m.silent.reduce((n, s) => n + len(s, total), 0);
    if (total > 0 && silentTotal / total >= 0.95) out.push({ id: 'all-silent', severity: 'error', at: 0, message: 'The audio is silent for practically the whole video.' });
    else for (const s of m.silent) if (len(s, total) >= QC.silenceWarn) out.push({ id: `silent:${s.start.toFixed(2)}`, severity: 'warn', at: s.start, message: `Silence for ${len(s, total).toFixed(1)}s from ${s.start.toFixed(1)}s.` });
    if (m.loudness_lufs !== null && m.loudness_lufs > QC.loudMax) out.push({ id: 'loud', severity: 'warn', message: `Very loud: ${m.loudness_lufs.toFixed(1)} LUFS (about -16 to -14 suits most platforms).` });
    if (m.loudness_lufs !== null && m.loudness_lufs < QC.loudMin) out.push({ id: 'quiet', severity: 'warn', message: `Very quiet: ${m.loudness_lufs.toFixed(1)} LUFS (about -16 to -14 suits most platforms).` });
    if (m.true_peak_db !== null && m.true_peak_db > QC.peakError) out.push({ id: 'clipping', severity: 'error', message: `The audio clips (peak ${m.true_peak_db.toFixed(1)} dBFS).` });
    else if (m.true_peak_db !== null && m.true_peak_db > QC.peakWarn) out.push({ id: 'peak', severity: 'warn', message: `The audio peak is ${m.true_peak_db.toFixed(1)} dBFS, close to clipping.` });
  }
  const rank = { error: 0, warn: 1, info: 2 } as const;
  return out.sort((a, b) => rank[a.severity] - rank[b.severity] || (a.at ?? 0) - (b.at ?? 0));
}

/** Measure a rendered file. Rejects only if the tools cannot run; an unreadable video is reported as a finding. */
export async function qcRender(file: string, x: QcExpected, bins: { ffmpeg: string; ffprobe: string }, signal?: AbortSignal): Promise<QcReport> {
  let duration: number | null = null, width: number | null = null, height: number | null = null, fps: number | null = null, audio = false;
  try {
    const { stdout } = await run(bins.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { timeout: 30_000, signal });
    const j = JSON.parse(stdout) as { streams?: { codec_type: string; width?: number; height?: number; avg_frame_rate?: string }[]; format?: { duration?: string } };
    const v = j.streams?.find((s) => s.codec_type === 'video');
    audio = !!j.streams?.some((s) => s.codec_type === 'audio');
    if (v?.width && v.height) { width = v.width; height = v.height; }
    const fr = v?.avg_frame_rate?.split('/').map(Number);
    if (fr && fr[1]) fps = fr[0] / fr[1];
    duration = j.format?.duration ? Number(j.format.duration) : null;
  } catch (e) {
    if ((e as { code?: string }).code === 'CANCELLED') throw e;
  }
  const metrics: QcMetrics = { duration, width, height, fps, has_audio_stream: audio, black: [], frozen: [], silent: [], loudness_lufs: null, true_peak_db: null };
  if (duration !== null && width !== null) {
    const vf = 'blackdetect=d=0.3:pix_th=0.10,freezedetect=n=0.003:d=1';
    const args = ['-hide_banner', '-nostats', '-i', file, '-vf', vf];
    if (audio) args.push('-af', 'silencedetect=noise=-50dB:d=1.5,ebur128=peak=true:framelog=quiet');
    args.push('-f', 'null', '-');
    const { stderr } = await run(bins.ffmpeg, args, { timeout: 300_000, signal });
    metrics.black = parseBlack(stderr);
    metrics.frozen = parseFrozen(stderr);
    metrics.silent = parseSilent(stderr);
    const l = parseLoudness(stderr);
    metrics.loudness_lufs = l.lufs;
    metrics.true_peak_db = l.peak;
  }
  const findings = judge(metrics, x);
  return { checked_at: new Date().toISOString(), metrics, findings, passed: !findings.some((f) => f.severity === 'error') };
}
