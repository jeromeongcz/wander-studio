# Phase 1B extension: dependency tracking and selective recovery

Implementation branch: `feature/job-reliability-recovery`, based on `main` at `91bac51`.

## Audit and reuse

The baseline already has `artifact_deps`, immutable artifact versions, approval events, version restoration, durable job/studio checkpoints, bounded retry, pinned provider admission, cancellation, resource checks, a watchdog, per-scene sketch attachments, Animated SVG revision history, scoped layer/motion refinement and verified render caches. These remain the execution and storage infrastructure.

Still generation makes one complete SVG request per scene, then validates and rasterizes it. Layered generation also requests complete SVG artwork; its named groups are not independent provider requests. The existing optional direction/review/refinement stages and motion requests have response checkpoints. No per-group completion counts or retries are invented for a monolithic response.

## DEP-01

- Schema v17 adds version-bound dependency input receipts. The existing DAG supplies research, base/localized script, storyboard, still visuals, narration, captions, composition and final-render dependencies.
- SHA-256 fingerprints use canonical JSON. Each saved version records consumed upstream content. Storyboard-to-still edges project only that scene's visual description/style/look/type and shared style direction, preserving other scenes and stills when timing, narration or editorial metadata changes. Compositions consume the storyboard as a whole.
- Visual settings keys include canvas format, caption clearance and applicable category direction. Provider/model configuration is excluded. Changing providers does not by itself make saved assets stale or discard caches. Existing provider-pin checks still protect job admission/recovery.
- Resource graph nodes describe retained media/audio hashes, character/reference provenance, layered artwork, rigging, motion, scene renders and assembly renders. Layered package receipts live in the existing revision JSON. Source/reuse references point to immutable recorded identities; later work does not overwrite them.
- Dependency snapshots cover content versions, approval state, consumed fingerprints and resource revisions. Staleness propagates through the existing DAG even if an intermediate asset has not yet been regenerated. Old projects acquire artifact receipts before their first edit; legacy scene packages use their existing source fingerprint conservatively until explicitly revalidated.
- Restore preserves the original version's dependency receipt when available, so restored bytes are checked against current inputs. Human approval records acceptance against current dependencies; monitoring never grants approval.

## DEP-02

- Artifact saves preview affected saved dependents before confirmation. The snapshot is checked again in the save transaction to reject concurrent edits.
- **Dependencies & recovery** in the existing artifact review bar opens the project graph. Select saved content to retain/revalidate, or select still scene artwork to regenerate through the existing sketch queue. The dialog previews dependent artifacts and identifies protected work. Regeneration requires confirmation, retains prior assets/versions, and leaves skipped stale dependents stale.
- Script, audio, captions, layered artwork, targeted layer/rig/motion operations and renders continue using their existing stage-specific generation and approval controls. Unsupported operations are not dispatched as generic jobs.
- Layered artwork, rigs and motion can be explicitly retained/revalidated as a new draft. Unselected stale motion remains stale; old renders remain in historical revisions and must be rendered again for the new draft. Changed motion duration must be corrected before accepting it. Existing approval gates remain in force.
- Still jobs persist checked SVG output separately from the raw response and attachment receipt. Recovery verifies the recorded asset identity, current prompt and actual file hash. Successful scenes are retained without resending their request, including after SQLite reopen and cancellation. An explicit repair within one scene preserves the other scenes' checkpoints even when they occurred later in the batch.
- Generation admission captures scene target versions/prompts. Changes during provider work, rasterization or asynchronous media import prevent late publication over newer edits. The successful response/validated SVG checkpoint stays available.
- Jobs API exposes actual `asset_progress`. Scene Generation and Job Manager show attached still artwork completed/total; layered jobs show one validated monolithic artwork checkpoint, separately from job/stage progress. A completed artwork checkpoint does not imply completed motion, rendering or human approval.
- Dependency receipts are included in project ZIP archives. Existing archive limits still apply: these archives are not full application/job-history backups.

## Verification

Verified on Linux x64 / Node 24.22.3 on 2026-11-29:

- `npm run typecheck`: server and web passed.
- `npm run build:web`: passed. Vite reports its existing large-chunk advisory; this is not a build failure.
- Focused dependency/recovery/engine/storyboard/still/layered tests: **54 passed, 0 failed**.
- `npm test`: **311 passed, 0 failed, 3 capability skips**, 314 total.
- `git diff --check`: passed.

Ten new tests cover scene-only edits, audio/editorial metadata and provider-setting isolation, selective revalidation/version restoration, database reopen, preserving independent scene checkpoints during repair, API ownership/concurrent snapshots, still recovery/counts after restart, cancellation with approved artwork, concurrent manual edits and layered component revalidation. The existing Animated SVG restart test also verifies its new validated asset checkpoint/count alongside response reuse and fresh approval.

Tests use deterministic provider fixtures, the real API/queue/SQLite reopen path, SVG safety parsers and the CPU media pipeline. No live paid provider calls are used. Capability skips are Chromium, macOS speech and the platform font fixture. Independent PR review and integration remain pending.

## Limits

- Unreturned or uncommitted monolithic output cannot be recovered as individual layers. Retry of an unknown provider request remains explicit; exactly-once billing is not promised.
- Animated generation recovery keeps its existing renewed-provider/reference-consent requirement. References must be reattached after restart where required by the existing admission flow.
- Source receipts and asset identities supplement existing file/render integrity checks. Graph monitoring does not decode every media file on every refresh.
- Native-platform capabilities and live-provider behavior are only covered where the regression environment supports them. Interactive browser coverage is limited to web compilation/build and review of the existing UI integration.
- Phase 2 and all later roadmap requirements remain outside this PR.
