# Wander Studio — Roadmap V3

V3 extends V2 with an eight-step production workflow and animation direction. V2 requirements and historical verification remain authoritative until re-audited; new requirements below are unchecked. **Active roadmap.** V3 is the active development roadmap; all V2 items remain authoritative and overlapping requirements are consolidated (implement once, tick both). **All remaining functional enhancements are developed on `feature/enhancement-v3`** (single implementation branch, one draft PR into main, no automatic merging). Phase 7 refactoring (`refactor/code-quality`) is deferred until V3 functional development is complete.

## Target production stepper

| Step | Workspace | Approved output |
|---|---|---|
| 1 | Research Studio: topic, references, fact-checking | Research |
| 2 | Script: base script, languages, estimated narration duration | Scripts |
| 3 | Storyboard: scene breakdown, composition, characters, environment, props, style, lighting | Visual scene plans |
| 4 | Animation Direction: character, environment, objects, interactions, camera, timing, asset requirements | Structured motion plans |
| 5 | Visuals & Animation: artwork, rigging, motion, inspection, correction, preview | Still or animated scenes |
| 6 | Voice & Captions: narration, sound effects, ambience, music, captions, synchronization | Audio and captions |
| 7 | Compose & Render: assembly, transitions, effects, mixing, preview, QC, render | Final video |
| 8 | Publish: thumbnail, title, description, tags, validation, export | Publishing package |

Current main defines six steps in app/web/src/pipeline.ts. Split Storyboard & visuals into three steps; retain other workspaces. Storyboard and Animation Direction are planning only. Actual visual asset generation, rigging and animation execution belong exclusively to Visuals & Animation. Audio and publishing assets remain in their respective stages.

## V3 additions by existing phase

### Phase 1B — dependencies and recovery
- [ ] V3-DEP-01: Persist versioned per-scene animation plans, asset requirements and motion tracks; link storyboard, artwork, rigs, motion, audio timing and renders through existing dependency infrastructure. *Progress (Phase 1B slice, tested): direction plans are versioned per project; per-scene artwork and motion fingerprints (`sceneFingerprints`); `scene_basis` table (migration) records what each approved scene visual was built against (storyboard scene, artwork plan, motion plan), backfilled for existing approvals; `GET /projects/:id/scene-status` reports precise stale reasons; provider/model changes never alter artifact state (tested). Open: fingerprints for rigs, motion tracks, audio timing and renders as separate linked records.*
- [ ] V3-DEP-02: Selective invalidation, impact preview, recovery and checkpoint reuse; preserve approved and unaffected assets, prior versions and successful jobs. Motion edits must not regenerate artwork unless requirements change. Camera edits affect camera and dependent renders; narration edits affect timing, lip-sync and captions. *Progress: `GET /artifacts/:id/impact` (read-only list of dependents and which approved/in-review work would be revoked); direction impact preview and per-scene narrow invalidation (5B); stale reasons surfaced in Visuals & Animation. Open: impact preview for storyboard/script edits in the UI, version restoration and concurrent-edit tests, per-asset checkpoint counts and retry-failed-assets, checkpoint reuse for rigs/motion.* *Progress (Phase 1B, second slice, tested): optimistic edit conflicts (`base_version_id` on `PUT /artifacts/:id/content` → 409 `EDIT_CONFLICT`, nothing saved; used by Animation Direction); restoring a direction version revises only the scenes it changes and keeps every version; real per-picture progress from checkpoints (`GET /jobs/:id/asset-progress`, null for monolithic requests); retrying a stopped picture job redraws only unfinished scenes (JobRunner test); Scene Status popup shows "Pictures: n of m saved" and "Retry the k unfinished"; the approved-edit confirmation lists exactly what would be revoked (`/artifacts/:id/impact`). Open: concurrent-edit protection for other artifact editors (storyboard, script, captions) in the web UI, cancellation-during-edit tests, per-asset counts for animated artwork/motion jobs (single requests), retry for animated jobs (deliberately blocked: provider confirmation).*
- [ ] V3-DEP-03: Support per-scene approval, static bypass, cancellation, restart and migration of existing projects without silently revoking approvals. *Progress: per-scene approval is independent (tested), static bypass is an explicit user-approved direction, existing projects are migrated and backfilled without changing any state or approval (tested). Open: cancellation and restart behaviour for the new direction/basis flows were not exercised beyond existing job recovery tests.*

### Phase 2 — AI efficiency
- [ ] V3-AI-01: Animation Direction process-specific provider/model/reasoning defaults, pinned settings, budgets and usage reporting; reuse existing switcher and free-only OpenRouter policy.
- [ ] V3-AI-02: Structured plans with cached storyboard context, bounded scene/batch requests, local presets and deterministic validation/repair. No silent fallback or AI calls for monitoring or supported deterministic operations.

