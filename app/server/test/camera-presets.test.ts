import assert from 'node:assert/strict';
import test from 'node:test';
import { drawFrame, parseArtwork, readMotion } from '../src/animation/model.ts';
import { DEPTHS, SHOTS, SHOT_RULES, compileCamera } from '../src/animation/camera-presets.ts';

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 600">
  <g id="sky"><rect width="400" height="300" fill="#9cf"/></g><g id="hills"><path d="M0 300Q200 200 400 300V400H0z" fill="#5a5"/></g><g id="trees"><path d="M100 250h20v100h-20z" fill="#363"/></g><g id="grass"><path d="M0 500h400v100H0z" fill="#4b4"/></g>
  <g id="nested"><g id="inner"><path d="M0 0h5v5H0z" fill="#000"/></g></g>
</svg>`;
const art = parseArtwork(svg);
const duration = 5;
const layers = [{ target: 'sky', depth: 'background' }, { target: 'hills', depth: 'middle' }, { target: 'grass', depth: 'foreground' }];
const tx = (m: ReturnType<typeof readMotion>, id: string, t: number) => Number(/translate\(([-\d.]+)/.exec(parseArtwork(drawFrame(art, m, t, 400, 600)).ids.get(id)?.attr.transform ?? '')?.[1] ?? 0);
const scaleOf = (m: ReturnType<typeof readMotion>, id: string, t: number) => Number(/scale\(([-\d.]+)/.exec(parseArtwork(drawFrame(art, m, t, 400, 600)).ids.get(id)?.attr.transform ?? '')?.[1] ?? 1);

test('near layers travel further than far ones, in proportion to their depth', () => {
  const m = readMotion({ duration, camera: { parallax: { layers, travel: 0.2, direction: 'left_to_right' } } }, art);
  const bg = tx(m, 'sky', 5), mid = tx(m, 'hills', 5), fg = tx(m, 'grass', 5);
  assert.ok(Math.abs(bg - -400 * 0.2 * DEPTHS.background) < 0.01 && Math.abs(mid - -400 * 0.2 * DEPTHS.middle) < 0.01 && Math.abs(fg - -400 * 0.2 * DEPTHS.foreground) < 0.01, `${bg} ${mid} ${fg}`);
  assert.ok(Math.abs(fg) > Math.abs(mid) && Math.abs(mid) > Math.abs(bg));
  assert.equal(tx(m, 'grass', 0), 0, 'every layer starts in place');
  assert.ok(Math.abs(tx(m, 'grass', 2.5) - fg / 2) < 8, 'and moves smoothly between');
  const back = readMotion({ duration, camera: { parallax: { layers, travel: 0.2, direction: 'right_to_left' } } }, art);
  assert.ok(tx(back, 'grass', 5) > 0, 'the other direction reverses it');
  const custom = readMotion({ duration, camera: { parallax: { layers: [{ target: 'trees', depth: 0.8 }], travel: 0.1 } } }, art);
  assert.ok(Math.abs(tx(custom, 'trees', 5) - -400 * 0.1 * 0.8) < 0.01, 'a number sets the depth exactly');
});

test('vertical moves use the picture height, and a push in grows near layers about the centre while far ones barely change', () => {
  const up = readMotion({ duration, camera: { parallax: { layers, travel: 0.1, direction: 'up' } } }, art);
  const ty = (id: string) => Number(/translate\(([-\d.]+) ([-\d.]+)\)/.exec(parseArtwork(drawFrame(art, up, 5, 400, 600)).ids.get(id)?.attr.transform ?? '')?.[2]);
  assert.ok(Math.abs(ty('grass') - -600 * 0.1) < 0.01);
  const push = readMotion({ duration, camera: { parallax: { shot: 'push_in', layers } } }, art);
  assert.ok(scaleOf(push, 'grass', 5) > 1.17 && scaleOf(push, 'grass', 5) < 1.19, `foreground grows: ${scaleOf(push, 'grass', 5)}`);
  assert.ok(scaleOf(push, 'sky', 5) < 1.03, 'background hardly changes');
  assert.equal(scaleOf(push, 'grass', 0), 1);
  const pull = readMotion({ duration, camera: { parallax: { shot: 'pull_back', layers } } }, art);
  assert.ok(scaleOf(pull, 'grass', 5) < 0.9, 'pull back shrinks the near layer');
  const pivot = push.tracks.find((t) => t.property === 'scale')!.pivot;
  assert.deepEqual(pivot, [200, 300], 'about the centre of the picture');
});

test('named shots are fixed settings, handheld is repeatable and steady at both ends, and the same spec gives the same tracks', () => {
  assert.deepEqual([...SHOTS].sort(), ['establishing', 'handheld', 'pull_back', 'push_in']);
  assert.ok(SHOT_RULES.establishing.travel > 0 && SHOT_RULES.push_in.zoom > 0 && SHOT_RULES.handheld.shake > 0);
  const est = readMotion({ duration, camera: { parallax: { shot: 'establishing', layers } } }, art);
  assert.ok(Math.abs(tx(est, 'grass', 5)) > 40, 'a wide drift');
  const shaky = (seed: number) => readMotion({ duration, camera: { parallax: { shot: 'handheld', layers, seed } } }, art);
  const a = shaky(3), b = shaky(3), c = shaky(4);
  assert.equal(JSON.stringify(a.tracks), JSON.stringify(b.tracks));
  assert.notEqual(JSON.stringify(a.tracks), JSON.stringify(c.tracks));
  const grass = a.tracks.find((t) => t.target === 'grass' && t.property === 'translate')!;
  assert.ok(grass.keys.length <= 80);
  assert.ok(Math.abs((grass.keys[0].value as number[])[0]) < 1e-9, 'starts steady');
  assert.ok(Math.abs((grass.keys.at(-1)!.value as number[])[1]) < 1.5, 'and ends steady, apart from the small travel');
  const amp = (id: string) => Math.max(...a.tracks.find((t) => t.target === id && t.property === 'translate')!.keys.map((k) => Math.abs((k.value as number[])[1])));
  assert.ok(amp('grass') > amp('sky') * 2, 'near layers shake more than far ones');
  assert.ok(a.tracks.filter((t) => t.target === 'grass' && t.property === 'translate').length === 1, 'shake and travel share one translate track');
});

test('bad camera specs are refused clearly', () => {
  const refuses = (camera: unknown, re: RegExp) => assert.throws(() => readMotion({ duration, camera }, art), re);
  refuses({}, /object|parallax/);
  refuses({ parallax: { layers: [] } }, /1–12/);
  refuses({ parallax: { layers: [{ target: 'inner', depth: 'middle' }] } }, /top-level/);
  refuses({ parallax: { layers: [{ target: 'ghost', depth: 'middle' }] } }, /not a named SVG group/);
  refuses({ parallax: { layers: [{ target: 'sky', depth: 'far' }] } }, /depth is/);
  refuses({ parallax: { layers: [{ target: 'sky', depth: 2 }] } }, /layer depth/);
  refuses({ parallax: { layers: [{ target: 'sky', depth: 0.1 }, { target: 'sky', depth: 0.5 }] } }, /twice/);
  refuses({ parallax: { shot: 'crash_zoom', layers } }, /one of/);
  refuses({ parallax: { layers, travel: 0.9 } }, /parallax travel/);
  refuses({ parallax: { layers, direction: 'sideways' } }, /direction is/);
  refuses({ parallax: { layers, travel: 0 } }, /some travel, zoom, shake or a path/);
  // an unknown easing is not refused: it falls back with a warning, so it never breaks preview or render
  const warnings: string[] = [];
  const eased = readMotion({ duration, camera: { parallax: { layers, easing: 'bounce' } } }, art, (w) => warnings.push(w));
  assert.equal(eased.tracks[0].keys.at(-1)!.ease, 'smooth');
  assert.match(warnings.join('\n'), /easing/i);
  assert.deepEqual(compileCamera(undefined, 5, art), []);
});

test('depth parallax coexists with other motion on different parts', () => {
  const base = readMotion({ duration, tracks: [{ target: 'trees', property: 'rotate', pivot: [110, 350], keys: [{ time: 0, value: 0 }, { time: 5, value: 3 }] }] }, art);
  const both = readMotion({ duration, tracks: base.tracks, camera: { parallax: { layers, travel: 0.1 } } }, art);
  assert.equal(both.tracks.length, base.tracks.length + 3);
  assert.deepEqual(both.tracks[0], base.tracks[0]);
});

test('a camera path follows a curve: layers move with the path, more for near layers, and come back when the path does', () => {
  const path = [{ time: 0, x: 0, y: 0 }, { time: 2, x: 0.2, y: 0.05 }, { time: 4, x: 0.2, y: -0.05 }, { time: 5, x: 0, y: 0 }];
  const m = readMotion({ duration, camera: { parallax: { layers, path } } }, art);
  const ty = (id: string, t: number) => Number(/translate\([-\d.]+[ ,]+([-\d.]+)/.exec(parseArtwork(drawFrame(art, m, t, 400, 600)).ids.get(id)?.attr.transform ?? '')?.[1] ?? 0);
  assert.ok(Math.abs(tx(m, 'grass', 2) - -400 * 0.2) < 0.5, 'the nearest layer moves the whole way at the first bend');
  assert.ok(Math.abs(tx(m, 'sky', 2) - -400 * 0.2 * DEPTHS.background) < 0.5, 'a far layer a fraction of it');
  assert.ok(ty('grass', 2) < 0 && ty('grass', 4) > 0, 'it curves: down first, then up');
  assert.equal(tx(m, 'grass', 5), 0, 'and ends where it began');
  assert.throws(() => readMotion({ duration, camera: { parallax: { layers, path: [{ time: 0, x: 0 }, { time: 1, x: 0 }] } } }, art), /must move somewhere/);
  assert.throws(() => readMotion({ duration, camera: { parallax: { layers, path: [{ time: 2, x: 0 }, { time: 1, x: 0.1 }] } } }, art), /times must increase/);
  assert.throws(() => readMotion({ duration, camera: { parallax: { layers, path, shake: 3 } } }, art), /cannot also shake/);
});
