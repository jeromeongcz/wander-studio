// Quality check of an actual rendered video (QC-01). Everything reported here is measured from the file with
// ffprobe/ffmpeg: blank (black) frames, frozen frames, silence, loudness and peak, and whether duration, size, frame
// rate and the audio stream match what the render was supposed to produce. Deterministic; no AI, no network.
import { execFile } from 'node:child_process';
import { run } from '../media.ts';

/** Run a tool and return its raw output (for one tiny decoded frame). */
function runBuffer(bin: string, args: string[], signal?: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error('Cancelled'), { code: 'CANCELLED' }));
    const child = execFile(bin, args, { encoding: 'buffer', maxBuffer: 1024 * 1024, timeout: 30_000, signal }, (error, stdout) => {
      if (signal?.aborted) return reject(Object.assign(new Error('Cancelled'), { code: 'CANCELLED' }));
      if (error) return reject(error);
      resolve(stdout);
    });
    child.stdin?.end();
  });
}

export interface Span { start: number; end: number }
export interface QcExpected { duration: number; width: number; height: number; fps: number; has_audio: boolean; /** seconds at which one scene gives way to the next, when known */ cuts?: number[] }
export interface QcMetrics {
  duration: number | null; width: number | null; height: number | null; fps: number | null; has_audio_stream: boolean;
  black: Span[]; frozen: Span[]; silent: Span[]; loudness_lufs: number | null; true_peak_db: number | null;
  /** average frame-to-frame luma change (0..255) over the whole video, and for each second of it; how much actually moves on screen */
  motion_mean?: number | null; motion_windows?: number[];
  /** brightness (0..1) just before and after each cut, when the cut times were known */
  cut_brightness?: { at: number; before: number; after: number; /** distance between the average colours either side of the cut, 0..1 */ colour?: number }[];
}
export interface QcFinding { id: string; severity: 'error' | 'warn' | 'info'; message: string; at?: number }
export interface QcReport { checked_at: string; metrics: QcMetrics; findings: QcFinding[]; passed: boolean }

export const QC = { cutJump: 0.5, cutColour: 0.45, motionLow: 0.15, motionSpan: 3, durationTolerance: 0.5, blackWarn: 0.5, blackError: 2, frozenInfo: 1, frozenWarn: 8, silenceWarn: 3, loudMin: -30, loudMax: -9, peakWarn: -1, peakError: 0 } as const;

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

/**
 * Frame-difference measurements printed by `tblend=difference,signalstats,metadata`: for every frame, the average luma of
 * the difference to the frame before it. Returns the overall mean and one mean per second. (Calibrated on real clips: a
 * moving test pattern ≈ 2.5, a 10% zoom over 4 s ≈ 0.6, a 1% zoom ≈ 0.08, a still picture 0.)
 */