### Phase 3A — Animation Direction
- [x] V3-ADIR-01: Define validated, versioned scene plan schema: character actions, expressions, gestures, body language, environment and prop motion, interactions, physics, camera, timing/easing, continuity, required layers, joints, pivots, masks, depth groups and constraints. *Verified: direction schema 3 (schemas 1 and 2 still valid; existing scene fingerprints unchanged, tested) adds per-scene profile, expressions, gestures, body language, environment and prop motion, physics (gravity, wind, ground contact), easing, continuity, depth layers, joints with pivots and angle limits, masks and constraints, with bounded, validated inputs, selective-impact diffing (artwork vs motion) and readiness checks. `animation-direction.test.ts`.*
- [x] V3-ADIR-02: Project default and per-scene override profiles: Static, Subtle, Natural, Cinematic, Full Animation, Custom; independent of AI settings. *Verified: Static, Subtle, Natural, Cinematic, Full and Custom profiles as fixed rules (`PROFILE_RULES`), a project preset and per-scene overrides resolved by `effectiveProfile`; independent of AI settings; a Static profile cannot be combined with an animated scene. Chromium: preset and scene profile selects save and reload.*
- [ ] V3-ADIR-03: Generate, edit, validate, preview plan summaries and approve per scene; no artwork or animation execution in this stage. Derive generation requirements for Visuals. *Progress: edit and validate (schema + readiness), plan summaries (`sceneSummary`), and requirement derivation with fixed rules (`POST /artifacts/:id/direction-requirements`, "Derive requirements" in the studio, blank rows ignored). Nothing is drawn or animated here. Open: AI-assisted plan generation (needs V3-AI-01/02), per-scene approval of the plan itself (approval is currently of the whole direction; per-scene approval exists for the visuals), summary line in the collapsed scene card.*

