import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ffprobeBinary } from '../src/media.ts';
import { judge, parseBlack, parseFrozen, parseLoudness, parseSilent, qcRender } from '../src/render/qc.ts';
import type { QcMetrics } from '../src/render/qc.ts';

const FFPROBE = ffprobeBinary();
const FFMPEG = join(dirname(FFPROBE), 'ffmpeg');
const bins = { ffmpeg: FFMPEG, ffprobe: FFPROBE };
let dir = '';
before(() => { dir = mkdtempSync(join(tmpdir(), 'wander-qc-')); });
after(() => rmSync(dir, { recursive: true, force: true }));

const clip = (name: string, video: string, audio: string | null, secs = 4) => {
  const out = join(dir, name);
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `${video}${video.includes('=') ? ':' : '='}s=320x240:r=30:d=${secs}`];
  if (audio) args.push('-f', 'lavfi', '-i', audio);
  args.push('-t', String(secs), '-pix_fmt', 'yuv420p', ...(audio ? ['-c:a', 'aac'] : ['-an']), out);
  execFileSync(FFMPEG, args);
  return out;
};
const expected = (over: Record<string, unknown> = {}) => ({ duration: 4, width: 320, height: 240, fps: 30, has_audio: true, ...over });

test('parsers read real ffmpeg detector output', () => {
  assert.deepEqual(parseBlack('[blackdetect @ 0x1] black_start:1.5 black_end:3 black_duration:1.5'), [{ start: 1.5, end: 3 }]);
  assert.deepEqual(parseFrozen('[freezedetect @ 0x1] lavfi.freezedetect.freeze_start: 2\n[freezedetect @ 0x1] lavfi.freezedetect.freeze_duration: 3\n[freezedetect @ 0x1] lavfi.freezedetect.freeze_end: 5'), [{ start: 2, end: 5 }]);
  assert.deepEqual(parseFrozen('lavfi.freezedetect.freeze_start: 6'), [{ start: 6, end: Infinity }]);
  assert.deepEqual(parseSilent('silence_start: 1.2\nsilence_end: 4.1 | silence_duration: 2.9'), [{ start: 1.2, end: 4.1 }]);
  assert.deepEqual(parseLoudness('x\n[Parsed_ebur128_1 @ 1] Summary:\n  Integrated loudness:\n    I:         -16.2 LUFS\n  True peak:\n    Peak:      -2.5 dBFS'), { lufs: -16.2, peak: -2.5 });
  assert.deepEqual(parseLoudness('no summary'), { lufs: null, peak: null });
});

const base: QcMetrics = { duration: 4, width: 320, height: 240, fps: 30, has_audio_stream: true, black: [], frozen: [], silent: [], loudness_lufs: -16, true_peak_db: -3 };
test('judge: a good measurement has no findings; each problem is reported with its severity', () => {
  assert.deepEqual(judge(base, expected()), []);
  const ids = (m: Partial<QcMetrics>, x = expected()) => judge({ ...base, ...m }, x).map((f) => `${f.severity}:${f.id.split(':')[0]}`);
  assert.deepEqual(ids({ duration: 6 }), ['error:duration']);
  assert.deepEqual(ids({ width: 100 }), ['error:size']);
  assert.deepEqual(ids({ has_audio_stream: false }), ['error:no-audio']);
  assert.deepEqual(ids({ black: [{ start: 1, end: 1.6 }] }), ['warn:black']);
  assert.deepEqual(ids({ black: [{ start: 1, end: 3.5 }] }), ['error:black']);
  assert.deepEqual(ids({ frozen: [{ start: 0, end: 2 }] }), ['info:frozen']);
  assert.deepEqual(ids({ frozen: [{ start: 0, end: 10 }] }), ['warn:frozen']);
  assert.deepEqual(ids({ silent: [{ start: 0, end: 4 }] }), ['error:all-silent']);
  assert.deepEqual(ids({ silent: [{ start: 0, end: 3.2 }] }).includes('warn:silent'), true);
  assert.deepEqual(ids({ loudness_lufs: -5 }), ['warn:loud']);
  assert.deepEqual(ids({ true_peak_db: 0.5 }), ['error:clipping']);
  assert.deepEqual(ids({ true_peak_db: -0.5 }), ['warn:peak']);
  assert.deepEqual(ids({ has_audio_stream: false }, expected({ has_audio: false })), []);
});

test('real video: black picture with a tone is caught as blank frames; the rest measures sensibly', async () => {
  const f = clip('black.mp4', 'color=c=black', 'sine=frequency=440:duration=4');
  const r = await qcRender(f, expected(), bins);
  assert.equal(r.metrics.width, 320);
  assert.ok(Math.abs((r.metrics.duration ?? 0) - 4) < 0.3);
  assert.equal(r.metrics.has_audio_stream, true);
  assert.ok(r.metrics.black.length >= 1);
  assert.ok(r.findings.some((x) => x.id.startsWith('black') && x.severity === 'error'));
  assert.equal(r.passed, false);
  assert.ok(r.metrics.loudness_lufs !== null && r.metrics.loudness_lufs < 0, 'loudness was measured');
  assert.ok(r.metrics.true_peak_db !== null);
});

