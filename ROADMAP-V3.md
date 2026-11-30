# Wander Studio — Roadmap V3

V3 extends V2 with animation direction and a unified six-step production workflow (superseding the original eight-step navigation). V2 requirements and historical verification remain authoritative until re-audited; new requirements below are unchecked. No implementation is implied by this document.

## Target production stepper

| Step | Workspace | Approved output |
|---|---|---|
| 1 | Research Studio | Research |
| 2 | Creative Studio: Script, Storyboard, Animation Direction | Connected creative plan |
| 3 | Visuals & Animation | Still or animated scenes |
| 4 | Voice & Captions | Audio and captions |
| 5 | Compose & Render | Final video |
| 6 | Publish | Publishing package |

Creative Studio is planning-only. Actual artwork, rigging and animation execution remain exclusively in Visuals & Animation. Audio and publishing assets remain in their respective stages. The original eight-step migration (V3-UI-01/02) is retained as historical scope; V3-UI-07 supersedes its navigation target, not its compatibility or approval requirements.

## V3 additions by existing phase

### Phase 1B — dependencies and recovery
- [ ] V3-DEP-01: Persist versioned per-scene animation plans, asset requirements and motion tracks; link storyboard, artwork, rigs, motion, audio timing and renders through existing dependency infrastructure.
- [ ] V3-DEP-02: Selective invalidation, impact preview, recovery and checkpoint reuse; preserve approved and unaffected assets, prior versions and successful jobs. Motion edits must not regenerate artwork unless requirements change. Camera edits affect camera and dependent renders; narration edits affect timing, lip-sync and captions.
- [ ] V3-DEP-03: Support per-scene approval, static bypass, cancellation, restart and migration of existing projects without silently revoking approvals.

### Phase 2 — AI efficiency
- [ ] V3-AI-01: Animation Direction process-specific provider/model/reasoning defaults, pinned settings, budgets and usage reporting; reuse existing switcher and free-only OpenRouter policy.
- [ ] V3-AI-02: Structured plans with cached storyboard context, bounded scene/batch requests, local presets and deterministic validation/repair. No silent fallback or AI calls for monitoring or supported deterministic operations.

### Phase 3A — Animation Direction
- [ ] V3-ADIR-01: Define validated, versioned scene plan schema: character actions, expressions, gestures, body language, environment and prop motion, interactions, physics, camera, timing/easing, continuity, required layers, joints, pivots, masks, depth groups and constraints.
- [ ] V3-ADIR-02: Project default and per-scene override profiles: Static, Subtle, Natural, Cinematic, Full Animation, Custom; independent of AI settings.
- [ ] V3-ADIR-03: Generate, edit, validate, preview plan summaries and approve per scene; no artwork or animation execution in this stage. Derive generation requirements for Visuals.

### Phase 3B — Character animation
- [ ] V3-CHAR-01: Reusable skeletal rigs, IK/FK, joint constraints, layered deformation, foot locking and weight transfer.
- [ ] V3-CHAR-02: Walk/run, idle, breathing, gestures, facial expressions, blinking, eye tracking, lip-sync, action blending and transitions.
- [ ] V3-CHAR-03: Hair/clothing secondary motion and multi-character interactions; deterministic presets with manual overrides.

### Phase 3C — Living environments
- [ ] V3-ENV-01: Independent wind, tree/grass sway, flowing water/ripples, clouds, fog, weather, fire/smoke and particles.
- [ ] V3-ENV-02: Background creatures, procedural variation, seamless loops, dynamic lighting, shadows and reflections with CPU-friendly approximations.

### Phase 3D — Physics and interactions
- [ ] V3-PHY-01: Lightweight gravity, springs, wind, ground contact, collision checks and attachments; bounded deterministic simulation.
- [ ] V3-PHY-02: Character/environment interactions including props, footprints, dust, splashes, vegetation response, occlusion and contact shadows.

### Phase 3E — Choreography and timeline
- [ ] V3-TIME-01: Unified timeline with independent body, face, clothing, object, environment, particles, physics, camera, narration and sound tracks; keyframes, easing, blending and continuity.
- [ ] V3-TIME-02: Estimate narration timing before artwork; reconcile actual audio later through non-destructive retiming and lip-sync without unnecessary artwork regeneration. Re-review affected motion and final composition.
- [ ] V3-TIME-03: Motion inspection for naturalness, visibility, clipping, collision, foot sliding and continuity; deterministic correction first, explicit AI correction only.