### Phase 3B — Character animation
- [ ] V3-CHAR-01: Reusable skeletal rigs, IK/FK, joint constraints, layered deformation, foot locking and weight transfer. *Audit (Phase 3B start): already implemented in `animation/` from the V2 Phase 3 work and reused, not rebuilt: validated skeletal rigs (joints, parents, pivots, limits checked against the artwork and against rotate tracks), two-bone IK (`ik.ts`), walk baking with alternating planted feet checked at sub-frames (`walk.ts`), reusable character extract/place/combine (`character-rig.ts`), authored motion tracks. Not done: layered deformation, weight transfer, a general FK pose evaluator, IK beyond two-bone chains, a rig-coverage check against the Animation Direction joint plan.* *Progress (second slice, tested): general FK pose evaluator `animation/pose.ts` (`poseAt`: every rig joint's pivot and rotation in artwork coordinates, read from the frame the renderer produces so every ancestor transform is composed; transform-list parser with translate/rotate/scale/matrix). Weight transfer is measured as the hips' distance from the grounded feet relative to leg length. Open for CHAR-01: layered deformation, IK beyond two-bone chains, rig-coverage check against the Animation Direction joint plan.*
- [ ] V3-CHAR-02: Walk/run, idle, breathing, gestures, facial expressions, blinking, eye tracking, lip-sync, action blending and transitions. *Progress (tested; presets are deterministic, no AI): walk, lip-sync visemes and ambient cycles already existed. New `animation/character-presets.ts`: breathing, seeded blinking and clamped eye tracking compile to ordinary motion tracks (`character` in the motion spec, validated by `readMotion`), plus rig-driven `breathing` and `blink` local presets in the existing preset path and UI (pivot from the rig joint; refused without one). Same inputs always give the same tracks; a different blink seed changes only blink timing. Open: run cycle, idle poses, gestures, facial expressions, action blending and transitions. The new presets were not exercised in the browser (needs an approved rigged scene).* *Progress (second slice, tested through real frames, deterministic, no AI): gestures (`character.gestures`: timed rotate or translate pose changes with ease-in/out, optional wave, one combined track per part, overlapping gestures blend by weight and stay within their own poses, smooth at 30 fps) covering action blending and transitions; facial expressions (`character.expressions`: exactly one face group visible at a time, exact switch at each cue, instant, no morphing). Still open for CHAR-02: run cycle, idle poses, expression cross-fades, lip-sync authoring from narration (visemes exist), connecting Animation Direction gestures/expressions to rig names automatically; the gesture and expression controls have no UI yet (spec/JSON and AI motion output only).*
- [ ] V3-CHAR-03: Hair/clothing secondary motion and multi-character interactions; deterministic presets with manual overrides.

### Phase 3C — Living environments
- [ ] V3-ENV-01: Independent wind, tree/grass sway, flowing water/ripples, clouds, fog, weather, fire/smoke and particles. *Progress (tested through real frames; deterministic, CPU-light, no AI): `animation/environment-presets.ts` compiles `environment` specs into ordinary motion tracks: wind-driven tree/grass sway (strength, direction, per-effect weight; leans downwind), flowing water with an optional ripple swell, clouds, fog (drift and thicken), fire flicker (seeded), and falling/rising tiled patterns for rain, snow and smoke. Every effect loops seamlessly (periods fitted to the clip, equal first/last keys, sawtooth effects restart at a hidden boundary; frames at the start and end of a clip are identical), is independent (own seed, phase and wind weight; changing one seed changes only that effect) and stays within the 80-key track limit even for 60 s clips. Open: no editor UI (spec/JSON and AI motion output only), falling patterns need artwork drawn as a repeating tile, no automatic mapping from the Animation Direction environment_motion text to these effects, particles beyond tiled patterns.*
- [ ] V3-ENV-02: Background creatures, procedural variation, seamless loops, dynamic lighting, shadows and reflections with CPU-friendly approximations.

### Phase 3D — Physics and interactions
- [ ] V3-PHY-01: Lightweight gravity, springs, wind, ground contact, collision checks and attachments; bounded deterministic simulation. *Progress (tested through real frames; deterministic and bounded, no AI): `animation/physics.ts` (`simulatePhysics`, applied to a saved clip by the new `physics` motion edit / `addPhysics`, the clip's own tracks untouched and the result validated like any motion): damped follow-through springs (a cape, hair or hanging prop trails its driver, overshoots and settles; stiffness, damping, gain and a hard limit; driver read with the renderer's own interpolation), gravity drops with ground contact and bounce (never below the ground, impact times and speeds reported, speed loss per bounce, comes to rest, thins in-air samples to the 78-key limit while keeping every contact, stops mid-air if the clip ends first), and rigid attachments (a held prop repeats its driver exactly). Fixed 1/240 s steps, at most 12 items; a 60 s clip with a spring and a bouncing drop simulates in well under a second. Open: wind on springs (use the environment sway), collision between parts, true multi-body attachments with rotation about moving pivots, no editor UI (spec/JSON and AI motion output only).*
- [ ] V3-PHY-02: Character/environment interactions including props, footprints, dust, splashes, vegetation response, occlusion and contact shadows.

### Phase 3E — Choreography and timeline
- [ ] V3-TIME-01: Unified timeline with independent body, face, clothing, object, environment, particles, physics, camera, narration and sound tracks; keyframes, easing, blending and continuity. *Progress (tested): a read-only unified motion timeline (`animation/motion-timeline.ts`, `GET /artifacts/:id/animated-svg/:index/motion-timeline`, Motion timeline panel `MotionLanes.tsx`) lays a scene's saved motion on body, face, clothing, object, environment, particle and physics lanes (the plan's own words decide first, then names), with the camera, measured narration and sound cues, every keyframe and easing as stored, the stretch where each track really changes, and continuity (loops cleanly or names the tracks that do not return to start). Editing stays in the existing keyframe editor; there is no drag-to-edit on the lanes, no physics tracks exist yet, and sound cues have no times. Not exercised in the browser (no stored animated scene here).*
- [ ] V3-TIME-02: Estimate narration timing before artwork; reconcile actual audio later through non-destructive retiming and lip-sync without unnecessary artwork regeneration. Re-review affected motion and final composition. *Progress (tested): estimates come from the storyboard before artwork; measured narration per language is compared with the motion (`GET .../motion-timing`); a new `retime` motion edit stretches or shrinks every key time in proportion (0.25×–4×, values and easing unchanged, artwork and rig untouched, a new draft revision so the earlier one stays and Undo works), and the panel offers it with the reason. A retimed walk still holds its planted feet. Open: lip-sync re-alignment after retiming (visemes are re-authored from cues, not retimed), re-review prompts for the composition after a retime (the new revision is a draft the person must approve again), and per-scene automation of reconciliation.*
- [ ] V3-TIME-03: Motion inspection for naturalness, visibility, clipping, collision, foot sliding and continuity; deterministic correction first, explicit AI correction only. *Progress (first slice, tested on the real walk and on a deliberately sliding clip): `inspectMotion` + `GET /artifacts/:id/animated-svg/:index/inspect-motion` + an Inspect motion button in the animation panel report foot sliding while grounded (error), hips not supported by the grounded feet (warn) and joints leaving the picture (warn), measured by sampling at 24 fps; feet and hip come from options or from joint names. Open: motion visibility/naturalness scoring, clipping and collision between parts, continuity, joint-limit sampling between keys; the endpoint itself was not exercised through the API or browser (no stored animated scene here).*

