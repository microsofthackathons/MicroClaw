# Goals acceptance on upstream main — 2026-11-30

Base: `microsofthackathons/MicroClaw` main at `277c005ecbc87cfaf1764958a468ebae1a128c7c`. The Windows build contains only the Goals feature and its acceptance support on that base. Test profiles are disposable and contain model configuration only; no personal todos or messaging accounts are imported.

## Local checks

| Check | Result |
| --- | --- |
| Desktop `npm test` | 2,795 Vitest tests passed, 61 skipped; Todo and existing resource prerequisite suites passed. |
| Renderer `npm test` | 1,181 passed, 2 skipped. |
| Goals Harbor framework | 24 Node tests passed. |
| Harbor adapter/schema | 5 Python tests passed. |
| Pinned OpenClaw 2026.10.10 integration | Passed; real main-session reminder delivered with zero inference requests. |
| Desktop build, TypeScript, changed-file ESLint/Prettier and Python Ruff | Passed; lint/build warnings remain. |

The initial desktop run failed source-extraction tests because migration had converted `main.ts` line endings to CRLF. Restoring the repository's LF format resolved those failures; no changes to the affected business logic or assertions were needed.

## Real-model desktop trials

Both tasks use the real model through the visible application. An independent verifier checks persisted Todo state, native tool ownership and run identity, visible lists and normal process shutdown.

| Task | Trial | Result |
| --- | --- | --- |
| G01 chat lifecycle | `2026-11-30__17-16-09/goals-chat-lifecycle__cQXn7dt` | PASS, reward 1; graceful cleanup confirmed. |
| G03 agent isolation | `2026-11-30__17-22-59/goals-agent-isolation__HknUjUc` | PASS, reward 1; graceful cleanup confirmed. |

Trial identifiers refer to local ignored reports. Credentials, private profiles, screenshots, raw conversation history and reports are not published.

These two acceptance cases do not establish real phone delivery, scheduling accuracy or restart recovery. Deterministic reminder behavior is tested separately. See [setup and verifier boundaries](../../benchmarks/harbor/README.md).