### Phase 3F — Camera
- [ ] V3-CAM-01: Tracking, pans, zoom, depth-aware parallax, framing, safe areas and cinematic presets; reuse existing camera/motion infrastructure.

### Phase 4 — CPU execution and rendering
- [ ] V3-REN-01: Benchmark rigging, deformation, physics and layered animation on CPU; bounded complexity, proxy previews, caching, deterministic seeds and resource-aware scheduling.
- [ ] V3-REN-02: Verify preview/final consistency, cancellation and selective rerender; document supported effects, measured CPU/memory/time and graceful quality reductions requiring explicit settings.

### Phase 5A — Stepper migration
- [ ] V3-UI-01: Eight-step navigation in project and production views; compact main stepper, contextual substeps, status, approval gates and responsive accessibility.
- [ ] V3-UI-02: Migrate routes, artifact kinds, saved project state, progress, dependencies and legacy links; require all mandatory artifacts before unlocking next stage, with explicit static bypass and no duplicate jobs.

### Phase 5A extension — Unified Creative Studio (V3-UI-07)

Implement on `feature/enhancement-v3`, continuing its latest state and reconciling this main-branch roadmap update without losing existing implementation history. No automatic merge; Phase 7 remains deferred until functional development is complete.

- [ ] V3-UI-07A — Six-step navigation and workspace consolidation. Reuse existing Script, Storyboard and Animation Direction components as contextual substeps, with shared scene navigation, responsive desktop/mobile layout, individual progress, errors, stale state and approval indicators. Avoid duplicate toolbars, provider selectors and job indicators.
- [ ] V3-UI-07B — Unified creative generation. Primary action "Generate Creative Plan" runs approved Research → Script → Storyboard → Animation Direction → Review & Approval. Generate All coordinates sequential generation from validated upstream drafts without auto-approval; checkpoint each successful substep. Retain Step-by-Step, Selective Regeneration (stage, scene, shot or supported component) and Manual modes. Script includes narrative, narration, hooks, pacing, scene objectives, duration and localization. Storyboard includes shots, framing, composition, characters, environments, props, style, continuity, lighting, mood, timing and transitions. Animation Direction includes actions, expressions, gestures, environment/prop motion, secondary motion, interactions, physics, camera, choreography, easing, layers, joints, pivots, masks, depth/parallax and profiles. No actual visual asset generation here.
- [ ] V3-UI-07C — Shared creative context and dependency management. Stable scene/shot IDs connect narration, shots, references, visual and motion requirements, timing and downstream assets. Reuse artifact schemas and dependency graph; no duplicate source of truth. Provide unified scene review of all three outputs. Show impact before selective regeneration; script edits invalidate affected storyboard/direction, storyboard edits affect relevant plans/assets, direction edits affect only relevant motion/rig/art requirements. Camera-only edits do not regenerate unrelated art or script; timing changes preserve unaffected content; provider changes alone do not invalidate artifacts. Preserve manual/approved content, require explicit replacement confirmation, reuse version history, undo, restore and optimistic conflict protection.
- [ ] V3-UI-07D — Consolidated review and approval. Retain independent approvals; add explicit "Approve Creative Plan" for eligible validated artifacts, respecting dependency order and static bypass. Never auto-approve AI output. Unlock Visuals & Animation only when all mandatory approvals are satisfied.
- [ ] V3-UI-07E — Job recovery and token optimization. Reuse provider adapters, per-process model/reasoning settings for generation/refinement/regeneration, pinned configuration, budgets, free-only OpenRouter and no silent fallback. Coordinate bounded sequential requests instead of one oversized request; share/cache relevant context, structured outputs, deterministic validation/repair, deduplicate jobs, report actual usage where available. Integrate persistent job manager with overall and stage progress, actual scene counts, provider/model/reasoning, elapsed time, errors, cancellation, pause/resume where supported and targeted retry. Resume from last successful checkpoint, never regenerate successful stages unnecessarily. Respect concurrency/resource limits; no AI calls for navigation, monitoring or supported deterministic edits.
- [ ] V3-UI-07F — Migration, compatibility and regression verification. Preserve existing projects, approved scripts/storyboards/directions, assets, checkpoints, versions, settings and approval states. Map legacy routes/deep links to corresponding Creative Studio substeps; avoid unnecessary data migrations or forced regeneration. Verify six-step migration, stable scene IDs, all generation modes, independent edits, selective invalidation, failure recovery, camera-only edits, approved-content protection, approval gates, zero-token manual/navigation operations, provider assignments, static/animated projects, desktop/mobile layouts and no artwork/animation generation in Creative Studio. Run targeted tests, server/web typechecks, production build and final regression suite; document unavailable live-provider/hardware/browser checks. Mark only verified items complete.

