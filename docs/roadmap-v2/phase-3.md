# Phase 3 — Animated SVG motion tools

Status: core motion tools remain implemented and locally verified. The extension below has focused verification; interactive and final integration gates remain pending.

## Workflow

- In Storyboard → Animation, choose one to six moving layers and select a strength from 1.5× to 6×. **Make motion more visible** scales excursions from the first keyframe locally. **Refine with AI** remains a separate action for prompts that change the choreography.
- The track timeline lets you preview keyframes and edit the time, value, or easing of an eligible numeric track. Edits must keep keys in order and stay within the scene duration. **Undo latest** restores the preceding motion as a fresh draft when the two revisions share the artwork and rig.
- **Add local secondary motion** applies float, sway, or parallax. Float makes one rise-and-return cycle over the scene. Sway uses a saved rig pivot. Parallax applies increasing sideways travel to top-level groups selected back to front. These presets add tracks and reject conflicts with existing tracks.
- Each edit requires the current artwork revision and its artwork approval. The result is a new motion draft. The exact SVG, rig, metadata, artwork approval, and earlier revision history are retained. Review and approve the draft before rendering. The local tools use no provider or GPU.

## Validation

Amplification applies one factor per track across all its axes and keys. It keeps timing, easing, pivots, and the first pose. Numeric bounds and saved rig limits can reduce the requested factor. Translation gain also respects a relative canvas budget of 25% per axis, without shortening existing travel. The result reports applied and skipped tracks. Baked walking motion and identifiable IK chains are protected, including ancestors whose transforms could move contact points. Packages saved before IK IDs were introduced use a conservative nested-rotation check.

Server and web typechecks and the production build passed. The full suite had 290 passes, zero failures, and three capability skips.

On a six-second CPU raster fixture at 360 × 640, a subject with 6 pixels of original horizontal travel moved 24 pixels after applying 4×, with the same starting position. Further tests cover rig clamping, stale revisions, artwork and approval preservation, motion-only undo, contact protection, and preset conflicts. The fixture measures repeatable motion in the renderer. The exact effect varies with the scene and the approved artwork.

## Limits

- No automatic framing or collision solver is applied. Preview the result for edge clipping and overlaps. Parallax benefits from artwork that extends past the frame.
- Amplification and the timeline editor cover numeric transforms and opacity. They preserve path, paint, and visibility tracks. For solved walk and IK changes, adjust the motion definition rather than editing its baked keys.
- The timeline edits existing numeric keys. Adding and deleting arbitrary keys and editing other track types remain available through animation JSON.


## Motion correction extension

Dependencies are available on the preserved PR #23 branch: provider/profile assignment resolution, capabilities, snapshots, request budgets and free-only dispatch. Phase 3 adds the single **Motion Correction & Enhancement** process assignment and routes all `refine-motion` requests through it. This work is stacked on `feature/ai-token-optimization`; it does not merge or modify PR #23.

The existing correction interface now defaults to **Animation Engine**, with **AI Assisted** as an explicit choice. Local controls adjust numeric motion intensity, displacement, rotation, speed/active-segment duration and easing, or add float/sway/depth-assigned parallax. Scene duration and the rest pose are retained; faster motion can finish early and hold. Slower motion that would extend the scene is rejected. Solved walking/IK contacts and unsupported nonnumeric tracks are preserved with explanations. Parallax planes must match the existing SVG paint order; no artwork reordering is applied.

**Preview** retains all saved revisions. It returns before/after CPU-rendered samples and bounded diagnostics. **Apply** requires confirmation and acknowledgment of warnings, checks the source revision/storyboard again, and saves a new draft with the original art/rig/approval history retained. Previous renders and attachments stay in their historical revisions. Reset/cancellation discards the preview, and the existing motion-only undo remains available. Preview tokens expire after ten minutes and are intentionally ephemeral; previews can be recreated after restart. Their storage is capped at sixteen entries.

Diagnostics use transformed renderer bounds at seven times for up to twelve targets, four small rendered frames for observed pixel changes, and sampled opaque-pixel intersections for overlapping non-ancestor layers. Explicit background planes and intentional exit/overlap declarations prevent automatic treatment as unintended defects. The report discloses sample coverage and approximation limits for paths, filters, masks and references. Motion change fractions are observations, not an artistic quality score or proof that every instant is safe. No automatic collision resolution, clipping or approval occurs.

Verification: **15 focused tests passed** (9 new and 6 affected existing local-motion tests); affected server/web typechecks passed. Tests cover deterministic repeatability, rest/scene-clock preservation, speed bounds, rig limits and solver protection, explicit paint-order planes, preservation of existing tracks, translated/rotated bounds, actual opaque overlap versus empty-space box intersections, intentional exits, sampled pixel change/stillness, non-destructive preview, explicit apply, stale/reset/cancel rejection, history/undo, zero local provider calls and the shared Phase 2 AI correction model/reasoning assignment. Only deterministic fixtures were used; no live model benchmark was run.

Pending final checks: interactive comparison/reset/undo/approval and responsive/keyboard behavior (MOT-COR-03), in-flight browser cancellation and representative complex rendered scenes, actual provider routing/capabilities and budgets, then production build/full regression/review/integration (MOT-COR-05). These gates remain unchecked. Phase 2's passing suite was not repeated; its outstanding checks are deferred as recorded in the phase report and roadmap.
