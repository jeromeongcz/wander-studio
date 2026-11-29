import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Resvg } from '@resvg/resvg-js';
import { ffprobeBinary } from '../src/media.ts';
import { parseArtwork, prepareFrameRenderer, readMotion } from '../src/animation/model.ts';
import { renderAnimatedSvg, renderAnimatedSvgFrame } from '../src/animation/render.ts';
// @ts-expect-error plain data module shared with the acceptance run
import { forestSvg, MOTION_SPEC } from '../../../scripts/forest-art.mjs';

const FFMPEG = join(dirname(ffprobeBinary()), 'ffmpeg');

test('the preview still and the same moment of the finished video agree (resvg, forest scene, draft size)', { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wander-consistency-'));
  try {
    const d = parseArtwork(forestSvg());
    const m = readMotion(MOTION_SPEC, d); // the full 10 s scene; only its first 4 s are rendered
    const [w, h, fps] = [360, 640, 15];
    const mp4 = join(dir, 'scene.mp4');
    const frameAt = prepareFrameRenderer(d, m, w, h);
    await renderAnimatedSvg({ outputPath: mp4, width: w, height: h, fps, durationSeconds: 4, backend: 'resvg', frameAt, assertSafeSvg: parseArtwork });
    let worst = 0, total = 0;
    for (const t of [0, 1, 2.4, 3.8]) {
      const still = join(dir, `still-${t}.png`);
      await renderAnimatedSvgFrame({ svg: frameAt(t), outputPath: still, width: w, height: h, assertSafeSvg: parseArtwork, backend: 'resvg' } as never);
      const raw = execFileSync(FFMPEG, ['-v', 'error', '-i', mp4, '-vf', `select=eq(n\\,${Math.round(t * fps)})`, '-vsync', '0', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 64 * 1024 * 1024 });
      const ref = execFileSync(FFMPEG, ['-v', 'error', '-i', still, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 64 * 1024 * 1024 });
      assert.equal(raw.length, ref.length, 'same size');
      let sum = 0;
      for (let i = 0; i < raw.length; i++) sum += Math.abs(raw[i] - ref[i]);
      const mean = sum / raw.length;
      worst = Math.max(worst, mean); total += mean;
      assert.ok(mean < 6, `at ${t}s the preview and the video differ by ${mean.toFixed(2)}/255 on average`);
    }
    // the stills at different times really differ (the check is not comparing two blank images)
    const a = new Resvg(frameAt(0)).render().pixels, b = new Resvg(frameAt(3.8)).render().pixels;
    let moved = 0; for (let i = 0; i < a.length; i += 4) if (a[i] !== b[i]) moved++;
    assert.ok(moved > 500, `the scene changes over time: ${moved} pixels`);
    console.log(`preview vs video: worst mean difference ${worst.toFixed(2)}/255, average ${(total / 4).toFixed(2)}/255 (video compression only)`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