Execution: inspect relevant files only, reuse existing implementations, avoid duplicate code/dependencies, repeated audits and unnecessary AI/tool calls. No subagents, unrelated refactoring or additional implementation branches. Maintain CPU-only compatibility. Commit verified changes and update the consolidated PR targeting main; report changed files, migration behavior, tests/build, commit SHA, PR and blockers. Stop after V3-UI-07.

### Phase 5B — Animation Direction Studio
- [ ] V3-UI-03: Per-scene character, environment, objects, interactions, camera, choreography, asset requirements and review panels; profile controls, structured editing, approval and selective regeneration.

### Phase 5C — Visuals & Animation Studio
- [ ] V3-UI-04: Extend existing Visuals workspace: artwork generation → artwork inspection/correction → rigging → motion generation → motion inspection/enhancement → scene preview/approval. Reuse existing assets and generators; support still and layered scenes.
- [ ] V3-UI-05: Per-asset generation and correction, reusable artwork/rigs/presets, version history, job status and checkpoint controls; integrate existing header scene status and job manager.

### Phase 5D — Editor and post-production
- [ ] V3-UI-06: Unified timeline editor, track controls, preview, undo, inspection findings and targeted correction.
- [ ] V3-POST-01: Voice, sound effects, ambience, music, captions, audio mixing and timing reconciliation; compose transitions/effects, final QC and render; publishing thumbnail, metadata and export package. Reuse existing V2 work.

### Phase 6 — Platform
- [ ] V3-PLAT-01: Responsive mobile review/approval, backup and restoration of new artifacts; preserve manual publishing and optional image-to-video policy.

### Phase 7 — Quality
- [ ] V3-QA-01: Modular schemas, engines and UI; migration, dependency, approval, deterministic motion, cancellation, recovery, provider routing, accessibility and regression tests; documentation.

## Acceptance test
- [ ] V3-E2E-01: Produce a 10-second forest scene: traveler walking with coordinated limbs, blinking and expressions; hair/clothing wind response; independently swaying trees/grass, flowing river/ripples, falling leaves and birds; lighting/shadows; depth-aware camera tracking; synchronized footsteps/narration.
- [ ] V3-E2E-02: Inspect actual rendered frames and motion, correct a selected motion track without artwork regeneration, verify approved assets and checkpoints survive restart, render on CPU and record elapsed time, CPU and peak memory. Run targeted tests, server/web typechecks, production build and full regression suite; document skips and limitations.

## Execution and integration
Audit current main and existing phase branches first. Reuse existing infrastructure and consolidate overlapping V2/V3 requirements. Complete dependency and AI foundations before advanced animation; deliver a minimal vertical slice of planning, stepper and Visuals integration before expanding motion engines. Preserve human approvals, CPU-only support, deterministic-first execution, no silent provider fallback, and manual publishing. Use existing phase branches and PR integration gates; do not mark new items complete until verified. Advanced deformation and physics are subject to CPU benchmarking. This documentation commit does not authorize implementation or change existing integration policy.

---

## Retained V2 baseline and verification history

The following is the V2 snapshot from main at blob 6cf28e41f7116e5719d36533ee8cc86f003cb416. Historical test counts are not new V3 test runs.

# Wander Studio — roadmap v2

Status: Phase 1A security and Phase 1B recovery are implemented; Phase 2 remains partial; the baseline Phase 3 and Phase 4 implementations are present. Follow-ups and later phases are tracked below. Review and integration are pending.

## Phase 1A — feature/security-hardening

- [x] Credential redaction and secure storage; SSRF and download deadlines; explicit provider selection and pinned configuration; atomic settings and startup restoration.

