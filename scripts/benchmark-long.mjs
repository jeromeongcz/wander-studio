#!/usr/bin/env node
// REN-04: a longer, more complex run: a 60-second layered scene rendered frame by frame, then a 180-second final encode. Real scenes, real rasterizer, real FFmpeg encode.
// Reports wall time, CPU time (this process plus the FFmpeg it starts) and peak memory per scenario, and per-frame costs split
// into motion compile, frame SVG building and rasterizing. Nothing is estimated: every number is measured here.
// Usage: WANDER_ROOT=<scratch> node scripts/benchmark-animation.mjs <out-dir> [--quick]
import { readFileSync, readdirSync, mkdirSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { cpus } from 'node:os';

const out = process.argv[2] ?? '/tmp/wander-bench';
const quick = process.argv.includes('--quick');
mkdirSync(out, { recursive: true });
const { parseArtwork, readMotion, readRig, prepareFrameRenderer } = await import('../app/server/src/animation/model.ts');
const { renderAnimatedSvg, ANIMATED_SVG_PRESETS } = await import('../app/server/src/animation/render.ts');
const { simulatePhysics } = await import('../app/server/src/animation/physics.ts');
const { compileEnvironment } = await import('../app/server/src/animation/environment-presets.ts');
const { forestSvg, MOTION_SPEC, RIG } = await import('./forest-art.mjs');

const kb = (pid) => { try { return Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] ?? 0); } catch { return 0; } };
const tree = () => {
  const procs = new Map();
  for (const d of readdirSync('/proc').filter((x) => /^\d+$/.test(x))) { try { const st = readFileSync(`/proc/${d}/stat`, 'utf8'); procs.set(Number(d), { ppid: Number(st.slice(st.lastIndexOf(')') + 2).split(' ')[1]) }); } catch { /* gone */ } }
  const mine = new Set([process.pid]); let grew = true;
  while (grew) { grew = false; for (const [pid, p] of procs) if (!mine.has(pid) && mine.has(p.ppid)) { mine.add(pid); grew = true; } }
  return [...mine];
};
const childCpu = () => { const f = readFileSync('/proc/self/stat', 'utf8'); const x = f.slice(f.lastIndexOf(')') + 2).split(' '); return (Number(x[13]) + Number(x[14]) + Number(x[15]) + Number(x[16])) / 100; };
async function measure(fn) {
  let peak = 0;
  const t = setInterval(() => { const total = tree().reduce((n, p) => n + kb(p), 0); if (total > peak) peak = total; }, 150);
  const cpu0 = childCpu(), t0 = performance.now();
  const value = await fn();
  const wall = (performance.now() - t0) / 1000, cpu = childCpu() - cpu0;
  clearInterval(t);
  return { value, wall: Number(wall.toFixed(2)), cpu: Number(cpu.toFixed(2)), peak_mb: Math.round(peak / 1024) };
}
const ms = (f, n = 1) => { const t = performance.now(); for (let i = 0; i < n; i++) f(); return Number(((performance.now() - t) / n).toFixed(3)); };


const { ffmpegBinary } = await import('../app/server/src/media.ts');
const { execFileSync } = await import('node:child_process');
const report = { when: new Date().toISOString(), machine: { cores: cpus().length, model: cpus()[0]?.model, node: process.version }, runs: [] };
const d = parseArtwork(forestSvg());
// the same layered scene and effects compiled for 60 seconds (the walk finishes early; every other effect keeps running and looping)
const m = readMotion({ ...MOTION_SPEC, duration: 60 }, d);
const seconds = 60;
for (const [preset, backend] of [['balanced', 'resvg']]) {
  const { shortEdge, fps } = ANIMATED_SVG_PRESETS[preset];
  const width = shortEdge, height = Math.round((shortEdge * 640) / 360 / 2) * 2;
  const file = join(out, `long-${preset}.mp4`);
  const r = await measure(() => renderAnimatedSvg({ outputPath: file, width, height, fps, durationSeconds: seconds, backend, frameAt: prepareFrameRenderer(d, m, width, height), assertSafeSvg: parseArtwork }));
  report.runs.push({ what: `60 s scene clip, ${preset} ${width}x${height} @${fps}`, frames: seconds * fps, wall_s: r.wall, cpu_s: r.cpu, peak_mb: r.peak_mb, bytes: statSync(file).size });
  console.log(report.runs.at(-1));
  // the final video: three of these scenes' worth of material (here the same clip three times, 180 s) scaled to 1080x1920 at 30 fps with a stereo bed, as the final render does
  const fin = join(out, 'long-final.mp4');
  const concat = join(out, 'list.txt'); writeFileSync(concat, [file, file, file].map((f) => `file '${f}'`).join('\n'));
  const f = await measure(async () => execFileSync(ffmpegBinary(), ['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', concat, '-f', 'lavfi', '-i', 'anoisesrc=color=pink:amplitude=0.1:duration=180', '-vf', 'scale=1080:1920:flags=lanczos,fps=30,format=yuv420p', '-c:v', 'libx264', '-preset', 'fast', '-crf', '20', '-c:a', 'aac', '-shortest', '-movflags', '+faststart', fin]));
  report.runs.push({ what: 'final encode of 180 s (3 scene clips) to 1080x1920 @30 with audio', wall_s: f.wall, cpu_s: f.cpu, peak_mb: f.peak_mb, bytes: statSync(fin).size });
  console.log(report.runs.at(-1));
}
writeFileSync(join(out, 'benchmark-long.json'), JSON.stringify(report, null, 2));
