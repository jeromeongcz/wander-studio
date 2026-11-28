# Roadmap v2 implementation audit

Audit date: 2026-11-29 (Asia/Manila). Integration baseline: a64e929.

The roadmap is an acceptance checklist, not evidence that branch scaffolding is implemented. Preserve existing functionality while extending each subsystem. Phase work remains on its assigned branch; integration and main have not been modified.

| Phase | Existing implementation | Gaps and verification needed |
| --- | --- | --- |
| 1A | Three initial commits add serialized atomic settings, video-model restoration and no automatic fallback | Credential-safe API/errors/logs, DNS-aware SSRF checks, full-body download deadlines, settings validation/publication order, provider/model pinning across multi-request batches, automated security regressions |
| 1B | SQLite jobs, serial heavy queue, progress/cancel/retry; Animated SVG revision checks and stage deadlines | Persistent per-stage outputs and validation, safe targeted resume, restart history, watchdog behavior, retry classification and limits, ownership validation and render recovery integration |
| 2 | Scene generation controls, optional passes, revision limits, stage time/returned-byte budgets | Provider usage/cost metadata, actual token budgets, quality profiles, adaptive passes, prompt/reference caching and explicit model routing tests |
| 3 | Animated SVG timeline, keyframes, rigs, IK, walking, dialogue and deterministic frame sampling | Measured visible motion amplification, motion validation/presets/constraints and secondary motion/parallax regression acceptance |
| 4 | CPU SVG rasterizer, draft render presets, cached composition scenes | Cache integrity/reuse proofs, scheduling/resource checks, proxy preview integration, SVG optimization and measured benchmarks |
| 5 | Storyboard editing, assets/library, style settings, audio/mix and composition UI | Full roadmap workflow acceptance covering multi-shot editing, continuity, editor and quality inspector |
| 6 | Responsive web app, project ZIP archives/restores, thumbnail/publishing kits, optional still motion | Authenticated mobile access and end-to-end backup/recovery and publishing preparation verification |
| 7 | Server tests, typechecks, existing service decomposition | Incremental extraction, structured redacted logging, portable regressions and maintenance documentation; ongoing across phases |

## Initial verification

`npm ci` installed the locked dependencies. Server and web typechecks passed before edits. The original full suite had five failures: three stale tests assuming the bundled resvg renderer was absent, a macOS speech acceptance test running on Linux, and a thumbnail text test assuming Arial Black was installed. These are recorded as baseline failures, not attributed to new implementation.

## Dependency policy

Open phase PRs against `develop/roadmap-v2`. Dependent work may include tested prerequisite commits on its own feature branch while integration approval is pending. Refresh branches after approved integration merges. Never mark downstream phases complete merely because a foundation API or existing partial feature exists. Never merge main without user approval.

## Delivered branch status

- Phase 1A is implemented and locally verified on `feature/security-hardening`, PR #7, targeting integration. No integration or main merge has occurred.
- Phase 1B project-job recovery is implemented on `feature/job-reliability-recovery`, including Phase 1A prerequisites. Its implementation notes identify the remaining standalone Research Studio checkpoint gap, and the master checkbox stays open.
- Phases 2–7 have not been implemented by this execution. Existing features listed above do not constitute completion of those phases. Full provider usage/token budgeting and deterministic motion amplification remain outstanding priorities after Phase 1B.
