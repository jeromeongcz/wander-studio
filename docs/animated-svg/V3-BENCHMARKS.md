# V3 animation engine on the CPU: measured cost, limits and quality reductions (V3-REN-01 / REN-02)

Run: `WANDER_ROOT=<scratch> node scripts/benchmark-animation.mjs <out-dir>`. Raw numbers: `V3-BENCHMARK.json`.
Machine: 4 cores, Intel Xeon 2.1 GHz, Node 22, FFmpeg encode with libx264. Rasterizer: resvg (CPU). One run, no repeats.

## Scenes
- **forest**: the acceptance scene: 50 groups, 40 tracks (walk, character, environment, camera).
- **heavy**: a synthetic stress scene: 200 groups, 80 tracks of 78 keys each (the engine's maximum).

## Full renders (real frames, real encode, 9:16)
| Scene | Preset | Size | fps | Clip | Wall | CPU | Peak memory (all processes) | Per frame |
|---|---|---|---|---|---|---|---|---|
| forest | draft | 360x640 | 15 | 10 s | 8.0 s | 2.3 s | 297 MB | 53 ms |
| forest | preview | 480x854 | 24 | 4 s | 6.2 s | 2.4 s | 367 MB | 65 ms |
| forest | balanced | 720x1280 | 24 | 4 s | 9.9 s | 4.8 s | 528 MB | 103 ms |
| forest | professional | 1080x1920 | 30 | 2 s | 10.2 s | 5.1 s | 864 MB | 169 ms |
| heavy | draft | 360x640 | 15 | 10 s | 7.9 s | 1.9 s | 402 MB | 53 ms |
| heavy | preview | 480x854 | 24 | 4 s | 5.7 s | 1.8 s | 435 MB | 60 ms |
| heavy | balanced | 720x1280 | 24 | 4 s | 8.1 s | 3.9 s | 526 MB | 85 ms |

Reading it: a draft render runs faster than real time (0.8x); balanced is about 2.5x and professional about 5x real time for this
scene, so a 60 s professional clip would take on the order of five minutes and under 1 GB. The cost is dominated by rasterizing and
encoding, not by motion: the maximum-complexity scene (200 groups, 80 full tracks) costs no more per frame than the forest.
Wall time is higher than CPU time because frames are written to disk and encoded as separate steps, not because of waiting on other work.

## Where the time goes (per call)
- Compile the forest's motion spec: 2.6 ms. The heavy scene's 80 tracks: 0.6 ms.
- Build one frame's SVG: 0.14 ms (10 KB) for the forest, 0.30 ms (32 KB) for the heavy scene.
- 12 physics items (6 springs, 6 drops) over a 60 s clip: 11 ms. 24 environment effects over 60 s: 0.13 ms.
- So everything the engine adds before rasterizing is under 1% of a frame; the rest is resvg and FFmpeg.

## Bounded complexity (refused, with a clear error, not slowed down)
80 tracks per scene and 80 keys per track (81 tracks: `VALIDATION`), 12 physics items, 24 environment effects, 12 character
interactions of 8, 60 s per scene (61 s: `ANIMATION_TIMING`), a pixel-frame budget (4K at 60 fps for 10 s: refused, `ANIMATION_SIZE`), 512 MiB of temporary frames.
Every effect is seeded and deterministic: the same inputs give the same frames (tested for each effect).

## Graceful quality reductions, always explicit
The five render presets (draft 360p/15 fps, preview 480p/24, balanced 720p/24, professional 1080p/30, ultra 2160p/30) are chosen by
the person; nothing lowers quality silently. If a request exceeds the budget it is refused with the reason and what to change
(shorter, lower resolution or frame rate). Previews are cached and served as proxies; composition proxies render smaller and never replace masters (tested).
Cancelling stops the render at the next frame and cleans every partial file (tested).

## Preview versus final (REN-02)
`test/preview-final-consistency.test.ts` renders the forest scene to MP4 and compares the preview still at four moments with the same
frame decoded from the video: the mean difference is 1.8 out of 255 (worst 1.9), which is video compression only; the stills at different times differ, so the check compares real pictures.

## Not measured / not verified
- **Chromium backend:** it could not start in this container ("could not start with its sandbox"), so only resvg was timed. The renderer falls back to resvg in `auto` mode, and an explicit Chromium request fails closed, as designed (existing tests).
- **Apple Silicon and hardware encoders (REN-03):** not available here.
- One machine, one run each; no variance, no long (multi-minute) clip, no multi-scene composition timing beyond the existing tests.
- 1080p timings use a 2 s clip and 720p a 4 s clip, so the multi-minute figures are extrapolated from per-frame cost and are marked as such.

## A longer run (V2 REN-04)
Run: `node scripts/benchmark-long.mjs <out-dir>`; raw numbers `V3-BENCHMARK-LONG.json`. Same machine (4 cores), one run.
- **A 60-second layered scene** (the forest scene's 50 groups and effects compiled for 60 s; the walk finishes early, every other effect keeps running), 720x1280 at 24 fps, resvg: **1440 frames in 127.6 s wall, 49.9 s CPU, 396 MB peak, 3.6 MB file**, about 89 ms a frame, 2.1x real time. This agrees with the shorter runs (103 ms a frame at the same preset), so cost scales with frames, not with clip length.
- **A 180-second final encode** (that clip three times, standing in for three scenes) scaled to 1080x1920 at 30 fps with an audio bed, libx264 fast, crf 20: **75.6 s wall, 277.8 s CPU (about 3.7 cores busy), 21 MB output**. The encoder uses all four cores, so a final render is CPU-bound and about 0.4x real time here.
- **Not measured:** memory of the final encode (the measuring loop could not sample while the encode blocked it), output quality beyond the file size, and a real multi-scene composition through the whole render service (this encode is representative of its encode step, not the whole pipeline). Output quality was not judged; see the forest acceptance run for frames that were looked at.
