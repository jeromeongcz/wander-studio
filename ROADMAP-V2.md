# Wander Studio — roadmap v2

Status: planned; branch creation is not implementation. Keep main unchanged. Integrate reviewed and tested phase branches into develop/roadmap-v2 in dependency order.

## Phase 1A — feature/security-hardening

- [ ] Credential redaction and secure storage; SSRF and download deadlines; explicit provider selection and pinned configuration; atomic settings and startup restoration.

### Phase 1A review follow-up (fix/phase-1a-security-review)

- [ ] SEC-01 (high priority, potential exposure): sanitize progress messages before database persistence; test with synthetic secrets.
- [ ] SEC-02 (medium): schema-validate persisted settings and provider fields; test malformed values and safe startup recovery.
- [ ] SEC-03 (medium): scope credential-safe serialization and diagnostic redaction without altering legitimate project content; test both secrecy and content fidelity.
- [ ] SEC-04 (medium, enhancement): evaluate OS keychain storage and migration, preserving a documented secure fallback.
- [ ] SEC-05 (medium): audit special-use IPv4/IPv6 ranges and test DNS/redirect handling.

## Phase 1B — feature/job-reliability-recovery

- [ ] Persistent checkpoints, stage resume, error classification, bounded retries, cancellation, restart recovery, watchdog, resource checks, targeted repair, job manager and render recovery.

## Phase 2 — feature/ai-token-optimization

- [ ] Usage metadata and budgets, quality profiles, adaptive multi-pass, prompt/reference caching, explicit model routing.

## Phase 3 — feature/animation-engine-v2

- [ ] Deterministic motion amplification, motion validation, timeline, keyframes, rig constraints, presets, secondary motion, parallax.

### Phase 3 review follow-up (fix/phase-3-motion-review)

- [ ] ANI-01 (medium): transformed bounding-box checks, safe-area constraints and clipping warnings; preserve intentional off-screen motion.
- [ ] ANI-02 (medium): explicit background/middle-ground/foreground assignments for parallax; validate layer ordering.
- [ ] ANI-03 (medium, enhancement): automatic motion visibility scoring using representative rendered frames.
- [ ] ANI-04 (medium, enhancement): collision and overlapping-layer detection with warnings for unintended intersections.

## Phase 4 — feature/render-optimization

- [ ] Proxy previews, cache integrity and reuse, SVG optimization, hardware-aware encoding, resource scheduling, benchmarks.

### Phase 4 review follow-up (fix/phase-4-render-review)

- [ ] REN-01 (medium, potential concurrency issue): per-cache-key locking and request deduplication; test concurrent writers, cancellation and interrupted publication.
- [ ] REN-02 (medium, enhancement): cache cleanup and configurable storage limits; protect active renders.
- [ ] REN-03 (medium, verification): verify hardware acceleration on Apple Silicon, including CPU fallback.
- [ ] REN-04 (medium, verification): benchmark longer complex multi-scene videos; record environment, timing, memory and output quality.

## Phase 5 — feature/production-workflow

- [ ] Storyboard and multi-shot editing, continuity, reusable library, visual style, sound design, video editor, quality inspector.

## Phase 6 — feature/platform-expansion

- [ ] Authenticated mobile access, responsive UI, backup and recovery, thumbnails, optional image-to-video, publishing preparation.

## Phase 7 — refactor/code-quality

- [ ] Incremental modularization, automated tests, structured redacted logs, documentation and regression checks.

## Gates
Audit existing code first; preserve approved assets and human approval; no silent provider fallback; CPU-only support; benchmark before claiming improvements; test recovery and cancellation; do not mark complete without tests. Phase 7 is ongoing. Rebase or merge integration changes into dependent branches before implementation.

## Review follow-up gates (2026-11-29)

Source: static review of PRs #7, #10 and #11. Findings are pending reproduction/verification where applicable; prior test results are not new test runs. Prioritize SEC-01 through SEC-03, ANI-01 through ANI-02 and REN-01 before Phase 5 and final integration into animated-svg. Schedule remaining enhancements and platform verification explicitly. Add targeted regression tests, run typechecks, production build and full test suite; document skips and limitations. Preserve existing phase completion history and do not infer merge status from implementation status. Review fixes on their dedicated branches and synchronize with integration before merging.