export function parseMotion(log: string): { mean: number | null; windows: number[] } {
  const per: { t: number; v: number }[] = [];
  let t: number | null = null;
  for (const line of log.split('\n')) {
    const f = line.match(/pts_time:(-?[\d.]+)/);
    if (f) t = Number(f[1]);
    const y = line.match(/lavfi\.signalstats\.YAVG=(-?[\d.]+)/);
    if (y && t !== null) { per.push({ t, v: Number(y[1]) }); t = null; }
  }
  if (!per.length) return { mean: null, windows: [] };
  const seconds = Math.floor(per.at(-1)!.t) + 1;
  const sums = new Array<number>(seconds).fill(0), counts = new Array<number>(seconds).fill(0);
  for (const p of per.slice(1)) { const w = Math.min(seconds - 1, Math.max(0, Math.floor(p.t))); sums[w] += p.v; counts[w]++; } // the first frame has nothing before it to differ from
  const windows = sums.map((s, i) => (counts[i] ? Number((s / counts[i]).toFixed(3)) : 0));
  const all = per.slice(1);
  return { mean: all.length ? Number((all.reduce((n, p) => n + p.v, 0) / all.length).toFixed(3)) : null, windows };
}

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
  // barely any visible motion: runs of seconds in which almost nothing changes on screen (a still held with no camera move),
  // except where the picture is frozen outright, which is reported above
  const win = m.motion_windows ?? [];
  let runStart = -1;
  for (let i = 0; i <= win.length; i++) {
    const low = i < win.length && win[i] < QC.motionLow;
    if (low && runStart < 0) runStart = i;
    if (!low && runStart >= 0) {
      const len = i - runStart;
      const covered = m.frozen.some((f) => Math.min(i, Number.isFinite(f.end) ? f.end : total) - Math.max(runStart, f.start) >= 0.8 * len);
      if (len >= QC.motionSpan && !covered) out.push({ id: `low-motion:${runStart}`, severity: 'warn', at: runStart, message: `Almost nothing moves on screen for ${len}s from ${runStart}s. Add a camera move or some motion so it does not look like a still.` });
      runStart = -1;
    }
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
  for (const c of m.cut_brightness ?? []) {
    if (Math.abs(c.after - c.before) > QC.cutJump) out.push({ id: `cut-jump:${c.at.toFixed(2)}`, severity: 'warn', at: c.at, message: `The picture jumps from ${c.before < c.after ? 'dark to bright' : 'bright to dark'} at the cut at ${c.at.toFixed(1)}s (brightness ${(c.before * 100).toFixed(0)}% to ${(c.after * 100).toFixed(0)}%). If that is not intended, match the two scenes' lighting or use a fade.` });
  }
  for (const c of m.cut_brightness ?? []) {
    if (c.colour !== undefined && c.colour > QC.cutColour && Math.abs(c.after - c.before) <= QC.cutJump) out.push({ id: `cut-colour:${c.at.toFixed(2)}`, severity: 'info', at: c.at, message: `The overall colour changes sharply at the cut at ${c.at.toFixed(1)}s (a ${(c.colour * 100).toFixed(0)}% shift in the average colour). If the two scenes should look like one video, check their palette and style.` });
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
    const vf = 'blackdetect=d=0.3:pix_th=0.10,freezedetect=n=0.003:d=1,tblend=all_mode=difference,signalstats,metadata=mode=print:key=lavfi.signalstats.YAVG:file=-';
    const args = ['-hide_banner', '-nostats', '-i', file, '-vf', vf];
    if (audio) args.push('-af', 'silencedetect=noise=-50dB:d=1.5,ebur128=peak=true:framelog=quiet');
    args.push('-f', 'null', '-');
    const { stdout, stderr } = await run(bins.ffmpeg, args, { timeout: 300_000, signal });
    metrics.black = parseBlack(stderr);
    metrics.frozen = parseFrozen(stderr);
    metrics.silent = parseSilent(stderr);
    const mo = parseMotion(stdout);
    metrics.motion_mean = mo.mean;
    metrics.motion_windows = mo.windows;
    const l = parseLoudness(stderr);
    metrics.loudness_lufs = l.lufs;
    metrics.true_peak_db = l.peak;
  }
  if (width !== null && duration !== null && x.cuts?.length) {
    const luma = async (t: number): Promise<{ y: number; rgb: [number, number, number] } | null> => {
      try {
        const r = await runBuffer(bins.ffmpeg, ['-v', 'error', '-ss', String(Math.max(0, t)), '-i', file, '-frames:v', '1', '-vf', 'scale=16:16,format=rgb24', '-f', 'rawvideo', '-'], signal);
        if (r.length < 768) return null;
        const sum = [0, 0, 0];
        for (let i = 0; i + 2 < r.length; i += 3) { sum[0] += r[i]; sum[1] += r[i + 1]; sum[2] += r[i + 2]; }
        const n = r.length / 3;
        const rgb: [number, number, number] = [sum[0] / n / 255, sum[1] / n / 255, sum[2] / n / 255];
        return { y: 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2], rgb };
      } catch (e) { if ((e as { code?: string }).code === 'CANCELLED') throw e; return null; }
    };
    const out: NonNullable<QcMetrics['cut_brightness']> = [];
    for (const at of x.cuts.filter((c) => c > 0.3 && c < duration - 0.3).slice(0, 60)) {
      const [before, after] = [await luma(at - 0.12), await luma(at + 0.12)];
      if (before !== null && after !== null) out.push({ at: Number(at.toFixed(2)), before: Number(before.y.toFixed(3)), after: Number(after.y.toFixed(3)), colour: Number((Math.hypot(before.rgb[0] - after.rgb[0], before.rgb[1] - after.rgb[1], before.rgb[2] - after.rgb[2]) / Math.sqrt(3)).toFixed(3)) });
    }
    metrics.cut_brightness = out;
  }
  const findings = judge(metrics, x);
  return { checked_at: new Date().toISOString(), metrics, findings, passed: !findings.some((f) => f.severity === 'error') };
}