Verification (2026-11-29): server/web typechecks and production web build pass; full suite **264 passed, 0 failed, 3 capability skips** (267 total). See `docs/roadmap-v2/phase-1a.md` for coverage/limits and `docs/roadmap-v2/audit.md` for the phase audit. Integration approval remains pending.

### Phase 1A review follow-up (fix/phase-1a-security-review)

- [x] SEC-01 (high priority, potential exposure): sanitize progress messages before database persistence; test with synthetic secrets.
- [x] SEC-02 (medium): schema-validate persisted settings and provider fields; test malformed values and safe startup recovery.
- [x] SEC-03 (medium): scope credential-safe serialization and diagnostic redaction without altering legitimate project content; test both secrecy and content fidelity.
- [x] SEC-04 (medium, enhancement): evaluate OS keychain storage and migration, preserving a documented secure fallback.
- [x] SEC-05 (medium): audit special-use IPv4/IPv6 ranges and test DNS/redirect handling.

Verification on the fix branch (Linux x64, Node 24.22.3): 15 focused tests passed. Server and web typechecks and the production build passed. Full suite: 271 passed, 0 failed, 3 skipped (Chromium, macOS speech, platform font). SEC-04 covers the migration design and existing protected-file fallback. Native keychain integration and Windows ACL validation remain unverified. Review and integration are pending.

## Phase 1B — feature/job-reliability-recovery

- [x] Persistent checkpoints, stage resume, error classification, bounded retries, cancellation, restart recovery, watchdog, resource checks, targeted repair, job manager and render recovery.

Verification (2026-11-29, Linux / Node 24.22.3): server/web typechecks and production build pass; full suite **275 passed, 0 failed, 3 capability skips** (278 total).

Phase 1B follow-up verified standalone Research Studio recovery through the API after reopening SQLite. A saved response was replayed without another provider request, a missing response was requested once, and a previously approved topic retained its ID and approval. Updated Linux results: both typechecks and production build passed, 42 focused tests passed, and the full suite had 286 passes, 0 failures and 3 platform skips. Integration review is pending.

### Phase 1B extension — Dependency-aware regeneration

- [ ] DEP-01 — Maintain versioned asset dependency graph and content fingerprints across research, script, storyboard, scene artwork, character references, rigging, motion, narration, captions, renders and assembly. Detect stale dependents precisely; provider settings changes alone do not invalidate assets. Preserve approved/manual assets and cache reuse.
- [ ] DEP-02 — Provide regeneration impact preview and selective regeneration/revalidation; retain unaffected assets, mark skipped dependents stale, protect approved assets with explicit approval, checkpoint progress and recover after restart. For still/layered artwork, audit existing generation granularity; persist validated individual asset checkpoints where supported, expose actual completed/total asset counts in Scene Generation and Job Manager, and retry only failed assets without overwriting successful or approved assets. Never fabricate progress for monolithic requests. Test scene-only edits, audio/metadata changes, version restoration, concurrent edits and cancellation.

## Phase 2 — feature/ai-token-optimization

- [ ] Usage metadata and budgets, quality profiles, adaptive multi-pass, prompt/reference caching, explicit model routing.

Phase 2 currently covers provider-scoped model overrides, optional Animated SVG text output caps, and provider-reported usage for supported text requests. Adaptive passes, prompt/reference caching, aggregate budgets and broader usage reporting remain open. See `docs/roadmap-v2/phase-2.md`.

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

### Phase 2 extension — Local repair, context efficiency and model benchmarking

- [ ] DET-01 — Validate AI-generated SVG, JSON and animation schemas; perform bounded, safe deterministic syntax/structure repair before offering explicit AI repair. Revalidate, preserve semantic content and important layers, enforce security constraints, record changes and never silently escalate to AI. Reuse relevant project context and existing prompt/reference caching; avoid redundant context and provider calls.
- [ ] BEN-01 — Collect actual per-process model/version/reasoning metrics: duration, tokens/cost where exposed, first-pass success, validation failures, retries, correction frequency, user approval, provider errors and CPU/memory where measurable. Offer opt-in controlled comparisons using equivalent prompts/references, quality rubrics and representative still/layered scenes; distinguish measured data from estimates and missing metrics. Improve recommendations without changing saved assignments automatically; honor budgets and OpenRouter free-only policy.

## Phase 3 — feature/animation-engine-v2

- [x] Deterministic motion amplification, motion validation, timeline, keyframes, rig constraints, presets, secondary motion, parallax.