### Phase 3F — Camera
- [ ] V3-CAM-01: Tracking, pans, zoom, depth-aware parallax, framing, safe areas and cinematic presets; reuse existing camera/motion infrastructure. *Audit + progress (tested): 21 movements (pans, zooms, tracking lateral moves, dolly, crane, orbit, handheld, whip), easing, focal framing and the caption safe zones already existed in `render/camera.ts`/`motion.ts` and are reused unchanged. Added `render/camera-framing.ts`: the framing check measures the camera window over time (same zoom/centre keyframes and easing as the renderer; the JS easing is proven equal to the FFmpeg expressions for every curve) against a moving subject's path, reporting when the subject leaves the frame (error) or nears its edge (warn); `suggestTracking` builds a valid existing-fields tracking camera (start/end centred on the subject, steady zoom, linear easing, window clamped inside the picture) that a real walker stays framed by. `GET /artifacts/:id/animated-svg/:index/camera-framing` follows a rig joint through the saved motion; the animation panel shows the verdict and a "Use this camera" action that saves through the normal storyboard edit (asks before changing approved work). Open: true depth-aware parallax from the `depth` layers of the plan (parallax is still the documented zoom-plus-drift approximation), named cinematic presets, framing checks against the caption band, tracking of curved paths beyond a straight start-to-end follow, and a browser check of the new panel (no stored animated scene here).*

### Phase 4 — CPU execution and rendering
- [ ] V3-REN-01: Benchmark rigging, deformation, physics and layered animation on CPU; bounded complexity, proxy previews, caching, deterministic seeds and resource-aware scheduling.
- [ ] V3-REN-02: Verify preview/final consistency, cancellation and selective rerender; document supported effects, measured CPU/memory/time and graceful quality reductions requiring explicit settings.

### Phase 5A — Stepper migration
- [x] V3-UI-01: Eight-step navigation in project and production views; compact main stepper, contextual substeps, status, approval gates and responsive accessibility. *Phase 5A verified: eight steps, per-step status and gates, 8-column responsive stepper checked in Chromium at 1280px and 390px (horizontal scroll on phones), no console errors. Contextual substeps beyond the existing Script tabs and richer per-scene status arrive with 5B/5C.*
- [x] V3-UI-02: Migrate routes, artifact kinds, saved project state, progress, dependencies and legacy links; require all mandatory artifacts before unlocking next stage, with explicit static bypass and no duplicate jobs. *Phase 5A: new `animation_direction` artifact (storyboard → direction → scene assets), idempotent startup/archive-restore migration that never changes state or approvals, first version of an artifact never invalidates dependents, legacy `storyboard-visuals` route, static bypass = explicit user-approved `mode: static` direction, legacy projects with scene work stay reachable. No jobs are created by this step.*

### Phase 5B — Animation Direction Studio
- [x] V3-UI-03: Per-scene character, environment, objects, interactions, camera, choreography, asset requirements and review panels; profile controls, structured editing, approval and selective regeneration. *Phase 5B verified: direction schema 2 (v1 still valid), per-scene structured editor, motion-intensity profile, deterministic draft from the storyboard, impact preview before saving, narrow per-scene invalidation (motion-only edits keep artwork; notes change nothing; unchanged scenes keep approvals; compositions of changed scenes are revised), user-only approval. Browser-checked in Chromium. Review panels are the existing artifact review bar plus the impact dialog; no AI generation of directions.*

### Phase 5C — Visuals & Animation Studio
- [x] V3-UI-04: Extend existing Visuals workspace: artwork generation → artwork inspection/correction → rigging → motion generation → motion inspection/enhancement → scene preview/approval. Reuse existing assets and generators; support still and layered scenes. *Phase 5C verified (Chromium, typecheck, build, suite): all generation, inspection, rigging, motion, preview and picture approval moved out of the Storyboard step (now planning only) into a "Generate & animate" tab in Visuals & Animation, reusing the same scene list, generators and AnimatedSvg panel through `StoryboardStage view="produce"` (no duplicate implementation). Each scene shows its direction (still/animated, required assets) and a six-stage tracker (Artwork → Artwork review → Rigging → Motion → Preview → Approved); scenes the approved direction keeps still hide the animation panel. Legacy projects with no saved direction show everything.*
- [ ] V3-UI-05 *(audited in 5C, not ticked)*: Per-asset generation and correction, reusable artwork/rigs/presets, version history, job status and checkpoint controls; integrate existing header scene status and job manager. *Progress (header slice, Chromium-verified at 1280px and 390px): project-scoped Scene Status in the top-right header beside the theme selector (`SceneStatus.tsx`): ready/total count and a popup with each scene's direction, artwork, rigging, motion and approval, out-of-step reasons, and running work (elapsed time, saved-stage counts from job checkpoints when present, Cancel via the shared job endpoint). Read-only polling, no AI calls, no duplicate jobs. Open: Generate/Prioritize/Pause/Resume/Retry Failed/Regenerate actions and impact dialog, model/usage display, full Scene Status view, reusable rig/preset library, per-asset (not per-scene) correction for stills.*

