import assert from 'node:assert/strict';
import test from 'node:test';
import { Resvg } from '@resvg/resvg-js';
import { drawFrame, parseArtwork, readMotion } from '../src/animation/model.ts';
import { addCharacters } from '../src/animation/motion-editor.ts';
import { compileCharacters } from '../src/animation/multi-character.ts';

// Mira on the left with an arm pointing right-down at rest; Tomas on the right; a rock between. Each is one group of plain shapes.
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300" width="400" height="300">
<g id="mira"><rect x="40" y="150" width="30" height="80" fill="#c33"/><g id="mira_arm"><rect x="70" y="160" width="40" height="8" fill="#c33"/></g></g>
<g id="tomas"><rect x="320" y="150" width="30" height="80" fill="#33c"/></g>
<g id="rock"><circle cx="200" cy="260" r="10" fill="#888"/></g>
<g id="blob"><rect width="10" height="10" transform="rotate(20)" fill="#000"/></g></svg>`;
const d = parseArtwork(svg);
const m = readMotion({ duration: 6, tracks: [{ target: 'rock', property: 'opacity', keys: [{ time: 0, value: 1 }, { time: 6, value: 1 }] }] }, d);
const tr = (t: { tracks: { target: string; property: string }[] }, id: string, p: string) => t.tracks.find((x) => x.target === id && x.property === p) as unknown as { keys: { time: number; value: number | [number, number] }[] };

test('approach: the actor slides toward the target and stops the requested gap short, then holds', () => {
  const { animation, report } = addCharacters(d, m, undefined, [{ kind: 'approach', actor: 'mira', target: 'tomas', start: 1, end: 3, gap: 50 }]);
  const k = tr(animation, 'mira', 'translate').keys;
  assert.deepEqual(k.map((x) => x.time), [0, 1, 3, 6]);
  // Mira spans x 40..110 (arm included): her centre is 75, half-width 35. Tomas starts at 320: she stops with her right edge at 270
  assert.deepEqual(k[2].value, [160, 0]);
  assert.deepEqual(k[3].value, [160, 0], 'and stays there');
  assert.match(report.items[0].detail, /right 160px toward tomas, stopping 50px short/);
});

test('reach: the arm turns about the shoulder to point at the target, holds and returns', () => {
  const { tracks } = compileCharacters(d, m, [{ kind: 'reach', actor: 'mira', arm: 'mira_arm', target: 'rock', start: 1, end: 2, hold: 1, pivot: [70, 164] }]);
  const k = tracks[0].keys;
  assert.equal(k[0].value, 0);
  const deg = k.find((x) => x.time === 2)!.value as number;
  // the rock (200, 260) is down and to the right of the shoulder (70, 164): atan2(96, 130) = 36.4 degrees, the arm rests at 0
  assert.ok(Math.abs(deg - 36.4) < 1.5, `points at the rock: ${deg}`);
  assert.equal(k.find((x) => x.time === 3)!.value, deg, 'held');
  assert.equal(k.find((x) => x.time === 4)!.value, 0, 'returned');
  assert.deepEqual(tracks[0].pivot, [70, 164]);
  // rendered: the arm tip really moves toward the rock
  const frame = (t: number) => new Resvg(drawFrame(d, readMotion({ duration: 6, tracks: tracks as never }, d), t, 400, 300)).render();
  const lowest = (t: number) => { const { pixels, width, height } = frame(t); let y1 = 0; for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) { const p = (y * width + x) * 4; if (pixels[p] === 204 && pixels[p + 1] === 51 && x > 100) y1 = Math.max(y1, y); } return y1; };
  assert.ok(lowest(2.5) > lowest(0) + 10, 'the red arm now reaches lower, toward the rock');
});

test('pass: two characters swap places and arc apart; invalid or unmeasurable requests are refused', () => {
  const { animation } = addCharacters(d, m, undefined, [{ kind: 'pass', a: 'mira', b: 'tomas', start: 1, end: 5, offset: 40 }]);
  const a = tr(animation, 'mira', 'translate').keys, b = tr(animation, 'tomas', 'translate').keys;
  const dx = (320 + 335 > 0 ? (335 - 75) : 0);
  assert.deepEqual(a.at(-1)!.value, [dx, 0]);
  assert.deepEqual(b.at(-1)!.value, [-dx, 0]);
  assert.equal((a[2].value as [number, number])[1], -40, 'one arcs up');
  assert.equal((b[2].value as [number, number])[1], 40, 'the other down');
  assert.throws(() => compileCharacters(d, m, [{ kind: 'approach', actor: 'mira', target: 'blob', start: 0, end: 2 }]), /cannot be measured/);
  assert.throws(() => compileCharacters(d, m, [{ kind: 'approach', actor: 'mira', target: 'tomas', start: 2, end: 2 }]), /end after/);
  assert.throws(() => compileCharacters(d, m, [{ kind: 'approach', actor: 'rock', target: 'tomas', start: 0, end: 2, gap: 5 }, { kind: 'approach', actor: 'rock', target: 'tomas', start: 0, end: 2 }]), /already has a translate track/);
  assert.throws(() => compileCharacters(d, m, [{ kind: 'reach', actor: 'mira', arm: 'mira_arm', target: 'tomas', start: 0, end: 1 }]), /shoulder pivot/);
  assert.throws(() => compileCharacters(d, m, [{ kind: 'reach', actor: 'mira', arm: 'mira_arm', target: 'rock', start: 0, end: 1, pivot: [110, 164], limit: 10 }]), /too far round/);
  assert.throws(() => compileCharacters(d, m, [{ kind: 'dance' }]), /approach, a reach, a pass, a push, a separate, a face or a swap/);
  assert.throws(() => compileCharacters(d, m, []), /1–8/);
});

test('face and swap: a second copy of the art replaces the first at one moment, repeating its movement', () => {
  const art = parseArtwork(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300" width="400" height="300">
    <g id="mira"><rect x="40" y="150" width="30" height="80" fill="#c33"/></g><g id="mira_left"><rect x="40" y="150" width="30" height="80" fill="#e66"/></g>
    <g id="tree_back"><rect x="200" y="100" width="20" height="130" fill="#252"/></g><g id="tree_front"><rect x="200" y="100" width="20" height="130" fill="#363"/></g></svg>`);
  const base = readMotion({ duration: 6, tracks: [{ target: 'mira', property: 'translate', keys: [{ time: 0, value: [0, 0] }, { time: 6, value: [100, 0], ease: 'smooth' }] }] }, art);
  const { animation, report } = addCharacters(art, base, undefined, [{ kind: 'face', actor: 'mira', mirror: 'mira_left', at: 3 }, { kind: 'swap', hide: 'tree_back', show: 'tree_front', at: 4 }]);
  const shown = (t: number, id: string) => new RegExp(`id="${id}"[^>]*display="inline"`).test(drawFrame(art, animation, t, 400, 300));
  assert.ok(shown(1, 'mira') && !shown(1, 'mira_left'));
  assert.ok(!shown(3.5, 'mira') && shown(3.5, 'mira_left'));
  assert.ok(shown(3.5, 'tree_back') && !shown(3.5, 'tree_front'));
  assert.ok(!shown(4.5, 'tree_back') && shown(4.5, 'tree_front'));
  const copy = animation.tracks.find((x) => x.target === 'mira_left' && x.property === 'translate');
  assert.deepEqual(copy?.keys.map((k) => k.value), [[0, 0], [100, 0]], 'the mirrored copy follows the same path');
  assert.match(report.items[0].detail, /replaces mira at 3.0s and repeats its movement/);
  assert.throws(() => compileCharacters(art, base, [{ kind: 'swap', hide: 'tree_back', show: 'tree_back', at: 1 }]), /different groups/);
});

