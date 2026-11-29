# Phase 1A — security hardening

Status: implemented and locally verified; integration review pending.

## Changes

- API responses expose credential presence rather than saved API keys. Model edits preserve existing keys. Known secrets, structured credentials, bearer values and credential-bearing URLs are redacted at API/error and persistent job diagnostic boundaries.
- Settings writes serialize immutable patches, create owner-only temporary files, flush file contents, and atomically rename. New settings directories are owner-only. Corrupt/unreadable settings fail closed and are never silently overwritten. This is protected local file storage, not an OS keychain or encryption service.
- Untrusted stock downloads and research links reject credentials, private/loopback IPv4/IPv6 and DNS answers containing private addresses. Production sockets use the validated DNS answer instead of performing another lookup. Each redirect is revalidated. Stock downloads have one deadline covering DNS, redirects and response-body streaming, byte caps and partial-file cleanup. Explicitly configured local AI endpoints remain supported.
- Provider failures propagate without invoking fallback. Startup restores provider/model/video-stage settings and leaves an invalid or absent selection unset. Multi-request research/sketch jobs retain the provider instance and model they started with; Animated SVG retains its existing admission-time provider/reference pinning.
- Settings patches validate and persist before becoming visible to running services.

## Verification

- Dependency install: `npm ci`.
- Compilation: `npm run typecheck` (server and web).
- Production build: `npm run build:web`.
- Full regression: `npm test`; final counts recorded in ROADMAP-V2.md.
- Focused security tests cover IPv4/IPv6/encoded hosts, mixed DNS answers, cancellation before connection, secret-safe responses and persisted job diagnostics, concurrent settings patches, corruption/recovery, restrictive file permissions, key preservation, invalid patch rejection and no fallback.
- Asset API regressions include a response body that never finishes; the deadline rejects it and leaves no asset or partial cache file.
- Repaired baseline tests to accept the shipped resvg renderer and select an installed test font explicitly. The real macOS speech acceptance test is explicitly skipped on Linux. Chromium-only rendering and a platform font fixture remain capability skips when unavailable; no claim of verification on unavailable platforms.

## Gates

- [x] Audit existing implementation and dependencies.
- [x] Sync with develop/roadmap-v2.
- [x] Implement incrementally and preserve approval gates and CPU rendering.
- [x] Add automated security tests and run regressions.
- [x] Document limitations and measured results.
- [ ] Integration PR approved and merged.

## Limits

POSIX permissions protect local credentials from other OS users; they do not defend against a process running as the same user. Windows permission behavior needs verification on Windows. Settings have a single-server-process writer contract. Test-only injected HTTP transports own their DNS/network behavior; production uses the pinned socket implementation. Full real macOS narration acceptance and sandboxed Chromium rendering still require their respective capabilities.

## Credential storage evaluation (SEC-04)

The server runs both interactively and headless. A native backend would use a generic password item in macOS Keychain, a per-user generic credential in Windows Credential Manager, or an unlocked Secret Service collection on Linux. Packaging currently ships no native credential adapter. A missing desktop session, locked collection or denied OS prompt must leave explicit provider selection and the existing key intact.

For a future opt-in migration, identify the item by application, provider and normalized endpoint origin. Write the existing key through the OS API, read it back and compare in memory, then atomically replace the file key with its reference. Repeating an interrupted migration must reuse the same item and verify it again. After a reference has been committed, a missing or locked item should pause that provider and offer explicit recovery. Never silently copy a retrieved credential back into a file. Changing endpoint origin requires a new key. Avoid passing credentials in command-line arguments and exclude the settings file from shared project exports.

The current fallback keeps a single local writer, an owner-only temporary file and atomic replacement. Keep the data directory under a private OS account. POSIX mode 0600 is covered by automated tests; Windows requires an owner-restricted directory ACL and a Windows verification run. The file contains plaintext readable by the account. Operators requiring native protection should leave the saved key unset until a native backend is available. No production keychain migration or native-platform run is claimed.
