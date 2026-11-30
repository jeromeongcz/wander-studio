// Two-pass loudness normalization (V3-POST-01). Single-pass loudnorm adapts as it goes and lands within a couple of LU of
// the target; two-pass first measures the finished mix, then applies one exact, linear gain, which lands within a few
// tenths of a LU and leaves the dynamics alone. Pure helpers here; the render service runs the measuring pass.
import { run } from '../media.ts';
import { LOUDNESS } from './mix.ts';

export interface Measured { input_i: number; input_tp: number; input_lra: number; input_thresh: number; target_offset: number }

/** The JSON block loudnorm prints at the end of a measuring run. */
export function parseLoudnormJson(log: string): Measured | null {
  const start = log.lastIndexOf('{');
  const end = log.indexOf('}', start);
  if (start < 0 || end < 0) return null;
  try {
    const j = JSON.parse(log.slice(start, end + 1)) as Record<string, string>;
    const n = (k: string) => Number(j[k]);
    const m: Measured = { input_i: n('input_i'), input_tp: n('input_tp'), input_lra: n('input_lra'), input_thresh: n('input_thresh'), target_offset: n('target_offset') };
    return Object.values(m).every((v) => Number.isFinite(v)) ? m : null;
  } catch { return null; }
}

/** The second-pass filter: the measured values make loudnorm apply one linear gain instead of adapting. */
export function twoPassFilter(m: Measured, target: number = LOUDNESS.defaultTarget): string {
  return `loudnorm=I=${target}:TP=${LOUDNESS.truePeak}:LRA=11:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true:print_format=summary,aresample=44100`;
}

/** Measure a rendered audio file with ffmpeg. Throws if the result cannot be read (the caller then falls back to single pass, visibly). */
export async function measureLoudnorm(ffmpeg: string, file: string, target: number = LOUDNESS.defaultTarget, signal?: AbortSignal): Promise<Measured> {
  const { stderr } = await run(ffmpeg, ['-hide_banner', '-nostats', '-i', file, '-af', `loudnorm=I=${target}:TP=${LOUDNESS.truePeak}:LRA=11:print_format=json`, '-f', 'null', '-'], { timeout: 120_000, signal });
  const m = parseLoudnormJson(stderr);
  if (!m) throw new Error('The loudness measurement could not be read.');
  return m;
}
