import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspectTimeline } from '../src/render/inspect.ts';

const scene = (i: number, over: Record<string, unknown> = {}) => ({
  scene_id: `s${i}`, index: i, title: `S${i}`, start: i * 4, duration: 4, timing_source: 'audio',
  asset: { id: `a${i}`, sha256: `h${i}`, rel_path: 'x.png', kind: 'image', width: 10, height: 10 }, focal: { x: .5, y: .5 },
  camera: { movement: 'static' }, transition_in: { type: 'cut', duration: 0 }, ...over,
});
const tl = (over: Record<string, unknown> = {}) => ({
  version: 1, lang: 'en', format: { id: 'v', width: 2, height: 2, fps: 30 }, duration: 8, scenes: [scene(0), scene(1)],
  captions: { enabled: true, style: {}, words: [{ text: 'a', start: 0, end: 1, section_id: 'x' }], placement: [] },
  audio: { chunks: [{ clip_id: 'c', rel_path: 'n.wav', start: 0, duration: 8 }], narration_total: 8, mix: {}, music: [], sfx: [] },
  overrides: {}, source: {}, ...over,
}) as never;

test('a clean timeline has no findings beyond the loudness suggestion', () => {
  assert.deepEqual(inspectTimeline(tl()).map((f) => f.id), ['loudness-off']);
  const on = tl({ audio: { chunks: [{ clip_id: 'c', rel_path: 'n.wav', start: 0, duration: 8 }], narration_total: 8, mix: { loudness: { enabled: true } }, music: [], sfx: [] } });
  assert.deepEqual(inspectTimeline(on), []);
});

test('scene findings carry the scene, time and the step that fixes them', () => {
  const f = inspectTimeline(tl({ scenes: [scene(0, { asset: null }), scene(1, { duration: 0.5, timing_source: 'estimate' }), scene(2, { duration: 14 })] }));
  const byId = Object.fromEntries(f.map((x) => [x.id, x]));
  assert.equal(byId['no-asset:s0'].severity, 'error');
  assert.deepEqual(byId['no-asset:s0'].fix, { kind: 'stage', stage: 'visuals', label: 'Add its visual' });
  assert.equal(byId['short:s1'].at, 4);
  assert.ok(byId['estimate:s1'] && byId['long:s2']);
  assert.equal(f[0].severity, 'error', 'errors sort first');
});

test('animated clip shorter than the scene and repeated pictures are flagged', () => {
  const same = { id: 'a', sha256: 'same', rel_path: 'x', kind: 'video', width: 1, height: 1 };
  const f = inspectTimeline(tl({ scenes: [scene(0, { asset: { ...same, animated: { camera_baked: false, duration_seconds: 2 } } }), scene(1, { asset: same })] }));
  assert.ok(f.some((x) => x.id === 'clip-short:s0'));
  assert.ok(f.some((x) => x.id === 'repeat:s1'));
});

test('caption and narration problems', () => {
  const f = inspectTimeline(tl({ captions: { enabled: true, style: {}, words: [{ text: 'a', start: 20, end: 21, section_id: 'x' }], placement: [] }, audio: { chunks: [{ clip_id: 'c', rel_path: 'n', start: 0, duration: 12 }], narration_total: 12, mix: {}, music: [], sfx: [] } }));
  assert.ok(f.some((x) => x.id === 'captions-late' && x.at === 8));
  assert.ok(f.some((x) => x.id === 'narration-overrun'));
  assert.ok(inspectTimeline(tl({ captions: { enabled: false, style: {}, words: [], placement: [] } })).some((x) => x.id === 'captions-off'));
});

test('mix findings offer a corrected mix without touching the original', () => {
  const mix = { narration_gain_db: 9, music: [{ clip_id: 'm', gain_db: -3 }], sfx: [{ clip_id: 'x', at: 99 }, { clip_id: 'y', at: 2 }] };
  const input = tl({ audio: { chunks: [{ clip_id: 'c', rel_path: 'n', start: 0, duration: 8 }], narration_total: 8, mix, music: [], sfx: [] } });
  const f = inspectTimeline(input);
  const fix = (id: string) => (f.find((x) => x.id === id)!.fix as { mix: any }).mix;
  assert.equal(fix('narration-loud').narration_gain_db, 0);
  assert.equal(fix('music-loud').ducking.enabled, true);
  assert.deepEqual(fix('sfx-outside').sfx, [{ clip_id: 'y', at: 2 }]);
  assert.equal(mix.sfx.length, 2, 'input mix is not mutated');
});

test('readability, pacing, transition and platform checks are measured from the timeline', () => {
  const words = (n: number, perSecond: number) => Array.from({ length: n }, (_, i) => ({ text: 'w', start: i / perSecond, end: (i + 0.8) / perSecond, section_id: 'x' }));
  const ids = (o: Record<string, unknown>) => inspectTimeline(tl(o)).map((f) => f.id);
  const style = { font_scale: 1, color: '#FFFFFF', stroke_color: '#000000', stroke_width: 0.08, pill: { enabled: false } };
  const cap = (over: Record<string, unknown>, ws = words(30, 2)) => ({ captions: { enabled: true, style: { ...style, ...over }, words: ws, placement: [] } });
  assert.ok(!ids(cap({})).some((i) => i.startsWith('captions-') && !['captions-off', 'captions-late'].includes(i)), 'good captions raise nothing');
  assert.ok(ids(cap({ font_scale: 0.4 })).includes('captions-small'));
  assert.ok(ids(cap({ color: '#EEEEEE', stroke_color: '#DDDDDD' })).includes('captions-contrast'));
  assert.ok(!ids(cap({ color: '#EEEEEE', stroke_color: '#DDDDDD', pill: { enabled: true } })).includes('captions-contrast'), 'a pill background fixes it');
  assert.ok(ids(cap({}, words(60, 5))).includes('pace-fast'), 'about 300 words a minute');
  assert.ok(ids(cap({}, words(30, 1))).includes('pace-slow'));
  assert.ok(!ids(cap({}, words(30, 2.5))).some((i) => i.startsWith('pace-')), 'about 150 a minute is fine');
  const long = ids({ scenes: [scene(0), scene(1, { transition_in: { type: 'fade', duration: 3 } })] });
  assert.ok(long.includes('transition-long:s1'));
  assert.ok(!ids({ scenes: [scene(0), scene(1, { transition_in: { type: 'fade', duration: 0.6 } })] }).some((i) => i.startsWith('transition-long')));
  const v = (w: number, h: number, duration: number) => ids({ format: { id: 'v', width: w, height: h, fps: 30 }, duration });
  assert.ok(v(1080, 1920, 90).includes('long-for-short-form'));
  assert.ok(!v(1920, 1080, 90).includes('long-for-short-form'), 'horizontal video is not short-form');
  assert.ok(v(1081, 1920, 30).includes('odd-size'));
});