test('push: the prop slides and rolls, then rests where it stopped; refused when it cannot be measured', () => {
  const { animation, report } = addCharacters(d, m, undefined, [{ kind: 'push', actor: 'mira', prop: 'rock', start: 1, end: 3, distance: 90, spin: 360 }]);
  const slide = tr(animation, 'rock', 'translate').keys, roll = tr(animation, 'rock', 'rotate') as unknown as { keys: { time: number; value: number }[]; pivot: number[] };
  assert.deepEqual(slide.map((k) => k.time), [0, 1, 3, 6]);
  assert.deepEqual(slide[2].value, [90, 0]);
  assert.deepEqual(slide[3].value, [90, 0], 'and rests there');
  assert.equal(roll.keys[2].value, 360);
  assert.deepEqual(roll.pivot, [200, 260], 'rolls about its own centre');
  assert.match(report.items[0].detail, /pushes rock 90px right and it rolls 360°/);
  assert.throws(() => compileCharacters(d, m, [{ kind: 'push', actor: 'mira', prop: 'rock', start: 0, end: 1, distance: 0 }]), /at least 1px/);
  assert.throws(() => compileCharacters(d, m, [{ kind: 'push', actor: 'mira', prop: 'blob', start: 0, end: 1, distance: 50, spin: 90 }]), /cannot be measured/);
});

