# Wander Studio — roadmap v2

Status: Phase 1A implemented and locally verified; integration review pending. Phase 1B project-job recovery is implemented and locally verified; its remaining scope is listed below. Phase 2 has a partial implementation. Phase 3 is implemented and locally verified. Phase 4 is implemented and locally verified. Phases 5–7 remain planned. Keep main unchanged. Integrate reviewed and tested phase branches into develop/roadmap-v2 in dependency order.

## Phase 1A — feature/security-hardening

- [x] Credential redaction and secure storage; SSRF and download deadlines; explicit provider selection and pinned configuration; atomic settings and startup restoration.

Verification (2026-11-29): server/web typechecks and production web build pass; full suite **264 passed, 0 failed, 3 capability skips** (267 total). See `docs/roadmap-v2/phase-1a.md` for coverage/limits and `docs/roadmap-v2/audit.md` for the phase audit. Integration approval remains pending.

## Phase 1B — feature/job-reliability-recovery

- [ ] Persistent checkpoints, stage resume, error classification, bounded retries, cancellation, restart recovery, watchdog, resource checks, targeted repair, job manager and render recovery.

Verification (2026-11-29, Linux / Node 24.22.3): server/web typechecks and production build pass; full suite **275 passed, 0 failed, 3 capability skips** (278 total).

Verified Phase 1B implementation: durable response checkpoints, explicit resume/repair, integrity checks, ownership/provider pinning, bounded safe retries, cancellation/watchdog handling, resource admission and recovery controls. See `docs/roadmap-v2/phase-1b.md` for tests and limitations. **The full Phase 1B checkbox remains open** because standalone Research Studio batches still lack durable per-response resume. Integration approval is also pending.

## Phase 2 — feature/ai-token-optimization

- [ ] Usage metadata and budgets, quality profiles, adaptive multi-pass, prompt/reference caching, explicit model routing.

Phase 2 currently covers provider-scoped model overrides, optional Animated SVG text output caps, and provider-reported usage for supported text requests. Adaptive passes, prompt/reference caching, aggregate budgets and broader usage reporting remain open. See `docs/roadmap-v2/phase-2.md`.

## Phase 3 — feature/animation-engine-v2

- [x] Deterministic motion amplification, motion validation, timeline, keyframes, rig constraints, presets, secondary motion, parallax.

Phase 3 adds local motion strengthening, numeric keyframe editing and undo, rig-aware bounds, and local float, sway, and parallax presets. A six-second CPU preview fixture measured 6 pixels of subject travel before amplification and 24 pixels at 4×. Server and web typechecks and production build passed. Full suite: **290 passed, 0 failed, 3 capability skips**. See `docs/roadmap-v2/phase-3.md`. Integration review is pending.

## Phase 4 — feature/render-optimization

- [x] Proxy previews, cache integrity and reuse, SVG optimization, hardware-aware encoding, resource scheduling, benchmarks.

Phase 4 uses smaller composition proxies, verified render caches, shared render scheduling, static SVG serialization reuse and optional hardware encoding for composition masters. A CPU fixture measured 859 ms for the cold full-size frame, 277 ms for the cold proxy, and 2 ms for a repeat proxy. Typechecks and the production build passed. Full suite: **295 passed, 0 failed, 3 capability skips**. See `docs/roadmap-v2/phase-4.md`. Integration review is pending.

## Phase 5 — feature/production-workflow

- [ ] Storyboard and multi-shot editing, continuity, reusable library, visual style, sound design, video editor, quality inspector.

## Phase 6 — feature/platform-expansion

- [ ] Authenticated mobile access, responsive UI, backup and recovery, thumbnails, optional image-to-video, publishing preparation.

## Phase 7 — refactor/code-quality

- [ ] Incremental modularization, automated tests, structured redacted logs, documentation and regression checks.

## Gates
Audit existing code first; preserve approved assets and human approval; no silent provider fallback; CPU-only support; benchmark before claiming improvements; test recovery and cancellation; do not mark complete without tests. Phase 7 is ongoing. Rebase or merge integration changes into dependent branches before implementation.
