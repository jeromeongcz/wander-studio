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

### Phase 2 extension — Provider-aware workflow model and reasoning defaults

Implementation branch: feature/ai-token-optimization. Audit and extend existing routing and settings infrastructure; do not duplicate completed features.

- [ ] AI-DEF-01 — Add a new **Workflow Model & Reasoning Defaults** section inside Settings → AI Provider, below existing provider/authentication configuration. Preserve existing settings and credentials.
- [ ] AI-DEF-02 — Support Codex, Claude Code, OpenRouter and Ollama through shared provider adapters. Discover exact available model IDs, versions and capabilities via supported provider mechanisms; offer Refresh Available Models. Where discovery is unavailable, use a verified supported catalog and clearly disclose limitations. Luna/Sol/Astra version labels are illustrative, not assumed supported IDs.
- [ ] AI-DEF-03 — Provide selectable model and reasoning effort for every applicable workflow stage: research, fact-checking, script writing/refinement, scene breakdown, storyboard, visual direction, artwork, characters, backgrounds, props, rigging, motion planning, animation, visual/motion inspection, minor/complex corrections, captions and metadata. Map to actual workflow stages after auditing the code. Show only supported reasoning options (provider default, none, low, medium, high, extra high or provider-specific equivalents); disable unsupported controls with explanations.
- [ ] AI-DEF-04 — Recommend exact model and reasoning combinations with task-specific explanations based on verified capabilities, quality, latency and usage. Support Economy, Balanced (initial default), Quality and Custom profiles, Apply Recommended Defaults, Restore Recommended Defaults and Save Settings. Do not invent capability or cost data.
- [ ] AI-DEF-05 — Persist independent provider/profile defaults and a global provider default; support temporary per-generation overrides. Resolve explicit override → stage default → global provider default. Pin exact model IDs/versions where supported, warn about unavailable/deprecated models, and require explicit authorization for model/provider/reasoning changes; no silent fallback or upgrades.
- [ ] AI-DEF-06 — Enforce OpenRouter free-only operation in UI and backend: filter verified zero-cost compatible models, validate all applicable pricing and routing before dispatch, prohibit paid endpoints/fallback, handle rate limits with bounded retries/cooldowns, and stop with actionable errors if no compatible free model exists. Free-model rotation requires explicit opt-in and must never bypass zero-cost or capability checks.
- [ ] AI-DEF-07 — Enhance the existing top-right dashboard provider indicator (do not duplicate it). Idle: show selected provider and optimization profile; OpenRouter: show Free Only. Active: show actual execution provider, exact model/version, reasoning effort and workflow stage. Display connection/authentication, rate-limit and error states from real data; show active-job count and per-job details for concurrent jobs.
- [ ] AI-DEF-08 — Add header dropdown with quick provider/profile switching, current workflow model and reasoning assignments, live execution details, available usage/rate-limit information, OpenRouter free-only status and a shortcut to Settings → AI Provider.
- [ ] AI-DEF-09 — Synchronize dashboard and settings using shared centralized persisted configuration; changes reflect immediately without restart. Snapshot provider/model/reasoning at job creation, preserve across resume/recovery, and apply changes only to subsequent jobs unless explicitly restarted.
- [ ] AI-DEF-10 — Record actual provider, exact model ID/version, reasoning effort, workflow stage, token usage, execution duration and cost where exposed; distinguish unavailable metrics from zero. Integrate with existing budgets and usage tracking.
- [ ] AI-DEF-11 — Validate provider/model/stage compatibility, reasoning support, migration of existing settings, provider/profile persistence, override precedence, concurrent job isolation, restart recovery, header synchronization, free-only enforcement (including stale pricing, paid fallback and rate limits), and unsupported/unavailable model behavior. Run targeted regression tests, typecheck, production build and full test suite; preserve CPU-only compatibility. Document provider-dependent tests that cannot be performed. Mark complete only after verified implementation and review; open PR into develop/roadmap-v2, then integrate verified changes into animated-svg via PR; keep main unchanged.

## Phase 3 — feature/animation-engine-v2

- [ ] Deterministic motion amplification, motion validation, timeline, keyframes, rig constraints, presets, secondary motion, parallax.

### Phase 3 extension — Deterministic and AI-assisted motion correction

Implementation branch: feature/animation-engine-v2. Coordinate with fix/phase-3-motion-review and Phase 2 provider defaults; audit and reuse existing motion controls.

- [ ] MOT-COR-01 — Add two explicit modes to the existing Motion Correction & Enhancement interface: Animation Engine (default, zero AI calls/tokens) and AI Assisted (explicit opt-in). Never silently escalate deterministic correction to AI.
- [ ] MOT-COR-02 — Provide deterministic controls for motion intensity, displacement, speed, duration/timing, keyframe smoothing/easing, rotation amplitude, secondary motion and parallax intensity where supported. Preserve rig constraints, intended off-screen motion, scene duration and synchronization; handle unsupported operations with actionable feedback.
- [ ] MOT-COR-03 — Provide non-destructive preview, before/after comparison, reset/undo and explicit apply/approval; allow selected layer/character or scene-wide adjustments. Preserve original and approved assets, and validate clipping, safe areas, collisions, rig limits and motion visibility using existing validation infrastructure.
- [ ] MOT-COR-04 — Keep AI-assisted correction available for semantic instructions, complex gesture redesign and intensity enhancement requiring AI. Route all such operations through the selected provider's Motion Correction & Enhancement process model/reasoning defaults (AI-DEF-03 through AI-DEF-05), honoring manual overrides, budgets, free-only OpenRouter and no silent fallback. No separate settings per correction subtype.
- [ ] MOT-COR-05 — Verify deterministic operations make zero provider calls, preserve project data and approved assets, work on CPU-only hardware, and produce repeatable results. Test boundary values, keyframes, timing, rig constraints, preview/apply/reset/undo, AI opt-in and routing, cancellation and regressions. Run typecheck, production build and full tests; mark complete only after review and verified results.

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