test('separate: two characters that would collide are kept apart, only while they would overlap, with a smooth nudge', async () => {
  const { inspectShapes, boxSeries } = await import('../src/animation/shape-inspect.ts');
  const overlapping = (m: ReturnType<typeof readMotion>) => { const ts = Array.from({ length: 49 }, (_, i) => i / 8); const b = boxSeries(d, m, ['mira', 'tomas'], ts); return ts.filter((_, i) => { const A = b.get('mira')![i], B = b.get('tomas')![i]; return Math.min(A.x1, B.x1) > Math.max(A.x0, B.x0) && Math.min(A.y1, B.y1) > Math.max(A.y0, B.y0); }).length; };
  const slide = (target: string, to: [number, number], t1 = 4) => ({ target, property: 'translate', keys: [{ time: 0, value: [0, 0] }, { time: t1, value: to, ease: 'smooth' }] });
  const base = readMotion({ duration: 6, tracks: [slide('mira', [240, 0])] }, d);
  assert.ok(overlapping(base) > 5, 'without the edit they pass through each other');
  const { animation, report } = addCharacters(d, base, undefined, [{ kind: 'separate', a: 'mira', b: 'tomas', margin: 6 }]);
  assert.equal(overlapping(animation), 0, 'afterwards they never overlap');
  assert.ok(!inspectShapes(d, animation).some((f) => f.id.startsWith('overlap')));
  const keys = tr(animation, 'tomas', 'translate').keys;
  assert.equal((keys[0].value as [number, number])[0], 0, 'tomas starts where he was drawn');
  assert.ok((keys.at(-1)!.value as [number, number])[0] > 20, 'and ends nudged out of her way');
  const steps = keys.slice(1).map((k, i) => Math.abs((k.value as [number, number])[0] - (keys[i].value as [number, number])[0]));
  assert.ok(Math.max(...steps) < 30, `a smooth nudge, not a jump: ${Math.max(...steps)}px per sample`);
  assert.match(report.items[0].detail, /tomas is nudged away from mira by up to \d+px, only while they would overlap/);
  assert.equal(tr(animation, 'mira', 'translate').keys.length, 2, 'the other character is untouched');
  // refusals
  assert.throws(() => addCharacters(d, readMotion({ duration: 6, tracks: [slide('mira', [10, 0])] }, d), undefined, [{ kind: 'separate', a: 'mira', b: 'tomas' }]), /nothing to separate/);
  assert.throws(() => addCharacters(d, base, undefined, [{ kind: 'separate', a: 'mira', b: 'tomas', max: 5 }]), /more than 5px/);
  assert.throws(() => addCharacters(d, base, undefined, [{ kind: 'separate', a: 'mira', b: 'mira' }]), /Two different/);
  assert.throws(() => addCharacters(d, base, undefined, [{ kind: 'separate', a: 'mira', b: 'blob' }]), /cannot be measured/);
  // an existing path of the second character is kept and nudged, not replaced
  const both = readMotion({ duration: 6, tracks: [slide('mira', [240, 0]), slide('tomas', [0, -30])] }, d);
  const nudged = addCharacters(d, both, undefined, [{ kind: 'separate', a: 'mira', b: 'tomas' }]).animation;
  assert.equal(nudged.tracks.filter((t) => t.target === 'tomas' && t.property === 'translate').length, 1);
  assert.ok((tr(nudged, 'tomas', 'translate').keys.at(-1)!.value as [number, number])[1] < -29, 'his own upward path is still there');
});