### Phase 5D — Editor and post-production
- [x] V3-UI-06: Unified timeline editor, track controls, preview, undo, inspection findings and targeted correction. *Phase 5D verified: `TrackEditor` in Compose & Render (scenes, narration, captions, music and sound-effect tracks on one time axis with the preview playhead; click to seek; narration gain/mute, music ducking, sound-effect removal), session-persistent Undo through artifact version restore, and deterministic `inspectTimeline` findings (`GET /artifacts/:id/timeline-findings`; no AI) with Show, go-to-step and one-click mix corrections. Mix edits use the existing narration `/mix` endpoint, so approved narration asks first and Compose relocks until narration and captions are re-approved. Browser-checked in Chromium on a synthetic timeline fixture (apply fix, return, undo, phone width). Not verified: a real FFmpeg render after an edit, and findings on a timeline built from real narration (no TTS engine here).*
- [ ] V3-POST-01: Voice, sound effects, ambience, music, captions, audio mixing and timing reconciliation; compose transitions/effects, final QC and render; publishing thumbnail, metadata and export package. Reuse existing V2 work. *Progress (Phase 6 slice, tested with real FFmpeg clips): final-render quality check `POST /renders/:id/qc` (`render/qc.ts`) measures the actual MP4 for blank/black frames, frozen frames, silence, integrated loudness and true peak, duration/size/fps and audio-stream presence against the render record, with severity-ranked findings; shown per finished video in Compose & Render as "Run quality check". Existing from V2/earlier phases and reused: thumbnail, metadata kit, export package (publish service), mix/ducking, caption timing, timeline findings (5D). Open: ambience/loudness normalization and fades (AUD-01), motion-visibility, clipping/overlap and style-continuity checks (QC-01 remainder), QC as a gate or stored record on final-render approval, QC for long videos as a cancellable job, timing reconciliation UI.* *Progress (second slice, tested + Chromium-verified): the quality check is now a cancellable background job (`qc_render`, `POST /renders/:id/qc` returns the job and joins one already running) whose result is stored with the render (`render_qc` table, `GET /renders/:id/qc`, included in archives); the Final render approval card shows the stored verdict per video (not checked / problems / passed with notes / passed) and says what to do before approving. It informs, it does not block: approval stays the person's. Still open: AUD-01 loudness normalization, fades and ambience; remaining QC-01 detectors (motion visibility, clipping/overlap, style continuity); timing reconciliation UI.* *Progress (third slice, tested with real FFmpeg mixes + Chromium): AUD-01 additions in `audio/mix.ts`: master loudness normalization (`mix.loudness` {enabled, target_lufs -30..-9}, EBU R128 `loudnorm` single pass then the existing limiter; measured to land within 2 LU of -16 and -23 LUFS on a quiet narration) and looped ambient beds (`mix.ambience`, quiet by default, fades, never ducked, music-kind clips, licensed in the manifest, carried in the timeline and render cache key). Controls in Voice & captions and the Timeline editor; the timeline inspector suggests normalization. Off by default, so existing mixes render identically (graph test). Still open for V3-POST-01: remaining QC-01 detectors (motion visibility, clipping/overlap, style continuity), a timing reconciliation UI, sound-effect placement editing beyond removal, two-pass loudness for exact targets.*

### Phase 6 — Platform
- [ ] V3-PLAT-01: Responsive mobile review/approval, backup and restoration of new artifacts; preserve manual publishing and optional image-to-video policy. *Progress (tested): archive/restore now carries `scene_basis`; direction artifacts, versions and dependencies already round-trip. Verified for same-id restore, restore as copy (ids remapped, copy depends on its own direction) and archives made before directions existed (direction added, approvals kept, basis backfilled) in `archive-direction.test.ts`; the test fails without the archive change. Mobile: a 390px sweep of every project stage on the demo project showed no horizontal overflow, no console errors and a 40px Approve target; stages that were locked in that demo only exercised their lock callout. Publishing remains manual export (nothing in V3 uploads), and no image-to-video path was added. Open: mobile review of populated Compose/Publish/Direction pages on a real device, authenticated mobile access (V2), restore of renders QC state (none stored).*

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

