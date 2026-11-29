# Phase 2

Status: partial implementation for the review findings. The master phase remains open.

Scope: Usage metadata and budgets, quality profiles, adaptive multi-pass, prompt/reference caching, explicit model routing.

## Execution gates
- [ ] Audit existing implementation and dependencies.
- [ ] Sync with develop/roadmap-v2 before implementing dependent changes.
- [ ] Implement incrementally, preserve existing behavior and approval gates.
- [ ] Add automated tests and run regression checks.
- [ ] Document limitations and measured results.
- [ ] Open pull request into develop/roadmap-v2.

## Implementation from the code review

- Research, script, still sketches, and Animated SVG jobs resolve the configured stage model on the selected provider. Settings scope model overrides to the provider that owns them. Blank overrides follow the selected model. Provider switching without an explicitly supplied model clears the prior global choice.
- Animated SVG project settings allow an optional completion limit per text request. OpenRouter and OpenAI-compatible adapters send `max_tokens`, and Ollama sends `options.num_predict`. A configured limit on an adapter without this capability is rejected before any generation call. Compatible servers are responsible for honoring the requested limit.
- The Jobs view shows counts reported in non-streaming text responses from those adapters. Reused checkpoints make no provider call and do not add another usage record. No live billing or token savings were measured.
- Remaining scope includes streaming and vision usage, Codex/Claude accounting, aggregate budgets, adaptive passes, and prompt/reference caching.

Verification on Linux: server and web typechecks and production build passed. The full regression suite reported 284 passed, zero failed, and three capability skips.
