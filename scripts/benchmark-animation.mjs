#!/usr/bin/env node
// V3-REN-01: measured CPU cost of the animated-SVG engine on this machine. Real scenes, real rasterizer, real FFmpeg encode.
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

const report = { when: new Date().toISOString(), machine: { cores: cpus().length, model: cpus()[0]?.model, node: process.version }, micro: {}, renders: [] };

// ---- the scenes ----
const forest = (() => { const d = parseArtwork(forestSvg()); const m = readMotion(MOTION_SPEC, d); return { name: 'forest (50 groups, 40 tracks)', d, m, rig: readRig(RIG, d, m) }; })();
const heavy = (() => {
  const W = 360, H = 640;
  let groups = '', tracks = [];
  for (let i = 0; i < 200; i++) groups += `<g id="p${i}"><circle cx="${(i * 37) % W}" cy="${(i * 53) % H}" r="${6 + (i % 7)}" fill="hsl(${(i * 29) % 360} 60% 55%)"/><path d="M${(i * 37) % W} ${(i * 53) % H}l10 10l-10 4z" fill="#fff" opacity=".6"/></g>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}"><rect width="${W}" height="${H}" fill="#101820"/>${groups}</svg>`;
  for (let i = 0; i < 40; i++) {
    const keys = Array.from({ length: 78 }, (_, k) => ({ time: Number(((k * 10) / 77).toFixed(4)), value: Math.round(Math.sin(k / 4 + i) * 20 * 100) / 100, ease: 'smooth' }));
    tracks.push({ target: `p${i}`, property: 'rotate', pivot: [(i * 37) % W, (i * 53) % H], keys });
    tracks.push({ target: `p${i + 40}`, property: 'translate', keys: keys.map((k) => ({ ...k, value: [k.value, -k.value / 2] })) });
  }
  const d = parseArtwork(svg); const m = readMotion({ duration: 10, tracks }, d);
  return { name: 'heavy (200 groups, 80 tracks of 78 keys)', d, m };
})();

// ---- micro costs ----
report.micro.read_motion_forest_ms = ms(() => readMotion(MOTION_SPEC, forest.d), 20);
report.micro.read_motion_heavy_ms = ms(() => readMotion(heavy.m, heavy.d), 20);
report.micro.physics_12_items_60s_ms = ms(() => simulatePhysics(forest.d, readMotion({ duration: 60, tracks: [{ target: 'oak1', property: 'rotate', pivot: [24, 520], keys: [{ time: 0, value: 0 }, { time: 30, value: 10, ease: 'smooth' }, { time: 60, value: 0, ease: 'smooth' }] }] }, forest.d),
  [...Array.from({ length: 6 }, (_, i) => ({ kind: 'spring', target: ['oak2', 'clouds', 'hills', 'river', 'sky', 'ground'][i], follow: { target: 'oak1' } })), ...Array.from({ length: 6 }, (_, i) => ({ kind: 'drop', target: ['birdA', 'birdB', 'birdA_m', 'birdB_m', 'trees_far', 'trees_near'][i], from: 200 + i * 20 }))]), 3);
report.micro.environment_24_effects_60s_ms = ms(() => compileEnvironment({ effects: Array.from({ length: 24 }, (_, i) => ({ kind: 'clouds', target: `e${i}`, travel: 30 + i })) }, 60), 20);
for (const [label, s] of [['forest', forest], ['heavy', heavy]]) {
  const frameAt = prepareFrameRenderer(s.d, s.m, 360, 640);
  report.micro[`frame_svg_${label}_ms`] = ms(() => frameAt(3.3), 200);
  report.micro[`frame_svg_bytes_${label}`] = frameAt(3.3).length;
}

// ---- real renders ----
const plan = quick ? [['draft', 3]] : [['draft', 10], ['preview', 4], ['balanced', 4], ['professional', 2]];
for (const [scene, backend] of [[forest, 'resvg'], [heavy, 'resvg'], [forest, 'chromium']]) {
  for (const [preset, seconds] of plan) {
    if (backend === 'chromium' && preset !== 'balanced' && preset !== 'draft') continue;
    if (scene === heavy && (preset === 'professional')) continue;
    const { shortEdge, fps } = ANIMATED_SVG_PRESETS[preset];
    const width = shortEdge, height = Math.round((shortEdge * 640) / 360 / 2) * 2;
    const frames = seconds * fps;
    const file = join(out, `${scene === forest ? 'forest' : 'heavy'}-${preset}-${backend}.mp4`);
    try {
      const r = await measure(() => renderAnimatedSvg({ outputPath: file, width, height, fps, durationSeconds: seconds, backend, frameAt: prepareFrameRenderer(scene.d, scene.m, width, height), assertSafeSvg: parseArtwork }));
      const used = r.value.backend;
      report.renders.push({ scene: scene.name, preset, backend: used, size: `${width}x${height}`, fps, seconds, frames, wall_s: r.wall, cpu_s: r.cpu, ms_per_frame: Number(((r.wall / frames) * 1000).toFixed(1)), x_realtime: Number((r.wall / seconds).toFixed(2)), peak_mb: r.peak_mb, bytes: statSync(file).size });
      console.log(`${scene.name} ${preset} ${used}: ${r.wall}s wall, ${r.cpu}s cpu, ${r.peak_mb} MB`);
    } catch (e) { report.renders.push({ scene: scene.name, preset, backend, error: String(e.message ?? e).slice(0, 200) }); console.log(`${scene.name} ${preset} ${backend}: ${String(e.message ?? e).slice(0, 120)}`); }
  }
}
// ---- the limits: what the engine refuses, so cost stays bounded ----
const limit = async (label, fn) => { try { await fn(); report.micro[label] = 'accepted'; } catch (e) { report.micro[label] = String(e.code ?? e.message).slice(0, 60); } };
await limit('limit_81_tracks', async () => readMotion({ duration: 5, tracks: Array.from({ length: 81 }, (_, i) => ({ target: `p${i}`, property: 'opacity', keys: [{ time: 0, value: 1 }, { time: 1, value: 0.5 }] })) }, heavy.d));
await limit('limit_61_seconds', () => renderAnimatedSvg({ outputPath: join(out, 'x.mp4'), width: 360, height: 640, fps: 15, durationSeconds: 61, backend: 'resvg', frameAt: () => '', assertSafeSvg: () => 0 }));
await limit('limit_4k_60fps_10s', () => renderAnimatedSvg({ outputPath: join(out, 'x.mp4'), width: 2160, height: 3840, fps: 60, durationSeconds: 10, backend: 'resvg', frameAt: () => '', assertSafeSvg: () => 0 }));
writeFileSync(join(out, 'benchmark.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report.micro, null, 1));