## Phase 7 — refactor/code-quality (deferred until V3 functional development is complete)

- [ ] Incremental modularization, automated tests, structured redacted logs, documentation and regression checks.

## Gates
Audit existing code first; preserve approved assets and human approval; no silent provider fallback; CPU-only support; benchmark before claiming improvements; test recovery and cancellation; do not mark complete without tests. Phase 7 is ongoing. Rebase or merge integration changes into dependent branches before implementation.

## Review follow-up gates (2026-11-29)

Source: static review of PRs #7, #10 and #11. Findings are pending reproduction/verification where applicable; prior test results are not new test runs. Prioritize SEC-01 through SEC-03, ANI-01 through ANI-02 and REN-01 before Phase 5 and final integration into animated-svg. Schedule remaining enhancements and platform verification explicitly. Add targeted regression tests, run typechecks, production build and full test suite; document skips and limitations. Preserve existing phase completion history and do not infer merge status from implementation status. Review fixes on their dedicated branches and synchronize with integration before merging.

## Hybrid production extension gates

Audit existing implementations before changes; consolidate overlapping requirements instead of duplicating features. Work on the existing phase branches and coordinate dependencies through develop/roadmap-v2. Keep per-process model/reasoning defaults (storyboard as a whole; still/layered scene generation share process defaults; motion correction as a process). Preserve CPU-only compatibility, approved assets, human approval, free-only OpenRouter and no silent AI fallback. Run targeted regression tests, typechecks, production build and full suite; document hardware/provider limitations and benchmark evidence. Mark requirements complete only after verified implementation and review; integrate via PRs and keep main unchanged.


## Phase 5A handoff (feature/enhancement-v3)
- Done: V3-UI-01, V3-UI-02. Server: `app/server/src/studios/animation-direction.ts` (schema 1: `mode` static|animated, per-scene `mode`/`notes`; planning only, no AI), `pipeline.ts` (`ensureAnimationDirection`, `migrateProjectsToDirection`), kind added in `app/shared/src/states.ts`, readiness/shape wired in `services.ts`. Web: `pipeline.ts` (8 `STEPS`, `LEGACY_PARTS`, legacy-work gate rule), `stages/AnimationDirection.tsx`, stepper CSS. Tests: `animation-direction.test.ts`, `stepper.test.ts`; existing tests now approve the direction before scene assets.
- Not done (next): V3-DEP-01/02/03 full (versioned per-scene plans, impact preview, per-scene approval), V3-UI-03 (Animation Direction Studio: character/environment/camera/choreography panels), UI-04/05, UI-06. Direction currently has no per-scene asset requirements or motion tracks.
- Known env limits: `e2e-acceptance` skipped on Linux (macOS speech); tests "remote import…", "image prompt for a scene…" (assets) and "every transition renders…" fail on unmodified main in this cloud environment (cause not investigated), not caused by this change. The edit to `e2e-acceptance.test.ts` (approve direction) could not be run here.

## Phase 5B handoff
- Done: V3-UI-03. `studios/animation-direction.ts` (`diffDirection`, schema 2), `Studio.saveDirection`/`directionImpact`, `POST /artifacts/:id/direction-impact`, engine `saveVersion({invalidate:false})`, web `stages/AnimationDirection.tsx`. Tests in `animation-direction.test.ts`.
- Still open: V3-DEP-01 (content fingerprints across all asset kinds; direction is versioned but rigs/motion/audio timing are not yet linked), V3-DEP-02 (checkpoint reuse, restore, concurrent edits), V3-DEP-03 (per-scene approval of the direction itself), and Phase 5C onward. Scene assets remain one artifact per scene, so a direction change revises that scene's asset as a whole; the impact dialog states whether artwork is kept.

## Phase 5C handoff
- Done: V3-UI-04. `Storyboard.tsx` takes `view` ('plan' | 'produce'); `Visuals.tsx` has the new first tab; Project.tsx unchanged (Storyboard step uses the default plan view).
- V3-UI-05 audit: per-scene generation/correction, revision history, job status, checkpoint resume and the animated-vector library already exist inside `AnimatedSvgScenePanel` and the job footer, and are now reachable in Visuals & Animation. Not done: reusable rigs/presets library, per-asset (not per-scene) correction for still scenes, header Scene Status popup and full Job Manager integration (Phase 5 extension / QUE-01), and per-asset checkpoint counts (DEP-02). Scene production mode select (`animation_plan.mode`) still appears in the Storyboard scene settings for mixed projects and overlaps with Animation Direction; reconcile in a later pass.
- Not browser-run: generation itself (needs an AI provider; none selected in this environment).

