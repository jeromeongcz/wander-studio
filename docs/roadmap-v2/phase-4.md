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

## Render reliability and queue follow-up

The implementation extends the existing cache, render scheduler and SQLite job runner. Per-key in-process flights deduplicate builds across cache instances. Each caller can cancel independently; a cancelled writer drains before a replacement starts. Cleanup is serialized against cache readers/publication, ignores symlink directories and protects active renders and cache files referenced by recoverable checkpoints. Limits are soft when retained work exceeds the cap; project assets and master renders are outside pruning.

Apple Silicon (`darwin/arm64`) automatically selects VideoToolbox, subject to an actual runtime encode probe and output verification. `WANDER_H264_ENCODER=cpu` forces libx264. Explicit hardware selections remain supported; failed probe/encoding falls back to CPU, while cancellation does not launch a replacement encode. Native device compatibility/performance is **unverified**. This selection supersedes the baseline CPU-default statement above on Apple Silicon only.

Backend controls (production UI remains Phase 5):

- `GET/PUT /render/queue/settings`: durable concurrency (1–4, default 1), minimum free disk/memory bytes, optional normalized one-minute CPU load ceiling (`maxCpuLoad`), Node RSS ceiling (`maxProcessRssBytes`), `resourceRetryMs`, `providerCooldownMs`, `cacheMaxBytes` and `cacheTtlDays`. CPU/RSS controls are admission checks, not OS-enforced quotas; FFmpeg child memory is not included in Node RSS. Null disables optional caps/cleanup limits. Free disk/memory defaults remain 256/128 MiB unless configured.
- `POST /jobs` accepts priority (-100–100); `POST /jobs/:id/priority` changes a queued job. Jobs expose durable queue metadata. Equivalent active composition/batch requests return the existing ID; overlapping composition targets serialize. Other job kinds retain exclusive execution. Paused jobs retain their target reservation for deduplication but do not occupy a worker.
- `POST /jobs/:id/pause` requests pause after the current render stage finishes. `POST /jobs/:id/resume` continues the same job after it has paused. Only composition and batch renders support pause; other kinds return an explanation. Existing cancellation, checkpoints and explicit retry/repair endpoints remain in use. Interrupted running work becomes failed on restart and requires explicit retry; queued and paused work persists. Watchdog/cancelled operations retain their slot until actual exit.
- Verified mix, scene and master checkpoints replay without encoding. Missing/corrupt retained files stop with `CHECKPOINT_INVALID`; explicit repair repeats that stage and its suffix. Composition revisions invalidate queued/resumed work. Existing final-render approval/reopen guards remain in place.
- Structured `RATE_LIMITED` failures persist provider-specific cooldowns (OpenRouter HTTP 429 preserves Retry-After); unrelated local renders can proceed. Failed provider calls are never automatically replayed. Providers that cannot expose a structured rate-limit signal retain ordinary explicit recovery.

Verification for this follow-up: **33 distinct targeted tests passed**, including the seven cache/encoder policy tests, ten queue/API/provider tests, two mocked render-pipeline recovery tests, thirteen affected job-reliability tests and one existing scheduler test. The recovery pipeline tests use file/encoder doubles, not native hardware. One final `npm run typecheck` passed for server and web. The API fixture was corrected to expect the existing 422 validation status and then passed. No production build, full regression suite, live-provider request or comprehensive benchmark was run; historical measurements above were not repeated.

Pending final verification:

- REN-03: native Apple Silicon runtime probe/encode, CPU override/fallback, cancellation and visual/stream quality.
- REN-04: opt-in `node scripts/complex-render-benchmark.mjs --run --out <directory>`; compare representative CPU and available hardware cold/warm multi-scene renders. Without `--run` it prints a plan and no results. The harness records OS/architecture/FFmpeg, timing, Node CPU/RSS, cache hits, encoder choices, stream/decode integrity and frame hashes. FFmpeg child peak memory and subjective/reference quality assessment require separate final verification. No benchmark results are claimed.
- QUE-01: real CPU-only end-to-end encoding with resource contention, cancellation/restart recovery and final integration. Portable fixtures verify scheduling and checkpoint behavior; they do not establish production throughput or hardware resource budgets.
- Production build, full regression suite and integration review, including composition/animation scheduler contention and SQLite sidecar compatibility with other phase branches.
- All earlier unchecked roadmap gates remain pending, including PR #23 live-provider/capability, settings/header browser checks and representative model benchmarks/recommendations, plus PR #24 motion/browser/integration gates. This work does not rerun their passing checks or mark them complete.
