#!/usr/bin/env node
// V3-E2E-01/02: the 10-second forest acceptance run. A real project goes through the real pipeline: the plan is drafted by
// the selected AI provider (Claude Code), the layered artwork and rig are imported, procedural character, environment,
// physics, contact and depth-camera motion is applied, the motion and framing are inspected, a motion track is corrected
// without redrawing, the scene is rendered on the CPU, narration is real local speech (FFmpeg flite), footsteps are placed
// at the real foot contacts, captions are aligned, the final video is rendered and quality-checked, frames are analysed,
// and the database is reopened to prove approved work survives a restart. CPU time and peak memory are sampled.
//
// Usage: WANDER_ROOT=/some/empty/dir node scripts/forest-acceptance.mjs <out-dir>
//        FOREST_NO_AI=1 skips the AI plan (reported as skipped, never silently replaced).
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';

if (!process.env.WANDER_ROOT) { console.error('Set WANDER_ROOT to an empty scratch directory.'); process.exit(1); }
const root = process.env.WANDER_ROOT;
const out = process.argv[2] ?? join(root, 'forest-out');
mkdirSync(out, { recursive: true });
const { openDb } = await import('../app/server/src/db.ts');
const { Engine } = await import('../app/server/src/engine.ts');
const { buildApi } = await import('../app/server/src/api.ts');
const { ffmpegBinary, ffprobeBinary } = await import('../app/server/src/media.ts');
const { parseArtwork, readMotion, readRig } = await import('../app/server/src/animation/model.ts');
const { footContacts } = await import('../app/server/src/animation/pose.ts');
const { newResearchContent } = await import('../app/server/src/studios/research.ts');
const { LLMProviderRegistry } = await import('../app/server/src/providers/llm/registry.ts');
const { claudeProvider } = await import('../app/server/src/providers/llm/claude.ts');
const { forestSvg, MOTION_SPEC, RIG, DURATION } = await import('./forest-art.mjs');

const report = { started: new Date().toISOString(), steps: [], checks: [], limits: [] };
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); };
const t0 = performance.now();
const step = async (name, fn) => { const s = performance.now(); try { const r = await fn(); report.steps.push({ name, seconds: Number(((performance.now() - s) / 1000).toFixed(2)) }); return r; } catch (e) { report.steps.push({ name, seconds: Number(((performance.now() - s) / 1000).toFixed(2)), error: String(e.message ?? e).slice(0, 400) }); throw e; } };

