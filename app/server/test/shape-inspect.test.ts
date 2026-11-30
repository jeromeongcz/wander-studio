import assert from 'node:assert/strict';
import test from 'node:test';
import { parseArtwork, readMotion } from '../src/animation/model.ts';
import { inspectShapes } from '../src/animation/shape-inspect.ts';

const art = parseArtwork(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300" width="400" height="300">
<g id="back"><rect width="400" height="300" fill="#9cf"/></g>
<g id="near"><rect x="60" y="120" width="40" height="60" fill="#c33"/></g>
<g id="far"><rect x="300" y="120" width="40" height="60" fill="#33c"/></g>
<g id="walker"><rect x="150" y="120" width="40" height="60" fill="#363"/></g></svg>`);
const run = (tracks: unknown[]) => inspectShapes(art, readMotion({ duration: 4, tracks }, art) as never).map((f) => f.id);
const slide = (target: string, to: [number, number]) => ({ target, property: 'translate', keys: [{ time: 0, value: [0, 0] }, { time: 4, value: to, ease: 'smooth' }] });

test('a part cut off by the picture edge is reported; an intentional exit is not', () => {
  assert.ok(run([slide('near', [-80, 0])]).includes('clipped:near'), 'half way off the left edge, then stays cut off');
  assert.ok(!run([slide('near', [-300, 0])]).some((i) => i.startsWith('clipped')), 'walking fully out of the picture is an exit, not clipping');
  assert.ok(!run([slide('back', [30, 0])]).some((i) => i.startsWith('clipped')), 'a backdrop is meant to overrun');
});

test('parts that are apart at rest but cover each other are reported; parts that already touch are not', () => {
  assert.ok(run([slide('near', [100, 0]), slide('walker', [-0, 0].map(() => 0) as [number, number])]).some((i) => i.startsWith('overlap:near:walker')), 'near slides over the walker');
  assert.ok(!run([slide('near', [0, 40])]).some((i) => i.startsWith('overlap')), 'moving without meeting anything');
});

test('a part that travels further but is drawn behind one that travels less is reported', () => {
  assert.ok(run([slide('near', [200, 0]), slide('far', [20, 0])]).some((i) => i.startsWith('layer-order:near:far')));
  assert.ok(!run([slide('near', [20, 0]), slide('far', [200, 0])]).some((i) => i.startsWith('layer-order')), 'the nearer one is drawn above');
});