test('real video: moving picture with a tone passes with no errors', async () => {
  const f = clip('good.mp4', 'testsrc2', 'sine=frequency=300:duration=4');
  const r = await qcRender(f, expected(), bins);
  assert.equal(r.metrics.black.length, 0);
  assert.equal(r.findings.filter((x) => x.severity === 'error').length, 0, JSON.stringify(r.findings));
  assert.equal(r.passed, true);
});

test('real video: missing audio and silent audio are reported truthfully', async () => {
  const none = await qcRender(clip('noaudio.mp4', 'testsrc2', null), expected(), bins);
  assert.equal(none.metrics.has_audio_stream, false);
  assert.ok(none.findings.some((x) => x.id === 'no-audio'));
  const silent = await qcRender(clip('silent.mp4', 'testsrc2', 'anullsrc=r=44100:cl=mono'), expected(), bins);
  assert.ok(silent.findings.some((x) => x.id === 'all-silent'), JSON.stringify(silent.findings));
});

test('real video: a frozen picture and wrong expectations are reported; an unreadable file is a finding, not a crash', async () => {
  const frozen = await qcRender(clip('frozen.mp4', 'color=c=0x336699', 'sine=frequency=300:duration=4'), expected(), bins);
  assert.ok(frozen.findings.some((x) => x.id.startsWith('frozen')));
  const wrong = await qcRender(clip('wrong.mp4', 'testsrc2', 'sine=frequency=300:duration=4'), expected({ duration: 9, width: 1080, height: 1920 }), bins);
  assert.ok(wrong.findings.some((x) => x.id === 'duration') && wrong.findings.some((x) => x.id === 'size'));
  const bad = join(dir, 'bad.mp4');
  execFileSync('node', ['-e', `require('fs').writeFileSync(${JSON.stringify(bad)}, 'not a video')`]);
  const r = await qcRender(bad, expected(), bins);
  assert.equal(r.passed, false);
  assert.ok(r.findings.some((x) => x.id === 'unreadable'));
});

test('POST /renders/:id/qc runs as a job, stores the result with the render, dedupes, and refuses a missing file', async () => {
  const { Engine } = await import('../src/engine.ts');
  const { openDb } = await import('../src/db.ts');
  const { createProject } = await import('../src/pipeline.ts');
  const { buildApi } = await import('../src/api.ts');
  const { copyFileSync, mkdirSync } = await import('node:fs');
  const root = mkdtempSync(join(tmpdir(), 'wander-qc-api-'));
  try {
    const engine = new Engine(openDb());
    const pid = createProject(engine, { name: 'QC', languages: ['en'], formats: ['vertical_9x16'] });
    mkdirSync(join(root, 'exports'), { recursive: true });
    copyFileSync(clip('api.mp4', 'testsrc2', 'sine=frequency=300:duration=4'), join(root, 'exports', 'api.mp4'));
    const row = (id: string, rel: string) => engine.db.prepare(`INSERT INTO renders (id, project_id, lang_code, format, variant, rel_path, width, height, fps, duration_seconds, bytes, sha256, has_audio, timeline_hash, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, pid, 'en', 'vertical_9x16', 'clean', rel, 320, 240, 30, 4, 1, 'x', 1, 'h', new Date().toISOString());
    row('R1', 'exports/api.mp4');
    row('R2', 'exports/gone.mp4');
    const app = buildApi(engine, { root });
    assert.deepEqual((await app.inject({ method: 'GET', url: '/renders/R1/qc' })).json(), { report: null }, 'nothing is claimed before a check has run');
    const first = await app.inject({ method: 'POST', url: '/renders/R1/qc' });
    assert.equal(first.statusCode, 202, first.body);
    const again = await app.inject({ method: 'POST', url: '/renders/R1/qc' });
    assert.equal(again.json().id, first.json().id, 'a second request joins the running check instead of starting another');
    let report: any = null;
    for (let i = 0; i < 100 && !report; i++) { await new Promise((r) => setTimeout(r, 100)); report = (await app.inject({ method: 'GET', url: '/renders/R1/qc' })).json().report; }
    assert.ok(report, 'the result was stored');
    assert.equal(report.passed, true);
    assert.equal((engine.db.prepare("SELECT state FROM jobs WHERE id = ?").get(first.json().id) as { state: string }).state, 'succeeded');
    assert.equal((await app.inject({ method: 'POST', url: '/renders/R2/qc' })).statusCode, 404);
    assert.equal((await app.inject({ method: 'POST', url: '/renders/nope/qc' })).statusCode, 404);
    assert.equal((await app.inject({ method: 'GET', url: '/renders/R2/qc' })).json().report, null);
    await app.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a cancelled check is reported as cancelled, never as a result', async () => {
  const f = clip('cancel.mp4', 'testsrc2', 'sine=frequency=300:duration=4');
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => qcRender(f, expected(), bins, ac.signal), (e: any) => e.code === 'CANCELLED');
});