Phase 3 adds local motion strengthening, numeric keyframe editing and undo, rig-aware bounds, and local float, sway, and parallax presets. A six-second CPU preview fixture measured 6 pixels of subject travel before amplification and 24 pixels at 4×. Server and web typechecks and production build passed. Full suite: **290 passed, 0 failed, 3 capability skips**. See `docs/roadmap-v2/phase-3.md`. Integration review is pending.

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

- [x] Proxy previews, cache integrity and reuse, SVG optimization, hardware-aware encoding, resource scheduling, benchmarks.

Phase 4 uses smaller composition proxies, verified render caches, shared render scheduling, static SVG serialization reuse and optional hardware encoding for composition masters. A CPU fixture measured 859 ms for the cold full-size frame, 277 ms for the cold proxy, and 2 ms for a repeat proxy. Typechecks and the production build passed. Full suite: **295 passed, 0 failed, 3 capability skips**. See `docs/roadmap-v2/phase-4.md`. Integration review is pending.

### Phase 4 review follow-up (fix/phase-4-render-review)

- [ ] REN-01 (medium, potential concurrency issue): per-cache-key locking and request deduplication; test concurrent writers, cancellation and interrupted publication.
- [ ] REN-02 (medium, enhancement): cache cleanup and configurable storage limits; protect active renders.
- [ ] REN-03 (medium, verification): verify hardware acceleration on Apple Silicon, including CPU fallback.
- [ ] REN-04 (medium, verification): benchmark longer complex multi-scene videos; record environment, timing, memory and output quality.

### Phase 4 extension — Resource-aware production queue

- [ ] QUE-01 (render/scheduling portion) — Extend existing resource scheduling into a durable prioritized render queue with configurable concurrency, CPU/memory/disk limits, provider rate-limit awareness, pause/resume where supported, per-job cancellation and recovery. Coordinate production-facing queue and approval gates with Phase 5; avoid duplicate queue infrastructure. Test CPU-only operation, contention and restart recovery.

## Phase 5 — feature/production-workflow

- [ ] Storyboard and multi-shot editing, continuity, reusable library, visual style, sound design, video editor, quality inspector.

### Phase 5 extension — Hybrid production quality and asset lifecycle

