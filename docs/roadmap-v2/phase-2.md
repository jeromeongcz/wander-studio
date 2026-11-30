# Phase 2 — implementation and verification status

Branch: `feature/ai-token-optimization`, based on `main` (`91bac51`). PR targets `main` as explicitly requested. Production build and full regression testing are deferred to final roadmap integration; the roadmap's older integration-branch/build gates are not treated as completed.

## Implemented

- Central persisted provider/profile workflow policies, with independent Economy, Balanced (initial), Quality and Custom assignments. Existing credentials and three legacy stage overrides are retained. Economy enables exact-result reuse and adaptive optional-pass defaults; explicit stage controls remain authoritative.
- Model/reasoning inheritance is temporary override → actual workflow process → global provider assignment → existing provider selection. Settings expose supported process assignments; combined artwork/rigging requests share their actual dispatch process, and local-only operations explain why no model is dispatched. Animated SVG offers a temporary override without changing saved assignments.
- Codex uses its installed ACP model/configuration metadata; Ollama uses installed tags and model information; OpenRouter uses live zero-price text catalogs. Claude Code has a documented pinned-ID catalog fallback, explicitly labelled as not account discovery. Unknown reasoning capabilities are disabled, never invented. Unpinned provider defaults and unavailable metrics are disclosed.
- OpenRouter checks current model and endpoint pricing before dispatch, rejects missing/nonzero applicable prices and incompatible modalities, pins one verified route, sets zero-price ceilings and prohibits fallback. Rate-limit retries are bounded; there is no automatic model rotation or paid escape route. No external image generation models are added.
- The existing header indicator becomes a dropdown showing selected profile, actual execution model when reported, stage, reasoning, health/error data, active requests/jobs, reported usage/cost and saved assignments. Provider/profile switches require confirmation. Settings and header share persisted state and update events; unsaved drafts are retained when another control changes saved settings.
- Queue snapshots preserve original provider/profile/model/reasoning across settings changes and recovery. Credentials/endpoints changing still require a newly confirmed request. Animated SVG recovery retains its original policy after database reopen while continuing to require provider/reference consent and matching content checkpoints.
- Durable per-request execution records distinguish requested model from provider-reported model, known token/cost values from unavailable values, and successful/failed/interrupted calls. Duration and shared-process CPU/RSS samples are measured. Exact-response caches are opt-in and keyed by provider configuration, stage, model/reasoning, prompt, references and generation options, with output integrity checks; checkpoint replay does not generate another provider request.
- Request quotas are enforced before dispatch. Token/cost controls compare available provider-reported usage against daily thresholds; they are not an exact future billing reservation. Monetary caps are refused where the adapter cannot enforce them; OpenRouter remains free-only. A request quota is the reliable option when token/cost reporting is absent.
- DET-01: bounded local JSON/SVG syntax repair precedes validation, preserves semantic strings, named groups and references, and does not strip unsafe markup to make it pass. Only outer fences/BOM/whitespace, trailing JSON separators outside strings and bare XML ampersands are repaired. Original schema/security checks still run. Successful repair hashes/change descriptions are recorded without duplicating authored output. Unrepairable SVG requires explicit AI-repair opt-in; no silent escalation is allowed.
- BEN-01: explicit 2–4 candidate comparisons use equivalent prompts and optional consented references through the same adapters, policies and budgets. Representative still/layered output receives local SVG validation; rubric approval/rejection and validation feedback are stored. Metrics and approved-sample recommendations are available without silently changing assignments. Without approved measurements, no exact model quality/cost ranking is invented. Research, script, still and layered generation link request provenance to their outputs; approval/rejection, validator outcomes, retries and corrections are recorded through the existing workflow actions and checkpoint lineage. These are observed events, not inferred visual quality scores.

## Verification and remaining gates

| Area | Status |
| --- | --- |
| Policy validation, migration, inheritance, quota, cache integrity, metrics persistence and missing metrics | Fixture-verified |
| Free pricing/endpoint rejection, route restrictions and bounded rate-limit behavior | Fixture-verified; live OpenRouter availability/routing unverified |
| Local repair/security, provenance and no implicit AI repair | Fixture-verified with existing SVG/animation schema checks |
| Generic policy snapshots and Animated SVG recovery after reopening SQLite/changing defaults | Fixture-verified |
| Settings/header, process controls and benchmark UI | Implemented and typechecked; interactive browser verification pending |
| Codex/Claude/Ollama discovery and reasoning across installed account/model versions | Implemented; machine/account-dependent verification pending |
| Exact model recommendations for every task/profile | Measurement-driven implementation; representative approved live comparisons still needed |
| BEN-01 feedback attribution and controlled comparison | Implemented with fixture-verified approval/correction linkage; live representative comparisons and broader provider-specific event coverage remain unverified |
| AI-DEF-11 production build/full regression/integration review | Deferred as requested |

Targeted verification: **59 tests passed, 0 failed** across workflow policies, adapters, generation and the added recovery check. Server/web typechecks passed. No production build or full regression suite was run for this change. No live paid provider generation was used. Phase 3 and later work was not initiated.

Provider references checked during implementation: [OpenRouter routing](https://openrouter.ai/docs/guides/routing/provider-selection), [Ollama thinking discovery](https://docs.ollama.com/capabilities/thinking), [Claude Code model configuration](https://code.claude.com/docs/en/model-config), and the installed Codex ACP adapter metadata implementation. These verify interface choices, not availability in a particular signed-in account.


## Deferred to final roadmap verification/integration

PR #23 remains the preserved Phase 2 implementation. Its 59 targeted tests and completed typechecks are not rerun solely to close a roadmap checkbox. Current Phase 3 work consumes the implementation and checks only affected Phase 3 paths.

Final verification must cover the pending requirement details in ROADMAP-V2.md: real provider/account/catalog/version/reasoning compatibility (AI-DEF-02–05), initial and measured recommendations (AI-DEF-04/BEN-01), live free-only endpoint/pricing/rate-limit behavior (AI-DEF-06), responsive/keyboard settings and header state, concurrent jobs and unsaved-draft synchronization (AI-DEF-01/03/07–09), exposed versus unavailable streaming/vision/CLI usage/cost and event attribution (AI-DEF-10/BEN-01), representative opt-in comparisons and repair/provenance integration (BEN-01/DET-01), then production build, full regressions, review and integration (AI-DEF-11). Existing checked items reflect fixture-verified portions; remaining unchecked items stay unchecked until the corresponding checks are completed. Do not initiate paid/live comparisons just to change a checkbox without the required opt-in.
