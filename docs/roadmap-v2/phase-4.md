# Phase 4 — Render optimization

Status: implemented on the phase branch. Integration review is pending.

## Preview and render behavior

- Compose uses a 640 px long-edge proxy for paused preview frames and scene transition previews. Clips are produced at proxy resolution instead of encoding a full-size clip and then scaling it down. The paused preview has a full-resolution toggle. Masters still use the timeline's export dimensions and frame rate.
- Scene clips, audio mixes, generated sound effects and transition preview videos store size and SHA-256 verification records. Missing, incomplete and corrupt entries rebuild. Clip reuse checks the source against the timeline's recorded asset hash. Audio mix keys include source bytes, so changing an audio file invalidates the corresponding cached mix. Older intermediates without verification records rebuild on first use.
- Paused preview frames use a small in-memory cache keyed by clip digest and frame settings. It keeps up to 12 frames of at most 1 MB each, and exports and animated artwork stay outside of it.
- Composition and Animated SVG work share one heavy render slot. Waiting exports have priority over previews. The preview queue is bounded. A cancelled queued export never starts. A timeline revision that changes during the wait must be submitted again.
- Animated SVG exports serialize static XML subtrees once per render. Per-frame artwork safety validation remains in place. Regression tests compare the exact frame XML against the ordinary renderer.
- CPU H.264 remains the default. To opt into hardware for composition masters, set `WANDER_H264_ENCODER` to `h264_videotoolbox`, `h264_nvenc`, or `h264_qsv` before starting the API. FFmpeg must pass a short actual encode probe. If probing or encoding fails, the job uses libx264. The FFprobe verification and approval steps still run. Scene intermediates, previews and Animated SVG exports retain the CPU encoder.

## Verification

Run the portable CPU measurements with:

```sh
node --test app/server/test/render-optimization.test.ts
```

The benchmark fixture exercises a three-second portrait zoom at 30 fps. It measures the first requested frame, including its scene clip, at full and proxy size, and the repeat from cache. The SVG fixture measures serialization of 90 frames. It excludes rasterization and final video encoding. Timings describe this fixture and hardware only.

Hardware encode performance and quality require testing on a machine with the selected device. CPU tests cover rejection of unavailable encoders. A proxy uses fewer pixels and is intended for review while editing. It does not guarantee that fine detail matches the master.

Measured in an isolated run on Linux x64, Node 24.22.3 and FFmpeg 7.1.5:

| Fixture | Baseline | Phase 4 |
| --- | ---: | ---: |
| Cold portrait frame including clip encode | 859 ms at 1080×1920 | 277 ms at 360×640 |
| Repeat proxy frame | — | 2 ms |
| Serialize 90 SVG frames | 130 ms with ordinary serialization | 1 ms with prepared static XML |

Server and web typechecks and the production build passed. The full regression suite recorded 295 passed, zero failed, and three capability skips. The composition fixture also passed with VideoToolbox requested on this Linux FFmpeg build, which lacks that encoder, exercising the CPU fallback.