// ---- resource sampling: peak memory of this process and everything it starts, CPU time of the whole tree ----
const tree = () => {
  const procs = new Map();
  for (const d of readdirSync('/proc').filter((x) => /^\d+$/.test(x))) {
    try { const st = readFileSync(`/proc/${d}/stat`, 'utf8'); const m = st.slice(st.lastIndexOf(')') + 2).split(' '); const rss = Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${d}/status`, 'utf8'))?.[1] ?? 0); procs.set(Number(d), { ppid: Number(m[1]), rss, comm: /\((.*)\)/.exec(st)?.[1] }); } catch { /* process ended */ }
  }
  const mine = new Set([process.pid]);
  let grew = true;
  while (grew) { grew = false; for (const [pid, p] of procs) if (!mine.has(pid) && mine.has(p.ppid)) { mine.add(pid); grew = true; } }
  return [...mine].map((pid) => procs.get(pid)).filter(Boolean);
};
let peakTotalKb = 0, peakOneKb = 0, peakOneName = '';
const sampler = setInterval(() => { const t = tree(); const total = t.reduce((n, p) => n + p.rss, 0); if (total > peakTotalKb) peakTotalKb = total; for (const p of t) if (p.rss > peakOneKb) { peakOneKb = p.rss; peakOneName = p.comm; } }, 200);
const childCpuSeconds = () => { const st = readFileSync('/proc/self/stat', 'utf8'); const f = st.slice(st.lastIndexOf(')') + 2).split(' '); return (Number(f[13]) + Number(f[14])) / 100; }; // cutime + cstime of waited-for children

// ---- the app, on a real database file so a restart can be proven ----
const dbPath = join(root, 'data', 'wander.db');
let db = openDb(dbPath);
let engine = new Engine(db);
const makeApp = () => { const llm = new LLMProviderRegistry(); llm.register(claudeProvider(process.env.WANDER_CLAUDE_BIN)); return buildApi(engine, { root }, llm); };
let app = makeApp();
const call = (method, url, payload) => app.inject({ method, url, payload });
const ok = async (method, url, payload) => { const r = await call(method, url, payload); if (r.statusCode < 200 || r.statusCode >= 300) throw new Error(`${method} ${url}: ${r.statusCode} ${r.body.slice(0, 500)}`); return r; };
const json = async (method, url, payload) => (await ok(method, url, payload)).json();
const approve = async (id) => { await ok('POST', `/artifacts/${id}/submit`); await ok('POST', `/artifacts/${id}/approve`, {}); };
const waitJob = async (id, ms = 8 * 60_000) => { const end = Date.now() + ms; let j = await json('GET', `/jobs/${id}`); while (['queued', 'running'].includes(j.state) && Date.now() < end) { await delay(500); j = await json('GET', `/jobs/${id}`); } return j; };
const ff = (args) => execFileSync(ffmpegBinary(), ['-v', 'error', '-y', ...args], { cwd: out });
const probe = (file) => JSON.parse(execFileSync(ffprobeBinary(), ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file], { encoding: 'utf8' }));
const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

const project = await step('create project', () => json('POST', '/projects', { name: 'Forest acceptance', category: 'Mythology and Folklore', languages: ['en'], formats: ['vertical_9x16'] }));
const pid = project.id;
const one = (kind) => engine.list(pid).find((a) => a.kind === kind);
const cpu0 = childCpuSeconds() + process.cpuUsage().user / 1e6 + process.cpuUsage().system / 1e6;

try {
  // ---- research, script, storyboard ----
  await step('research and script', async () => {
    const r = newResearchContent('A traveler walks a forest river path (fictional acceptance scene)');
    await ok('PUT', `/artifacts/${one('research').id}/content`, { content: { ...r, sources: [{ id: 'fixture', url: 'https://example.org/fictional-acceptance-fixture' }], checklist: r.checklist.map((i) => ({ ...i, done: true })) } });
    await approve(one('research').id);
    const text = 'A traveler walks the river path at dawn. The wind moves the trees, and the leaves fall. At the old stone he stops, raises his lantern, and smiles.';
    await ok('PUT', `/artifacts/${one('script_base').id}/content`, { content: { title: 'The River Path', lang: 'en', preset: 'short_lt30', sections: [{ id: 'h', kind: 'hook', text }] } });
    await approve(one('script_base').id);
    await ok('POST', `/artifacts/${one('script_lang').id}/seed-from-base`);
    await approve(one('script_lang').id);
    report.narration_text = text;
  });
  const sb = one('storyboard');
  await step('storyboard', async () => {
    await ok('POST', `/artifacts/${sb.id}/seed-storyboard`, { scene_seconds: DURATION });
    const cur = await json('GET', `/artifacts/${sb.id}`);
    const scenes = cur.content.scenes.slice(0, 1).map((s) => ({ ...s, title: 'The river path', draft: false, target_duration: DURATION, visual_description: 'A traveler in a red cape walks along a river through an autumn forest at dawn, carrying a glowing lantern; leaves fall and birds cross the sky.', camera: { movement: 'static', intensity: 'subtle' }, transition_in: 'cut' }));
    await ok('PUT', `/artifacts/${sb.id}/content`, { content: { ...cur.content, scenes } });
    await approve(sb.id);
    check('storyboard has one ten-second scene', scenes.length === 1 && scenes[0].target_duration === DURATION, JSON.stringify(scenes.map((s) => s.target_duration)));
  });

  // ---- animation direction, drafted by the selected AI provider ----
  const dir = one('animation_direction');
  await step('animation direction (AI draft)', async () => {
    if (process.env.FOREST_NO_AI === '1') { report.ai = { skipped: true, reason: 'FOREST_NO_AI=1' }; report.limits.push('The AI plan was skipped on request; a deterministic plan was used instead.'); return; }
    await ok('PUT', '/llm/active', { providerId: 'claude' });
    const started = await json('POST', `/artifacts/${dir.id}/direction/draft`, {});
    const job = await waitJob(started.job.id, 5 * 60_000);
    report.ai = { provider: 'claude', state: job.state, result: job.result ?? null, error: job.error?.message ?? null };
    check('AI drafted the direction through the selected provider', job.state === 'succeeded' && job.result?.drafted === 1, JSON.stringify(job.result ?? job.error));
    if (job.state !== 'succeeded') throw new Error('The AI draft failed: ' + (job.error?.message ?? job.state));
  });
  await step('direction: the person adds joints and a profile, then approves', async () => {
    const cur = await json('GET', `/artifacts/${dir.id}`);
    const content = cur.content ?? { schema: 3, mode: 'animated', scenes: [] };
    const scene = engine.list(pid, { kind: 'scene_asset' })[0].scene_id;
    const mine = content.scenes.find((s) => s.scene_id === scene) ?? { scene_id: scene, mode: 'animated' };
    const planned = { ...mine, mode: 'animated', profile: 'cinematic', joints: RIG.joints.map((j) => ({ name: j.id, pivot_x: 0.5, pivot_y: 0.5, ...(j.parent ? { parent: j.parent } : {}) })) };
    report.direction_plan = { characters: planned.characters ?? null, environment: planned.environment ?? null, beats: (planned.beats ?? []).length, gestures: (planned.gestures ?? []).length, camera: planned.camera ?? null };
    await ok('PUT', `/artifacts/${dir.id}/content`, { content: { schema: 3, mode: 'animated', profile: { intensity: 'medium', preset: 'cinematic' }, scenes: [planned] }, reopen: true });
    await approve(dir.id);
    check('animation direction approved by the person', engine.get(dir.id).state === 'approved');
  });

  // ---- visuals & animation ----
  await ok('PUT', `/projects/${pid}/animated-svg-settings`, { mode: 'animated', style: 'dark-folklore', fps: 24 });
  const animations = `/artifacts/${sb.id}/animated-svg`;
  const scenePath = `${animations}/0`;
  const svg = forestSvg();
  const art = parseArtwork(svg);
  let rev;
  await step('import layered artwork, rig and compiled motion', async () => {
    const imported = await json('POST', `${scenePath}/import`, { svg, animation: MOTION_SPEC, rig: RIG, scene: { title: 'Forest acceptance', fictional: true } });
    rev = imported.revision;
    await json('POST', `${scenePath}/approve-artwork`, { revision: rev });
    report.layers = imported.layers?.length;
    report.tracks_after_import = imported.animation.tracks.length;
    check('motion compiled from character, environment, walk and depth-camera specs', imported.animation.tracks.length >= 35, `${imported.animation.tracks.length} tracks`);
  });
  const latest = async () => (await json('GET', animations))[0];
  await step('hair and cape follow-through springs (physics)', async () => {
    const e = await json('POST', `${scenePath}/motion/edit`, { revision: rev, operation: 'physics', physics: [{ kind: 'spring', target: 'cape', follow: { target: 'torso' }, stiffness: 12, damping: 0.3, gain: 2 }, { kind: 'spring', target: 'hair', follow: { target: 'head' }, stiffness: 14, damping: 0.35, gain: 2.5 }] });
    rev = e.revision;
  });
  await step('contact effects: footprints, dust, shadow, vegetation, reflection', async () => {
    const e = await json('POST', `${scenePath}/motion/edit`, { revision: rev, operation: 'interactions', interactions: {
      footprints: { targets: ['footprint1', 'footprint2', 'footprint3', 'footprint4'] }, dust: { target: 'dust', size: 1.8, seconds: 0.5 },
      shadow: { target: 'shadow', fall: 0.5, opacity: 0.5 }, vegetation: [{ target: 'grass_c', pivot: [203, 632], x: 200, radius: 80, degrees: 12 }],
      reflection: { target: 'river_reflection', source: 'walker', waterline: 484 } } });
    rev = e.revision;
    const rec = await latest();
    report.tracks_final = rec.animation.tracks.length;
    check('all effects fit the 80-track limit', rec.animation.tracks.length <= 80, `${rec.animation.tracks.length} tracks`);
  });

  // ---- inspection of the real motion ----
  const insp = await step('inspect motion, framing and rig coverage', async () => {
    const motion = await json('GET', `${scenePath}/inspect-motion`);
    const framing = await json('GET', `${scenePath}/camera-framing`);
    const coverage = await json('GET', `${scenePath}/rig-coverage`);
    const timeline = await json('GET', `${scenePath}/motion-timeline`);
    report.inspection = { max_slip_px: motion.max_slip_px, balance: motion.max_balance_ratio, visibility: motion.visibility_score, loops: motion.loops, findings: motion.findings.map((f) => `${f.severity}:${f.id}`), framing_current: framing.current.report.findings.map((f) => f.id), rig_coverage: `${coverage.matched}/${coverage.planned}`, lanes: timeline.lanes.map((l) => `${l.lane}:${l.items.length}`) };
    check('planted feet do not slide', motion.max_slip_px < 0.75, `${motion.max_slip_px} px`);
    check('motion is visible', motion.visibility_score >= 0.25, `score ${motion.visibility_score}`);
    check('no inspection errors', !motion.findings.some((f) => f.severity === 'error'), motion.findings.map((f) => f.id).join(', '));
    check('rig covers the planned joints', coverage.planned === coverage.matched, `${coverage.matched}/${coverage.planned}`);
    check('motion timeline fills the body, face, environment and camera-relevant lanes', ['body', 'face', 'environment', 'object'].every((n) => timeline.lanes.find((l) => l.lane === n)?.items.length), report.inspection.lanes.join(' '));
    return { motion, framing };
  });

  // ---- E2E-02: correct one motion track without regenerating artwork ----
  await step('correct a selected motion track without redrawing', async () => {
    const before = await latest();
    const jobsBefore = (await json('GET', `/jobs?project_id=${pid}`)).filter((j) => j.kind === 'animated_svg_generate').length;
    const e = await json('POST', `${scenePath}/motion/edit`, { revision: rev, operation: 'amplify', targets: ['oak2'], multiplier: 1.5 });
    const after = await latest();
    const jobsAfter = (await json('GET', `/jobs?project_id=${pid}`)).filter((j) => j.kind === 'animated_svg_generate').length;
    check('the correction made a new draft revision of the same artwork', after.revision !== before.revision && after.svg === before.svg && after.parentRevision === before.revision);
    check('artwork stayed approved and no generation job ran', after.artworkApproved === true && jobsAfter === jobsBefore, `generate jobs ${jobsBefore} -> ${jobsAfter}`);
    const swing = (rec) => Math.max(...rec.animation.tracks.find((t) => t.target === 'oak2' && t.property === 'rotate').keys.map((k) => Math.abs(k.value)));
    check('the selected track really changed, others did not', swing(after) > swing(before) * 1.1 && JSON.stringify(after.animation.tracks.find((t) => t.target === 'oak1')) === JSON.stringify(before.animation.tracks.find((t) => t.target === 'oak1')), `oak2 swing ${swing(before).toFixed(2)} -> ${swing(after).toFixed(2)}`);
    rev = e.revision;
  });

  // ---- preview frames, approval, CPU render ----
  await step('preview, approve and render the scene on the CPU', async () => {
    const frames = [];
    for (const t of [0, 2.5, 5, 7.5, 9.9]) { const png = (await ok('GET', `${scenePath}/preview?time=${t}`)).rawPayload; writeFileSync(join(out, `preview-${t}.png`), png); frames.push(png); }
    check('preview frames at different times differ', new Set(frames.map((f) => createHash('sha1').update(f).digest('hex'))).size === frames.length);
    await json('POST', `${scenePath}/approve`, { revision: rev });
    const accepted = await ok('POST', `${scenePath}/render`, { revision: rev, preset: 'draft' });
    const job = await waitJob(accepted.json().job.id);
    check('scene clip rendered', job.state === 'succeeded', job.error?.message);
    const clip = join(out, 'forest-scene.mp4');
    writeFileSync(clip, (await ok('GET', `${scenePath}/video`)).rawPayload);
    const v = probe(clip).streams.find((s) => s.codec_type === 'video');
    check('scene clip is 360x640 H.264 at 15 fps for ten seconds', v.codec_name === 'h264' && v.width === 360 && v.height === 640 && Number(v.nb_frames) === 150, `${v.width}x${v.height} ${v.nb_frames} frames`);
    const attached = await json('POST', `${scenePath}/attach`, { revision: rev });
    await ok('POST', `/assets/${attached.assetId}/approve`);
    const asset = await json('GET', `/assets/${attached.assetId}`);
    const sceneAsset = engine.list(pid, { kind: 'scene_asset' }).find((a) => a.scene_id === asset.params.scene_id);
    await approve(sceneAsset.id);
    report.scene_asset = { id: sceneAsset.id, asset: attached.assetId };
  });

  // ---- audio: real local speech, footsteps at the real contacts, wind bed, exact loudness ----
  await step('narration, footsteps and ambience', async () => {
    writeFileSync(join(out, 'spoken.txt'), report.narration_text);
    ff(['-f', 'lavfi', '-i', 'flite=textfile=spoken.txt:voice=slt', 'spoken-raw.wav']);
    const raw = Number(probe(join(out, 'spoken-raw.wav')).format.duration);
    const target = DURATION - 0.3;
    const ratio = Math.min(2, Math.max(0.5, raw / target));
    ff(['-i', 'spoken-raw.wav', '-af', `atempo=${ratio},apad,atrim=duration=${target}`, '-ar', '44100', 'narration.wav']);
    report.narration = { raw_seconds: Number(raw.toFixed(2)), tempo: Number(ratio.toFixed(2)), engine: 'FFmpeg flite (slt), local' };
    const audioId = one('audio').id;
    await ok('POST', `/artifacts/${audioId}/narration/import`, { path: join(out, 'narration.wav'), name: 'Spoken narration (local flite)' });
    ff(['-f', 'lavfi', '-i', 'anoisesrc=color=brown:amplitude=0.9:duration=0.14:seed=7', '-af', 'lowpass=f=420,afade=t=out:st=0.04:d=0.1', '-ar', '44100', 'step.wav']);
    ff(['-f', 'lavfi', '-i', `anoisesrc=color=pink:amplitude=0.18:duration=${DURATION}:seed=5912`, '-af', 'lowpass=f=410,highpass=f=38,afade=t=in:st=0:d=0.3', '-ar', '44100', 'wind.wav']);
    const lic = { type: 'own', commercial_use: 'yes' };
    const stepClip = await json('POST', `/projects/${pid}/audio/import`, { path: join(out, 'step.wav'), kind: 'sfx', name: 'Footstep (generated)', license: lic });
    const wind = await json('POST', `/projects/${pid}/audio/import`, { path: join(out, 'wind.wav'), kind: 'music', name: 'Forest wind (generated)', license: lic });
    // footsteps go exactly where the rig's feet land in the final motion
    const rec = await latest();
    const d = parseArtwork(rec.svg);
    const m = readMotion(rec.animation, d);
    const contacts = footContacts(d, m, readRig(rec.rig, d, m), { fps: 30 }).contacts;
    report.footsteps = contacts.map((c) => c.t);
    check('footsteps found at the real foot contacts', contacts.length >= 3, contacts.map((c) => c.t).join(', '));
    const mix = { ambience: [{ clip_id: wind.id, gain_db: -18, fade_in: 0.3, fade_out: 0.6 }], sfx: contacts.map((c) => ({ clip_id: stepClip.id, at: c.t, gain_db: -8 })), loudness: { enabled: true, target_lufs: -16, two_pass: true } };
    await ok('PUT', `/artifacts/${audioId}/mix`, { mix });
    await approve(audioId);
  });
  await step('captions', async () => {
    const cap = one('caption').id;
    await ok('POST', `/artifacts/${cap}/captions/align`, { method: 'heuristic' });
    const c = await json('GET', `/artifacts/${cap}`);
    const fonts = await json('GET', '/fonts');
    const font = fonts.find((f) => ['DejaVu Sans', 'Arial', 'Liberation Sans'].includes(f.family)) ?? fonts[0];
    await ok('PUT', `/artifacts/${cap}/content`, { content: { ...c.content, style: { ...c.content.style, font_family: font.family } } });
    await approve(cap);
  });

  // ---- compose, final render, QC ----
  const finalPath = await step('compose and render the final video', async () => {
    const comp = one('composition');
    await ok('POST', `/artifacts/${comp.id}/build-timeline`, {});
    const tl = (await json('GET', `/artifacts/${comp.id}`)).content;
    check('timeline has the animated scene, narration, ambience and the footsteps', tl.scenes.length === 1 && tl.scenes[0].asset.kind === 'video' && tl.audio.mix.sfx.length >= 3 && tl.audio.ambience?.length === 1, `${tl.audio.mix.sfx.length} footsteps`);
    check('timeline duration matches the narration', Math.abs(tl.duration - (DURATION - 0.3 + 0.4)) < 0.6 || Math.abs(tl.duration - DURATION) < 1, `${tl.duration}s`);
    await approve(comp.id);
    const rendered = await json('POST', `/artifacts/${comp.id}/render`, { variants: ['captioned'] });
    const rel = rendered.renders[0];
    report.render = { id: rel.id, seconds: rel.duration_seconds, bytes: rel.bytes, sha256: rel.sha256 };
    return { path: join(root, rel.rel_path), id: rel.id };
  });
  const info = probe(finalPath.path);
  const fv = info.streams.find((s) => s.codec_type === 'video');
  check('final video is 1080x1920 H.264 30 fps with AAC audio', fv.codec_name === 'h264' && fv.width === 1080 && fv.height === 1920 && fv.avg_frame_rate === '30/1' && info.streams.some((s) => s.codec_name === 'aac'));
  const qc = await step('quality check of the final video', async () => {
    const q = await json('POST', `/renders/${finalPath.id}/qc`);
    const j = await waitJob(q.id, 5 * 60_000);
    const stored = (await json('GET', `/renders/${finalPath.id}/qc`)).report;
    report.qc = { passed: stored?.passed, loudness_lufs: stored?.metrics.loudness_lufs, true_peak_db: stored?.metrics.true_peak_db, motion_mean: stored?.metrics.motion_mean, findings: stored?.findings.map((f) => `${f.severity}:${f.id}`) };
    check('quality check ran and found no errors', j.state === 'succeeded' && stored?.passed === true, JSON.stringify(report.qc.findings));
    check('loudness is normalized to about -16 LUFS', Math.abs(stored.metrics.loudness_lufs + 16) <= 1.5, `${stored.metrics.loudness_lufs} LUFS`);
    check('motion is visible on screen', stored.metrics.motion_mean > 0.3, `mean frame difference ${stored.metrics.motion_mean}`);
    return stored;
  });

  // ---- E2E-02: analyse the actual rendered frames ----
  await step('analyse rendered frames', async () => {
    const W = 270, H = 480;
    const raw = execFileSync(ffmpegBinary(), ['-v', 'error', '-i', finalPath.path, '-vf', `fps=2,scale=${W}:${H}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 256 * 1024 * 1024 });
    const n = Math.floor(raw.length / (W * H * 3));
    const frame = (i) => raw.subarray(i * W * H * 3, (i + 1) * W * H * 3);
    const diff = (a, b) => { let s = 0; for (let k = 0; k < a.length; k += 3) s += Math.abs(a[k] - b[k]) + Math.abs(a[k + 1] - b[k + 1]) + Math.abs(a[k + 2] - b[k + 2]); return s / (a.length / 3) / 3; };
    // the traveler's red cape (#c33) is a unique colour: where it is tells where the traveler is
    const cape = (f) => { let sx = 0, c = 0; for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const k = (y * W + x) * 3; if (f[k] > 150 && f[k + 1] < 90 && f[k + 2] < 90) { sx += x; c++; } } return c > 20 ? sx / c : null; };
    const xs = Array.from({ length: n }, (_, i) => cape(frame(i)));
    const seen = xs.filter((x) => x !== null);
    const diffs = Array.from({ length: n - 1 }, (_, i) => diff(frame(i), frame(i + 1)));
    writeFileSync(join(out, 'frames-summary.json'), JSON.stringify({ frames: n, capeX: xs, diffs }, null, 1));
    for (const i of [0, Math.floor(n / 2), n - 1]) writeFileSync(join(out, `final-frame-${i}.rgb`), frame(i));
    report.frames = { sampled: n, traveler_x_first: seen[0], traveler_x_last: seen.at(-1), min_change: Math.min(...diffs), max_change: Math.max(...diffs) };
    check('the traveler is visible and moves across the frame', seen.length >= n * 0.6 && seen.at(-1) - seen[0] > 15, `x ${seen[0]?.toFixed(0)} → ${seen.at(-1)?.toFixed(0)} of ${W}`);
    check('every half-second the picture changes (nothing is frozen)', Math.min(...diffs) > 0.15, `smallest change ${Math.min(...diffs).toFixed(2)}`);
    for (const t of [1, 3, 5, 7, 9]) ff(['-ss', String(t), '-i', finalPath.path, '-frames:v', '1', join(out, `final-${t}s.png`)]);
  });

  // ---- restart: reopen the database and prove approved work, checkpoints and records survived ----
  await step('restart and verify what survived', async () => {
    const snapshot = () => ({
      states: Object.fromEntries(engine.list(pid).filter((a) => ['research', 'script_base', 'storyboard', 'animation_direction', 'scene_asset', 'audio', 'caption', 'composition'].includes(a.kind)).map((a) => [a.kind, a.state])),
      versions: engine.list(pid).map((a) => [a.id, a.current_version_id]),
      jobs: db.prepare("SELECT kind, state FROM jobs WHERE project_id = ? ORDER BY id").all(pid).map((j) => `${j.kind}:${j.state}`),
      checkpoints: db.prepare('SELECT COUNT(*) AS n FROM job_checkpoints').get().n,
      usage: db.prepare('SELECT COUNT(*) AS n FROM ai_usage').get().n,
      qc: db.prepare('SELECT COUNT(*) AS n FROM render_qc').get().n,
    });
    const before = JSON.stringify(snapshot());
    const finalSha = sha(finalPath.path);
    await app.close(); db.close();
    db = openDb(dbPath); engine = new Engine(db); app = makeApp();
    const after = JSON.stringify(snapshot());
    check('approved artifacts, versions, jobs, checkpoints, usage and QC records survive a restart', before === after, after.length < 600 ? after : `${after.length} bytes of state identical`);
    const rec = (await json('GET', animations))[0];
    check('the approved animation and its artwork approval survive', rec.state === 'attached' && rec.artworkApproved === true && rec.revision === rev);
    check('the rendered final video file is unchanged', sha(finalPath.path) === finalSha);
    const st = await json('GET', `/projects/${pid}/scene-status`);
    check('scene status after the restart is in step with its plan and approvals', st.scenes[0].state === 'approved', JSON.stringify(st.scenes[0].stale));
    report.scene_status_stale = st.scenes[0].stale;
    const usage = await json('GET', '/ai/usage');
    report.ai_usage = usage.summary;
  });
} catch (e) {
  check('run completed', false, String(e.message ?? e).slice(0, 600));
  report.error = String(e.stack ?? e).slice(0, 1500);
}

