// A native renderer crash must never take the app down with it.
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { rasterizeSvg, steadyFrame } from '../src/animation/safe-raster.ts';
import { renderAnimatedSvg } from '../src/animation/render.ts';
import { parseArtwork } from '../src/animation/model.ts';

// Two filtered strokes in a faded group moved by a fractional amount: resvg 2.6.2 panics on this (geom.rs).
const crashing = (move: string) => `<svg viewBox="0 0 1080 1920" width="360" height="640" xmlns="http://www.w3.org/2000/svg"><defs><filter id="f" x="-40%" y="-20%" width="180%" height="140%"><feTurbulence type="fractalNoise" baseFrequency="0.02" numOctaves="2" seed="3" result="n"/><feDisplacementMap in="SourceGraphic" in2="n" scale="22" xChannelSelector="R" yChannelSelector="G" result="d"/><feGaussianBlur in="d" stdDeviation="2.5"/></filter></defs><g transform="${move}" opacity="0.4076"><path d="M 300 960 C 260 990 230 1030 240 1070 C 248 1100 280 1110 300 1095" fill="none" stroke="#fff" stroke-width="10" filter="url(#f)"/><path d="M 780 610 C 820 560 870 520 910 460 C 930 430 920 400 896 392" fill="none" stroke="#fff" stroke-width="6" filter="url(#f)"/></g></svg>`;
const plain = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64"><rect width="64" height="64" fill="#336699"/></svg>';

test('a drawing that crashes the renderer is drawn again with whole-unit moves', async () => {
  const image = await rasterizeSvg(crashing('translate(0 -118.4711)'), { pixels: true });
  assert.deepEqual([image.width, image.height], [360, 640]);
  assert.ok(image.pixels!.some((v, i) => i % 4 === 3 && v > 0), 'the strokes are drawn');
});

test('a drawing that cannot be drawn is an ordinary error, and the next one still draws', async () => {
  // written as a matrix, the move is left alone, so the renderer crashes both times
  await assert.rejects(rasterizeSvg(crashing('matrix(1 0 0 1 0 -118.4711)')), { code: 'ANIMATION_FRAME' });
  const image = await rasterizeSvg(plain);
  assert.equal(image.width, 64);
  assert.equal(image.png.subarray(1, 4).toString(), 'PNG');
  await assert.rejects(rasterizeSvg('<svg'), /SVG|parse|error/i);
  await assert.rejects(rasterizeSvg(plain, { signal: AbortSignal.abort() }), { code: 'CANCELLED' });
});

test('only moves are rounded when steadying a frame', () => {
  assert.equal(steadyFrame('<g transform="translate(1.6 -2.4) rotate(3.5)"/><g transform="translate(7.5)"/>'), '<g transform="translate(2 -2) rotate(3.5)"/><g transform="translate(8)"/>');
  assert.equal(steadyFrame(plain), null);
});

test('an MP4 render passes through a crashing frame', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wander-safe-raster-'));
  try {
    const result = await renderAnimatedSvg({ outputPath: join(dir, 'clip.mp4'), width: 360, height: 640, fps: 15, durationSeconds: 0.2, backend: 'resvg', assertSafeSvg: parseArtwork, frameAt: () => crashing('translate(0 -118.4711)') });
    assert.equal(result.frames, 3);
    assert.ok((await stat(result.outputPath)).size > 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
