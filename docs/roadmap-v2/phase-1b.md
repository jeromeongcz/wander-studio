# Phase 1B — job reliability and recovery

Status: implemented for project-scoped jobs and locally verified; integration review pending. Depends on Phase 1A / PR #7. Standalone Research Studio batches use their own SQLite checkpoint owner and the same integrity checks as project jobs.

## Changes

- Schema v14 adds durable SQLite stage checkpoints, input fingerprints, SHA-256 output integrity, attempt counts, diagnostics and stage order. They are separate from pruneable caches. Checkpoint metadata is exposed through the Jobs API; raw generated outputs are not included in job lists.
- Explicit retry inherits saved stages while preserving the original failed job. Matching outputs are replayed through the existing generation parsers and validation. Changed input or corrupt output fails closed. Repair from a selected stage drops that stage and the later suffix from the retry, preserving earlier completed responses and all original history.
- Animated SVG text and consented vision responses are checkpointed. Resume goes through the scene generation admission/consent flow again and verifies the scene/version/revision, provider/configuration/model, settings, references and operation. Generic job retry cannot bypass reference/provider confirmation. Reference bytes remain transient and must be reattached after restart.
- Sketch batches retain completed linked pictures (checking file hashes) and reuse saved responses for unfinished pictures. Research project jobs retain response checkpoints and their original avoidance list; replay avoids duplicate topic insertion and preserves human approval/use state while refreshing link diagnostics.
- Queue admission validates artifact/project/kind and research-batch ownership. Queued research/sketch work checks its pinned provider/model/configuration fingerprint before sending anything. Heavy jobs check available disk/memory before executing.
- Job failures have explicit classifications and recovery instructions. Only explicitly declared, safe transient stages may auto-retry, with at most three attempts. Generic provider errors do not auto-repeat. Manual retry remains an explicit user action.
- Watchdog deadlines abort stalled work. Late progress/output cannot become success after cancellation. The serial queue waits for a noncooperative operation to exit, and retry/deletion is blocked while it is still active. External media commands use forced termination on cancellation/timeout.
- Jobs displays checkpoint state, retry/repair and recovery instructions. Storyboard exposes confirmed resume and a repair point. Deleting job history explicitly warns that its recovery stages are removed too.
- Existing Animated SVG rendering still verifies media integrity, preserves a prior verified clip on failure, and recovers/reuses local rendering without resending interrupted AI work.

## Verification

- `npm run typecheck` — server and web pass.
- `npm run build:web` — production build passes.
- `npm test` — **275 passed, 0 failed, 3 capability skips**, 278 total, on Linux / Node 24.22.3. The skips are macOS speech, Chromium rendering and a platform font fixture.
- Eleven added recovery tests cover real database reopen, response reuse after motion failure, fresh human approval, input changes/corruption, targeted suffix repair, bounded retry classification, cancellation, noncooperative watchdog draining, resource rejection project/provider ownership, and retaining completed sketch assets while retrying only a failed scene.
- Additional focused regression: 40 tests pass, covering recovery, research, sketches and exact copied Animated SVG prompts.
- The real API/database-reopen test proves one artwork request across the failed attempt and confirmed recovery; only the failed motion request repeats. It does not claim a measured token/cost reduction against a live provider.
- Full-suite regression caught an HTTP status compatibility change for stale revisions; the old status was restored and the exact prompt tests pass.

## Recovery runbook

1. Inspect the failed job and saved stage metadata in Settings → Jobs, or its scene in Storyboard.
2. For non-generation jobs, resume saved stages or choose an explicit repair point. Restore a missing/corrupt already linked asset before retrying.
3. For Animated SVG generation, return to the same scene, restore the original provider/model/settings, reattach any references, select saved response recovery and confirm generation. Choose a repair point only if the corresponding response needs replacing.
4. A changed fingerprint never automatically discards older outputs. Either restore the original inputs or start a separately confirmed new job.
5. Review and approve the resulting draft. Checkpoints never grant approval.

## Limits and remaining work

- For an interrupted standalone batch, use **Resume from saved responses** in Research Studio. The same provider and configuration must still be selected. The action replays committed responses, requests missing responses, and retains topic IDs and human decisions. Original failed attempt diagnostics remain in SQLite. Legacy batches without a provider fingerprint can be inspected and a new batch started. A batch with unusable but completed responses may require a new run.
- Verification on Linux x64, Node 24.22.3: 42 focused tests passed. Both typechecks and production build passed. Full suite had 286 passes, 0 failures and 3 capability skips (macOS speech, Chromium, platform font).
- A provider response lost before its SQLite commit cannot be recovered or proved complete. Retrying that unknown stage requires explicit user action; exactly-once provider billing is not promised.
- A checkpoint records a received response; the pipeline still checks semantic validity. An unusable saved response may require explicit stage repair. Repair may issue new provider calls, and the UI says so.
- Generic asynchronous code that ignores AbortSignal cannot be safely force-stopped inside the server process. The watchdog reports the failure and holds the queue until the operation exits (or the app restarts), rather than overlapping heavy work.
- Queue coordination and settings writes have a single-server-process contract. Resource admission uses available disk and OS-reported free memory; it is not a hard container memory reservation.
- Project ZIP archives do not yet provide full application/job-history backup. Broader backup/recovery is tracked under Phase 6.
- Provider usage accounting/budgets and deterministic motion amplification remain Phases 2 and 3. The current work does not claim those phases are complete.

## Gates

- [x] Audit the job/AI/render paths and preserve existing approval and CPU-only behavior.
- [x] Include tested Phase 1A prerequisites on this feature branch.
- [x] Implement durable project-job recovery and add failure/cancellation regressions.
- [x] Document tested behavior and limits.
- [ ] Phase 1A approved and merged into integration; refresh this branch after merge.
- [ ] Phase 1B approved and merged into integration.