## Phase 5D handoff
- Done: V3-UI-06. `render/inspect.ts`, `TrackEditor.tsx`, Compose wiring, `.te-*` styles, `timeline-inspect.test.ts`. `scripts/seed-demo.mjs` now approves a static Animation Direction (it broke after 5A because scene assets need an approved direction).
- Still open: V3-POST-01 (audio mixing and timing reconciliation, transitions/effects, final QC, publishing package; reuse V2), V3-DEP-01/02/03, V3-UI-05 remainder, V3-PLAT-01, Phase 6/7. The editor does not move or trim scenes on the axis (scene timing still comes from narration and the storyboard) and does not edit per-clip music gain or sound-effect positions beyond removal.

## Phase 1B (V3-DEP) handoff
- Done in this slice (items left unticked on purpose, they are partially delivered): `scene-status.ts` (`recordBasis` on user approval of a scene visual, `backfillSceneBasis` at start, `sceneStatus`, `artifactImpact`), migration `scene_basis`, `sceneFingerprints` in `animation-direction.ts`, routes `/projects/:id/scene-status` and `/artifacts/:id/impact`, stale-reason notice in Visuals & Animation. Tests: `scene-dependencies.test.ts`.
- Next: header Scene Status popup using `/scene-status` (Phase 5 extension / QUE-01), rig/motion/audio-timing basis records, per-asset checkpoint counts, then V3-POST-01.

## Phase 6 (V3-POST-01) handoff
- Done in this slice (item left unticked, partially delivered): `render/qc.ts` (`qcRender`, `judge`, parsers), `RenderService.qc`, `POST /renders/:id/qc`, `RenderQc` in Compose.tsx, `render-qc.test.ts` (7 tests, real ffmpeg). The check runs synchronously (ffmpeg timeout 5 min) and stores nothing; it does not block approval.
- Next: make QC a cancellable job with a stored result shown at final-render approval; AUD-01 loudness normalization/fades/ambience; remaining QC-01 detectors; header Scene Status popup; V3-PLAT-01.

## Scene Status handoff
- Done in this slice (V3-UI-05 stays unticked): `app/web/src/SceneStatus.tsx`, header mount in `App.tsx`, `.ss-*` styles. Uses `/projects/:id/scene-status`, `/artifacts/:sb/sketches`, `/artifacts/:sb/animated-svg`, `/jobs?project_id=` and `POST /jobs/:id/cancel`. Cancel was not exercised in the browser (no running job in this environment); the job endpoint is the existing one.
- Next: remaining scene actions with impact dialog, QC as a stored cancellable job, V3-PLAT-01.

## Phase 6 (V3-PLAT-01) handoff
- Done in this slice (left unticked, partial): `scene_basis` in `archive.ts` TABLES, `backfillSceneBasis` after `/archive/restore`, `archive-direction.test.ts`.
- Remaining roadmap work: complete V3-DEP-01/02/03, V3-UI-05 actions, V3-POST-01 remainder (QC job/gate, AUD-01), device-level mobile checks; Phase 7 (V3-QA-01, refactor) deferred until functional work is done.

## Phase 1B (V3-DEP) second slice handoff
- Done: `job-progress.ts`, `Studio.restoreVersion`, `baseVersionId` in `Studio.save`, `EDIT_CONFLICT` (409), `/jobs/:id/asset-progress`, `saveArtifact(id, content, {baseVersionId, narrow})`, Scene Status batch panel. Tests: `dependency-recovery.test.ts` (6).
- V3-DEP-01/02/03 stay unticked: no basis records for rigs/motion tracks/audio timing, no concurrent-edit protection outside Animation Direction, retry-failed only for picture jobs. Browser: popup smoke-checked only; the batch/retry panel and the impact confirm text were not exercised in a browser (no failed job in this environment).

## Phase 6 (V3-POST-01) second slice handoff
- Done: migration `render_qc`, `RenderService.saveQc/getQc`, `qc_render` job handler, `GET/POST /renders/:id/qc`, `RenderQc` + `QcGate` in Compose.tsx, tests in `render-qc.test.ts` (8) and `archive-direction.test.ts` (4). A check against an older render does not carry over to a new render (each render row has its own result).
- Next: AUD-01 (loudness normalization, fades, ambience), remaining QC-01 detectors, DEP leftovers, then Phase 7 only after functional work is complete.

