# Phase 3 — Animated SVG motion tools

Status: implemented and locally verified. Integration review is pending.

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