clearInterval(sampler);
const wall = (performance.now() - t0) / 1000;
const cpu = childCpuSeconds() + process.cpuUsage().user / 1e6 + process.cpuUsage().system / 1e6 - cpu0;
report.resources = { wall_seconds: Number(wall.toFixed(1)), cpu_seconds: Number(cpu.toFixed(1)), cpu_cores_used_avg: Number((cpu / wall).toFixed(2)), peak_total_rss_mb: Math.round(peakTotalKb / 1024), peak_single_process_mb: Math.round(peakOneKb / 1024), peak_single_process: peakOneName, machine: { cores: Number(execFileSync('nproc', { encoding: 'utf8' })), node: process.version } };
report.finished = new Date().toISOString();
report.passed = report.checks.every((c) => c.ok);
writeFileSync(join(out, 'forest-report.json'), JSON.stringify(report, null, 2));
console.log(`\n${report.checks.filter((c) => c.ok).length}/${report.checks.length} checks passed. Wall ${report.resources.wall_seconds}s, CPU ${report.resources.cpu_seconds}s, peak memory ${report.resources.peak_total_rss_mb} MB (largest process ${report.resources.peak_single_process} ${report.resources.peak_single_process_mb} MB).`);
await app.close();
process.exit(report.passed ? 0 : 1);