## Phase 6 (V3-POST-01) third slice handoff
- Done: `MixSpec.ambience` and `MixSpec.loudness` (validation, graph, timeline + render wiring, clip checks, licence manifest), Audio.tsx controls, TrackEditor rows, inspector suggestion, `audio-mix-aud01.test.ts` (5). Ambience reuses music-kind clips because the `audio_clips.kind` CHECK has no ambience value (a dedicated kind needs a table rebuild migration).
- Note: loudnorm is single-pass, so results are close to, not exactly, the target; QC measures the real result.
- Next: remaining QC-01 detectors, DEP leftovers, timing reconciliation UI; Phase 7 deferred.

## Phase 3A (V3-ADIR) handoff
- Done: `studios/animation-direction.ts` (schema 3, `PROFILE_RULES`, `effectiveProfile`, `deriveRequirements`, `sceneSummary`, extended readiness/diff/fingerprints), `/artifacts/:id/direction-requirements`, studio UI sections. Tests: `animation-direction.test.ts` (15). Browser-checked: derive + save at schema 3.
- Next: V3-AI-01/02 (provider/model defaults and structured plan generation for direction), then ADIR-03 remainder; engine phases (CHAR, ENV, PHY, TIME, CAM, REN) depend on the plan schema now in place.

## Phase 3B (V3-CHAR) handoff
- Done: `character-presets.ts`, `compileCharacter` hook in `readMotion`, `breathing`/`blink` in `addMotionPreset`, two options in the animation panel, `character-presets.test.ts` (6).
- Next: action blending/transitions and gestures/expressions on the same track model; FK pose evaluator + weight transfer for CHAR-01; then V3-TIME (motion inspection: foot sliding, clipping, collisions) which needs the FK evaluator.

## Phase 3B second slice handoff
- Done: `compileGestures` and `compileExpressions` in `character-presets.ts`; 5 more tests in `character-presets.test.ts` (11 total).
- Next: FK pose evaluator + weight transfer (CHAR-01) feeding V3-TIME motion inspection (foot sliding, clipping, collisions); a gesture/expression editor in the animation panel; run cycle and idle poses.

## Phase 3B/TIME third slice handoff
- Done: `pose.ts` (`parseTransform`, `poseAt`, `inspectMotion`), service method + route + UI button, `motion-inspect.test.ts` (6). A walk from `walk.ts` passes (max slip under 0.75 px); a body glided across the ground with feet planted fails.
- Next: unified motion timeline (V3-TIME-01) and narration timing estimate/reconcile (V3-TIME-02), then V3-CAM-01.

## Phase TIME slice handoff
- Done: `motion-timeline.ts`, `retimeMotion` + `retime` operation, `motionTimeline`/`motionTiming` service methods and routes, `MotionLanes.tsx`, `motion-timeline.test.ts` (5).
- Next: V3-CAM-01 camera (reuse render/camera.ts), then ENV/PHY or the DEP leftovers.

## Phase 4 CAM slice handoff
- Done: `camera-framing.ts` (`easeAt`, `windowAt`, `inspectFraming`, `suggestTracking`), `cameraFraming` service method + route, panel UI, `camera-framing.test.ts` (5). Found and fixed a rounding-outside-the-picture bug in the first draft of `suggestTracking`.
- Next: environment motion (V3-ENV-01) or the DEP/UI-05 leftovers.

## Phase 3C ENV slice handoff
- Done: `environment-presets.ts` (`compileEnvironment`, `loopPeriod`), hook in `readMotion`, `environment-presets.test.ts` (8).
- Next: V3-PHY-01 lightweight physics (springs, gravity, ground contact, attachments) on the same track model; then ENV-02 (creatures, lighting, shadows), UI for presets, DEP/UI-05 leftovers.

## Phase 3D PHY slice handoff
- Done: `physics.ts`, `sampleTrack` export in `model.ts`, `addPhysics` + `physics` edit in the service, `physics.test.ts` (8).
- Next: PHY-02 (footprints, dust, splashes, vegetation response, contact shadows) builds on drops' impact reports; ENV-02; UI for character/environment/physics specs; the DEP and UI-05 leftovers; AI items need a provider.

## Procedural motion editor handoff
- Done: `ProceduralMotion.tsx` (twelve effects across Character, Environment and Physics built from plain fields: pivot from the rig joint when there is one, no AI), `addProcedural` + `procedural` motion edit (the `physics` edit already existed), test in `environment-presets.test.ts`.
- Browser-verified on a stored, rigged scene imported into a scratch project (`import` + `approve-artwork`): the panel added a follow-through spring (track `cape:rotate` appeared in the saved motion); the Motion timeline (6 lanes), Inspect motion (no feet found, reported as not checked) and Check camera framing ran with no console errors. Not yet clicked in that run: Retime (no measured narration), Use this camera, and the other ten effects.
