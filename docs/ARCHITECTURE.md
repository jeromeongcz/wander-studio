# Architecture

How the code is laid out and where each project rule is enforced. For design intent and known gaps see `TECH_BLUEPRINT.md`; for work status see `ROADMAP-V3.md`. Paths are relative to the repository root.

## Packages
| Package | What it is |
|---|---|
| `app/shared` | Ids (ULIDs) and the artifact state machine (`states.ts`): the allowed transitions and which target states only a user may set. Imported by server and web. |
| `app/server` | Node 22, TypeScript run directly (erasable syntax only, `.ts` import suffixes), Fastify, `node:sqlite`. |
| `app/web` | React + Vite UI. Talks to the server only through `/api`. Six steps: Research Studio, Creative Studio (Plan, Script, Languages, Storyboard, Animation Direction), Visuals & Animation, Voice & captions, Compose & render, Publish (`src/pipeline.ts`). |
| `scripts/` | `seed-demo.mjs`, `preflight.mjs`, `web-build.mjs`, smoke runners. |

## Server layers (outside in)
1. **`server.ts`** reads settings, builds the LLM provider registry, creates the logger, binds `127.0.0.1` only, and serves the built UI.
2. **`api.ts`** builds the Fastify app: host and origin checks, error mapping (`EngineError` code to HTTP status in `STATUS`), request logging, uploads helpers, then calls one `register…Routes(app, context)` per file in **`routes/`** (projects, artifacts, scripting, storyboard, assets, audio, rendering, publishing, characters, style, templates, research, notifications, operations, llm). A route file receives only what it uses (`studio`, `engine`, `config`, …). Every HTTP route is a user action.
3. **`services.ts` (`Studio`)** is the service layer: kind-specific validation on top of the engine, plus the sub-services it owns (`assets`, `audio`, `render`, `archive`, `publish`, `cache`, `templates`, `research`, `writer`, `sketches`, `directionWriter`, `characters`, `animation`, `lifecycle`, `locales`, `lexicon`, `jobs`). Job kinds are mapped to work in `job-handlers.ts`.
4. **`engine.ts` (`Engine`)** is the generic artifact core: create, save, submit, approve, reject, invalidate, history. It knows nothing about video. `pipeline.ts` holds the dependency edges between artifact kinds.
5. **`db.ts`** holds the migrations, an append-only list (never edit an old one).

Creative Studio (`research/creative-plan.ts`, `routes/creative.ts`) coordinates the existing script writer, storyboard drafting and direction writer as one `creative_plan` job with per-stage checkpoints, a unified scene review, an impact preview and "Approve Creative Plan". It adds no artifact kinds or tables and never approves AI output. `research/creative-config.ts` holds the one project configuration (`settings.creative` plus the existing `formats`, `cinematic` and `animatedSvg`), stale detection and the gate for Visuals & Animation; `app/shared/src/creative.ts` is the pure completion function used by both the nested stepper and the gate.

`studios/ending.ts` is the one catalog of ending styles (descriptions, script guidance, closing-scene direction, motion guidance, promotional-phrase check); a call to action is one choice and never the default.

Other server areas: `animation/` (the deterministic motion engine and its editors), `render/` (timeline, FFmpeg composition, QC, render cache), `audio/`, `captions/`, `providers/` (LLM, stock media, image-to-video), `research/`, `studios/` (per-stage content rules), `publish/`, `jobs.ts` (durable queue), `scene-status.ts` (per-scene freshness).

## Where the rules are enforced
| Rule | Enforcement point |
|---|---|
| Only the user approves | `engine.ts` transition check against `USER_ONLY_TARGETS` (error `USER_ONLY`). HTTP routes pass actor `user`; providers and AI pass `ai`/`system`. |
| Approved work is protected | `engine.ts` save refuses an approved artifact without `reopen` (error `PROTECTED`); versions are only added. |
| Narrow invalidation | `engine.invalidate(id, note)` walks the dependency edges and marks only transitive dependents `needs_revision`. New artifact kinds must add their edges in `pipeline.ts`. |
| Free first, no silent fallback | Providers are chosen by id (`providers/llm/registry.ts`). OpenRouter checks the live price before sending and refuses if it cannot verify the model is free. Budgets are checked in `ai-budget.ts` (error `BUDGET_EXCEEDED`). |
| Truthful status | Renders, assets and exports are marked done only after ffprobe or hash checks; failed work leaves no partial files or rows. |
| Caption text from the script | `captions/` takes timestamps from audio or ASR and text from the approved script; changing text needs an explicit `override`. |
| Privacy | `redact.ts` and `logger.ts` scrub credentials, e-mail addresses and the home folder; the API accepts only loopback hosts (and one configured proxy host) and rejects cross-origin writes. |

## Logs
One JSON object per line in `data/logs/wander.jsonl` (see `TECH_BLUEPRINT.md`, "Logs and accessibility checks"). Never request bodies, headers or job parameters.

## Tests
`npm test` runs `app/server/test/*.test.ts` with `node:test`, including a real FFmpeg render (about a minute). Heavy behaviour is covered by `e2e-acceptance.test.ts`. One file: `cd app/server && node --test test/<file>.test.ts`. `WANDER_DEBUG=1` shows real 500 messages. `npm run typecheck` checks server and web. `npm run test:a11y` needs a built UI and Chromium. Tests that fail for environment reasons in this container (remote import, image prompt, transitions) are listed in the handoff notes, not skipped in code.

## Adding things
- **A new artifact kind:** add its states and edges (`pipeline.ts`, `app/shared`), a validator in `services.ts`, tests for approval, protection and invalidation.
- **A new table:** a new migration appended to the end of the list in `db.ts`.
- **A new error:** `new EngineError(code, message, details)`, and map the code to a status in `STATUS` in `api.ts`.
- **A new route:** a function in the matching `routes/*.ts` file, or a new file registered in `api.ts`.
- **A new provider:** implement the interface in `providers/types.ts` (id, capabilities, license, health check) and register it explicitly; never as a fallback.