- [ ] DET-02 — Provide deterministic-first asset editing for safe SVG optimization, color replacement, resizing, alignment, layer positioning, camera pan/zoom, transition presets, subtitle formatting/synchronization and scene duration adjustments where feasible. Reuse Phase 3 motion correction and Phase 4 render infrastructure; offer explicit AI assistance for semantic/creative edits only. Preview, validate, undo and preserve approved assets; test zero provider calls for local operations.
- [ ] CON-01 — Reusable character identity/reference sheets with stable IDs, approved front/side/back views where available, face, hair, clothing, proportions, palette, accessories, expressions and rig structure. Support per-trait locks and deliberate pose/expression changes; reuse approved SVG assets and rigs where feasible. Validate cross-scene consistency with local checks and optional AI review.
- [ ] CON-02 — Project-wide visual style specification and locking: art style, palette, shading, outlines, lighting, detail, perspective, depth, gradients, shadows and texture. Inherit approved style across scenes; allow explicit scene overrides and compare consistency before approval.
- [ ] VER-01 — Recoverable versions of significant script, artwork, rigging and animation generations/edits; side-by-side comparison, labels, approval history, restore/undo, prompt and actual model/reasoning provenance (redacted where necessary), configurable retention/storage limits and protection of referenced/approved versions. Restore triggers dependency revalidation; test recovery and migration.
- [ ] QC-01 — Inspect actual assembled video before export/approval: blank/frozen frames, motion visibility, clipping/overlap, missing/corrupt assets, character/style consistency, transitions, narration pacing and sync, subtitle readability/safe areas, audio clipping/silence/loudness, resolution/FPS/duration/aspect ratio and platform requirements. Use deterministic checks first; optional explicit AI for subjective quality. Report timestamp/scene, severity, evidence and suggested targeted fixes; distinguish intentional stillness/cuts from defects and avoid unvalidated quality scores. Preserve human approval.
- [ ] AUD-01 — Local-first audio production: narration/music/effects/ambience tracks, automatic ducking, loudness normalization, fades, sound effect timing, ambient loops, silence detection, narration synchronization and TTS pronunciation dictionary. Reuse FFmpeg and existing audio tools; support multilingual narration/subtitles where applicable and verify audio sync and export quality.
- [ ] QUE-01 (production-facing portion) — Batch project production UI using Phase 4 shared queue, priority controls, progress, pause/resume, individual cancellation and human approval gates. Do not bypass approvals or provider budgets; preserve completed assets. Support reusable project templates and animation presets where compatible with existing libraries.
  - Extend the existing bottom floating progress indicator into a clickable Job Queue popup anchored above it; do not add another floating button. Show active, queued, completed and failed jobs with filters, real progress and individual asset completion where available, actual provider/model/reasoning, elapsed time, token usage where exposed, and actionable errors. Show active/queued/failed counts in the collapsed indicator. Support pause/resume/cancel where supported, queue prioritization/removal, targeted failed-asset retry and a shortcut to the full Job Manager. Share centralized durable job state with Scene Generation and Job Manager; preserve status across navigation and restart, enforce approval gates and budgets, and never duplicate jobs or fabricate progress. Test popup open/close, filters, live updates, action synchronization, unsupported controls, responsive layout, keyboard accessibility, restart recovery and preservation of completed assets.

  - Scene Status (QUE-01, coordinated with DEP-02, VER-01, AI-DEF-10 and QC-01): place a project-scoped Scene Status indicator in the top-right header beside the Light/Dark theme selector, not in the sidebar. Show ready/total scene count and open an expandable popup with each scene's still/layered artwork, asset checkpoints, rigging, motion, inspection and approval status; show actual progress, elapsed time, model/reasoning and usage where available, plus access to a full Scene Status view. Share durable state and execution controls with the bottom floating Job Queue and full Job Manager. Provide status-aware Generate, Prioritize, Cancel, Pause, Stop, Resume, Retry Failed Assets, View and Regenerate actions. Pause at supported checkpoints (show pending pause while an in-flight request finishes if necessary); stop cancels remaining work where supported and preserves validated assets; resume from last valid checkpoint. Disable unsupported actions with explanations. Regenerate opens a selection and impact-preview dialog for individual artwork assets, rigging or motion, or explicit whole-scene regeneration; require confirmation for destructive changes and approved assets, retain previous versions and unselected assets, and honor dependency invalidation, approval gates and budgets. Test header placement, responsive/accessibility behavior, scene switching, action synchronization, checkpoint recovery, concurrent jobs, cancellation and preservation of approved assets. No AI calls for monitoring and no duplicate jobs.

## Phase 6 — feature/platform-expansion

- [ ] Authenticated mobile access, responsive UI, backup and recovery, thumbnails, optional image-to-video, publishing preparation.

## Phase 7 — refactor/code-quality

- [ ] Incremental modularization, automated tests, structured redacted logs, documentation and regression checks.

## Gates
Audit existing code first; preserve approved assets and human approval; no silent provider fallback; CPU-only support; benchmark before claiming improvements; test recovery and cancellation; do not mark complete without tests. Phase 7 is ongoing. Rebase or merge integration changes into dependent branches before implementation.

## Review follow-up gates (2026-11-29)

Source: static review of PRs #7, #10 and #11. Findings are pending reproduction/verification where applicable; prior test results are not new test runs. Prioritize SEC-01 through SEC-03, ANI-01 through ANI-02 and REN-01 before Phase 5 and final integration into animated-svg. Schedule remaining enhancements and platform verification explicitly. Add targeted regression tests, run typechecks, production build and full test suite; document skips and limitations. Preserve existing phase completion history and do not infer merge status from implementation status. Review fixes on their dedicated branches and synchronize with integration before merging.

## Hybrid production extension gates

Audit existing implementations before changes; consolidate overlapping requirements instead of duplicating features. Work on the existing phase branches and coordinate dependencies through develop/roadmap-v2. Keep per-process model/reasoning defaults (storyboard as a whole; still/layered scene generation share process defaults; motion correction as a process). Preserve CPU-only compatibility, approved assets, human approval, free-only OpenRouter and no silent AI fallback. Run targeted regression tests, typechecks, production build and full suite; document hardware/provider limitations and benchmark evidence. Mark requirements complete only after verified implementation and review; integrate via PRs and keep main unchanged.

