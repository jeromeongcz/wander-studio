import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ffprobeBinary } from '../src/media.ts';
import { LOUDNESS, buildMixGraph, validateMixShape } from '../src/audio/mix.ts';
import type { MixSpec } from '../src/audio/mix.ts';
import { parseLoudness } from '../src/render/qc.ts';

const FFPROBE = ffprobeBinary();
const FFMPEG = join(dirname(FFPROBE), 'ffmpeg');
let dir = '';
let voice = '', bed = '', rain = '';
const ff = (...args: string[]) => execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'wander-aud-'));
  voice = join(dir, 'voice.wav'); bed = join(dir, 'bed.wav'); rain = join(dir, 'rain.wav');
  ff('-f', 'lavfi', '-i', 'sine=frequency=300:duration=4', '-af', 'volume=-30dB', voice); // a quiet voice
  ff('-f', 'lavfi', '-i', 'sine=frequency=110:duration=1', '-af', 'volume=-12dB', bed);
  ff('-f', 'lavfi', '-i', 'anoisesrc=color=pink:amplitude=0.5:duration=1:seed=3', rain); // a short noise to be looped
});
after(() => rmSync(dir, { recursive: true, force: true }));

/** Mix with the real graph and measure the result with ffmpeg itself. */
function mix(spec: MixSpec, ambience: boolean, secs = 4) {
  const g = buildMixGraph({ narration: [{ path: voice, start: 0 }], music: [], sfx: [], ambience: ambience ? [{ path: rain, spec: { clip_id: 'r', gain_db: -12, fade_in: 0.5, fade_out: 0.5 } }] : [], spec, duration: secs });
  const out = join(dir, `mix-${Math.random().toString(36).slice(2)}.wav`);
  ff(...g.inputs.flatMap((p) => ['-i', p]), '-filter_complex', g.filter, '-map', g.out, '-ar', '44100', '-ac', '2', '-c:a', 'pcm_s16le', out);
  const log = spawnSync(FFMPEG, ['-hide_banner', '-nostats', '-i', out, '-af', 'ebur128=peak=true:framelog=quiet', '-f', 'null', '-'], { encoding: 'utf8' }).stderr;
  const dur = Number(execFileSync(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', out], { encoding: 'utf8' }));
  return { graph: g, ...parseLoudness(log), dur };
}

test('validation accepts the new fields and rejects bad ones', () => {
  assert.ok(validateMixShape({ loudness: { enabled: true, target_lufs: -14 }, ambience: [{ clip_id: 'x', gain_db: -20, fade_in: 1 }] }));
  assert.throws(() => validateMixShape({ loudness: { enabled: true, target_lufs: 0 } }));
  assert.throws(() => validateMixShape({ loudness: { target_lufs: -14 } }));
  assert.throws(() => validateMixShape({ ambience: [{ gain_db: -20 }] }));
  assert.throws(() => validateMixShape({ ambience: [{ clip_id: 'x', gain_db: 6 }] }));
});

test('the graph is unchanged when the new options are off, and adds them only when asked', () => {
  const off = buildMixGraph({ narration: [{ path: voice, start: 0 }], music: [], sfx: [], spec: {}, duration: 4 });
  assert.ok(!off.filter.includes('loudnorm'));
  assert.ok(!off.filter.includes('aloop'));
  const on = buildMixGraph({ narration: [{ path: voice, start: 0 }], music: [], sfx: [], ambience: [{ path: rain, spec: { clip_id: 'r' } }], spec: { loudness: { enabled: true } }, duration: 4 });
  assert.ok(on.filter.includes(`loudnorm=I=${LOUDNESS.defaultTarget}`));
  assert.ok(on.filter.includes('aloop') && on.filter.includes('volume=-24dB'), 'ambience loops and defaults to a quiet level');
  assert.ok(on.filter.indexOf('loudnorm') < on.filter.indexOf('alimiter'), 'the limiter stays last');
  assert.equal(on.inputs.length, 2);
});

test('real mix: a quiet voice is brought to the target loudness, and untouched when normalization is off', () => {
  const raw = mix({}, false);
  assert.ok(raw.lufs !== null && raw.lufs < -35, `quiet voice stays quiet: ${raw.lufs}`);
  const norm = mix({ loudness: { enabled: true, target_lufs: -16 } }, false);
  assert.ok(norm.lufs !== null && Math.abs(norm.lufs - -16) <= 2, `normalized to about -16 LUFS: ${norm.lufs}`);
  assert.ok(norm.peak !== null && norm.peak <= -0.5, `no clipping: ${norm.peak}`);
  const other = mix({ loudness: { enabled: true, target_lufs: -23 } }, false);
  assert.ok(other.lufs !== null && Math.abs(other.lufs - -23) <= 2, `target is respected: ${other.lufs}`);
  assert.ok(Math.abs(norm.dur - 4) < 0.15, 'length is unchanged');
});

test('real mix: ambience loops to fill the video, stays the right length, and is audible under a silent voice', () => {
  const withBed = mix({}, true, 4);
  assert.ok(Math.abs(withBed.dur - 4) < 0.15, `a 1s bed fills 4s: ${withBed.dur}`);
  const without = mix({}, false, 4);
  assert.ok(withBed.lufs !== null && without.lufs !== null && withBed.lufs > without.lufs + 3, `the bed adds audible level: ${withBed.lufs} vs ${without.lufs}`);
});

test('API: ambience must be an imported music clip of this project, is licensed in the manifest, and loudness is validated', async () => {
  const { Engine } = await import('../src/engine.ts');
  const { openDb } = await import('../src/db.ts');
  const { buildApi } = await import('../src/api.ts');
  const root = mkdtempSync(join(tmpdir(), 'wander-aud-api-'));
  try {
    const engine = new Engine(openDb());
    const app = buildApi(engine, { root });
    const call = async (method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) => { const r = await app.inject({ method, url, payload: payload as never }); return { status: r.statusCode, json: r.body ? JSON.parse(r.body) : null }; };
    const pid = (await call('POST', '/projects', { name: 'Aud', category: 'Science', languages: ['en'], formats: ['vertical_9x16'] })).json.id as string;
    const lic = { type: 'cc0', commercial_use: 'yes' };
    const music = (await call('POST', `/projects/${pid}/audio/import`, { path: rain, kind: 'music', name: 'Rain bed', license: lic })).json;
    const sfx = (await call('POST', `/projects/${pid}/audio/import`, { path: bed, kind: 'sfx', name: 'Whoosh', license: lic })).json;
    const audio = engine.list(pid, { kind: 'audio' })[0];
    engine.saveVersion(audio.id, { chunks: [] }, { actor: 'system' });
    const put = (mix: unknown) => call('PUT', `/artifacts/${audio.id}/mix`, { mix });
    const ok = await put({ ambience: [{ clip_id: music.id, gain_db: -24, fade_in: 1 }], loudness: { enabled: true, target_lufs: -16 } });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.deepEqual((engine.getContent(audio.id) as any).mix.loudness, { enabled: true, target_lufs: -16 });
    assert.equal((await put({ ambience: [{ clip_id: sfx.id }] })).status, 422, 'an sfx clip is not an ambient bed');
    assert.equal((await put({ ambience: [{ clip_id: 'nope' }] })).status, 422);
    assert.equal((await put({ loudness: { enabled: true, target_lufs: 3 } })).status, 422);
    const manifest = JSON.stringify((await call('GET', `/projects/${pid}/license-manifest`)).json);
    assert.ok(manifest.includes('Rain bed'), 'the ambience clip is recorded in the licence manifest');
    await app.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

import { measureLoudnorm, parseLoudnormJson, twoPassFilter } from '../src/audio/loudness.ts';

test('loudnorm measurement is parsed from ffmpeg output, and unreadable output is refused', () => {
  const m = parseLoudnormJson('noise\n{\n\t"input_i" : "-31.20",\n\t"input_tp" : "-24.10",\n\t"input_lra" : "0.00",\n\t"input_thresh" : "-41.20",\n\t"output_i" : "-16.5",\n\t"target_offset" : "0.50"\n}\n');
  assert.deepEqual(m, { input_i: -31.2, input_tp: -24.1, input_lra: 0, input_thresh: -41.2, target_offset: 0.5 });
  assert.equal(parseLoudnormJson('no json here'), null);
  assert.equal(parseLoudnormJson('{ "input_i": "abc" }'), null);
  assert.ok(twoPassFilter(m!, -16).includes('measured_I=-31.2') && twoPassFilter(m!).includes('linear=true'));
});

test('real mix: two-pass normalization lands closer to the target than single pass, without clipping', async () => {
  const target = -16;
  const render = (spec: MixSpec, secondPass?: string) => {
    const g = buildMixGraph({ narration: [{ path: voice, start: 0 }], music: [], sfx: [], spec, duration: 4, secondPass });
    const out = join(dir, `tp-${Math.random().toString(36).slice(2)}.wav`);
    ff(...g.inputs.flatMap((p) => ['-i', p]), '-filter_complex', g.filter, '-map', g.out, '-ar', '44100', '-ac', '2', '-c:a', 'pcm_s16le', out);
    return out;
  };
  const lufs = (file: string) => parseLoudness(spawnSync(FFMPEG, ['-hide_banner', '-nostats', '-i', file, '-af', 'ebur128=peak=true:framelog=quiet', '-f', 'null', '-'], { encoding: 'utf8' }).stderr);
  const single = lufs(render({ loudness: { enabled: true, target_lufs: target } }));
  // two-pass: the graph without a second-pass filter is the unnormalized mix to measure
  const spec: MixSpec = { loudness: { enabled: true, target_lufs: target, two_pass: true } };
  const dry = render(spec);
  assert.ok(!buildMixGraph({ narration: [{ path: voice, start: 0 }], music: [], sfx: [], spec, duration: 4 }).filter.includes('loudnorm'), 'the measuring mix is not normalized');
  const measured = await measureLoudnorm(FFMPEG, dry, target);
  assert.ok(measured.input_i < -25, `the dry mix is quiet: ${measured.input_i}`);
  const two = lufs(render(spec, twoPassFilter(measured, target)));
  assert.ok(two.lufs !== null && single.lufs !== null);
  assert.ok(Math.abs(two.lufs! - target) <= 0.8, `two-pass is within 0.8 LU of ${target}: ${two.lufs}`);
  assert.ok(Math.abs(two.lufs! - target) <= Math.abs(single.lufs! - target) + 0.05, `and at least as close as single pass (${single.lufs})`);
  assert.ok(two.peak !== null && two.peak <= -0.5, `no clipping: ${two.peak}`);
  assert.throws(() => validateMixShape({ loudness: { enabled: true, two_pass: 'yes' } }));
  assert.ok(validateMixShape({ loudness: { enabled: true, two_pass: true } }));
});

test('per-scene music levels change the music only inside their stretch, measured on a real mix', () => {
  const tone = join(dir, 'tone.wav');
  ff('-f', 'lavfi', '-i', 'sine=frequency=220:duration=6', '-af', 'volume=-12dB', tone);
  const spec: MixSpec = { narration_gain_db: -40, ducking: { enabled: false }, music: [{ clip_id: 'm', gain_db: -10 }], music_scenes: [{ start: 2, end: 4, gain_db: -12 }] };
  assert.ok(validateMixShape(spec));
  assert.throws(() => validateMixShape({ music_scenes: [{ start: 3, end: 2, gain_db: -3 }] }), /end after/);
  assert.throws(() => validateMixShape({ music_scenes: [{ start: 0, end: 2, gain_db: -90 }] }));
  const g = buildMixGraph({ narration: [{ path: voice, start: 0 }], music: [{ path: tone, spec: spec.music![0] }], sfx: [], spec, duration: 6 });
  const out = join(dir, 'scenes.wav');
  ff(...g.inputs.flatMap((p) => ['-i', p]), '-filter_complex', g.filter, '-map', g.out, '-ar', '44100', '-ac', '2', '-c:a', 'pcm_s16le', out);
  const level = (from: number, len: number) => {
    const log = spawnSync(FFMPEG, ['-hide_banner', '-nostats', '-ss', String(from), '-t', String(len), '-i', out, '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' }).stderr;
    return Number(/mean_volume: (-?[\d.]+) dB/.exec(log)![1]);
  };
  const before = level(0.3, 1.4), inside = level(2.3, 1.4), after = level(4.3, 1.4);
  assert.ok(Math.abs(before - after) < 0.5, `outside the stretch the level is unchanged: ${before} vs ${after}`);
  assert.ok(Math.abs((before - inside) - 12) < 1, `inside it is 12 dB quieter: ${before - inside}`);
});
