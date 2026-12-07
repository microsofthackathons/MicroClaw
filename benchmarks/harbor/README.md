# Goals Harbor acceptance

This standalone suite contains only two Goals tasks. Harbor 0.25.0 runs a fixed UI oracle against the real Windows desktop; the model inside MicroClaw performs the actions. The verifier independently checks native tool provenance, the trial's persisted Todo state, session/agent identity, visible results, and graceful cleanup.

| Task | Coverage |
| --- | --- |
| `goals-chat-lifecycle` (G01) | Create, list, rename, complete and delete the same Todo through natural-language chat. |
| `goals-agent-isolation` (G03) | A new conversation of the same agent sees its Todo; another agent sees only its own and cannot modify the foreign ID. |
| `local-model-ui-lifecycle` | Clean-user `zh-CN` cold install of `llama-cpp/qwen3.5-4b-q4_k_m`, 2-turn real local inference, connection removal, strict zero-error gate, and automated install-modal UX telemetry (supports `uiOnly: true` without cloud model credentials). |
| `qwen-model-ui-lifecycle` | Clean-user `zh-CN` Qwen (DashScope) provider setup (`qwen.apiKey` DPAPI-protected), live `/models` discovery, lowest-cost `qwen3.8-flash` default switch, 1 ultra-short chat turn, connection removal, and zero-error/UX gate (supports `uiOnly: true`). |
| `minimax-model-ui-lifecycle` | Clean-user `zh-CN` MiniMax provider setup (`minimax.apiKey` DPAPI-protected), live `/models` discovery, lowest-cost `MiniMax-M3.1-Flash` default switch, 1 ultra-short chat turn, connection removal, and zero-error/UX gate (supports `uiOnly: true`). |
| `web-search-parallel-ui-lifecycle` | Clean-user `zh-CN` keyless Parallel (`parallel-free`) web search setup, `@openclaw/parallel-plugin` hot-install progress, 1 real `web_search` chat turn with grounded URL proof, settings persistence, and zero-error/UX gate. |
| `web-search-brave-ui-lifecycle` | Clean-user `zh-CN` Brave web search setup (`brave.apiKey` DPAPI-protected, masked in screenshots), `@openclaw/brave-plugin` hot-install progress, 1 real `web_search` chat turn with grounded URL proof, settings persistence, and zero-error/UX gate. |
| `web-search-tavily-ui-lifecycle` | Clean-user `zh-CN` Tavily web search setup (`tavily.apiKey` DPAPI-protected, masked in screenshots), `@openclaw/tavily-plugin` hot-install progress, 1 real `web_search` chat turn with grounded URL proof, settings persistence, and zero-error/UX gate. |
| `settings-ui-smoke` | Clean-user `zh-CN` lightweight Settings smoke (`uiOnly: true`, zero tokens): General (gateway status, dark/light theme & tray persistence without touching autoStart), Usage (load & refresh), Privacy (basic/strict PII controls round-trip), About (packaged `build-info.json` version & commit, clipboard copy, update CTA, copyright & legal links), and zero-error/layout gates. |

The suite requires only a packaged Goals build and model credentials. Shared support handles disposable profiles, credential protection, UI evidence and standard Harbor reward files. The Windows adapter is not a security sandbox.

## Setup

Build a complete packaged desktop directory containing the Goals plugin:

```powershell
npm run pack --prefix desktop
.\benchmarks\harbor\run.ps1 -Setup -Check
```

The default configuration is `%LOCALAPPDATA%\MicroClawBench\goals.json`, outside the repository. `-Check` performs no model call. Fill the selected model configuration and point `appPath` at the new packaged executable. Both tasks require an actual model; there is no UI-only substitute.

```json
{
  "schema": 1,
  "appPath": "C:\\path\\to\\win-unpacked\\MicroClawDesktop.exe",
  "model": {
    "provider": "openai-compatible",
    "baseUrl": "https://your-model-endpoint.example/v1",
    "id": "your-model-id",
    "apiKey": "enter-locally-then-run-check"
  },
  "evidence": { "privacy": "local-details" }
}
```

After entering a key, immediately run `-Check`: the input is verified and replaced by a reference to Windows DPAPI CurrentUser ciphertext. No plaintext backup is created. Do not commit or share the configuration, credential cache, or private profile. Existing configuration is never overwritten by initialization.

An existing GitHub Copilot test cache is also supported with `model.provider="github-copilot"`, `model.id`, absolute `model.credentialCache`, and `model.runtimeDir` pointing to the pinned OpenClaw 2026.10.10 package. The credential helper restores only that provider into the new test profile. A cache's existence is not proof that the service will accept it.

## Run

```powershell
.\benchmarks\harbor\run.ps1 -Task goals-chat-lifecycle -Config 'C:\private\goals.json' -Check
.\benchmarks\harbor\run.ps1 -Task goals-chat-lifecycle -Config 'C:\private\goals.json'
.\benchmarks\harbor\run.ps1 -Task goals-agent-isolation -Config 'C:\private\goals.json'
```

Run one desktop trial at a time. Each trial uses a unique marker and a fresh `MICROCLAW_TEST_PROFILE`; it does not import daily todos, chats, or messaging accounts. All mutations go through visible UI or the tested model's Todo tools. Read-only native catalog/history and filesystem observations provide independent evidence; the driver never repairs the model's work by writing the Todo store or invoking mutation RPCs.

The state parser and verifier are independent of the product's TodoStore. They reject missing/stale tool results, wrong agent/session identity, duplicate items, unsolicited reminders, foreign disclosure, unexpected state changes and forced cleanup. A verbal claim alone cannot pass. The bounded history projection is requested explicitly for evidence; ordinary chat history reads retain their default limits.

Reports are written under `reports/<job>/<trial>/`, with verifier `result.json` and `reward.txt`, a screenshot gallery and conversation evidence. Reward is 1 only when all required checkpoints pass. `BLOCKED` prerequisites receive 0 and remain distinct from a product failure. Historical failures are retained. If a trial fails or its processes cannot be confirmed stopped, its `.work` profile remains private for diagnosis.

G01/G03 do not cover scheduling accuracy, restart recovery, or real phone delivery. Runtime/unit tests cover the deterministic reminder contract separately. Real phone checks require a dedicated account/device and separate authorization.

## Framework tests

```powershell
npm ci --ignore-scripts --prefix benchmarks/harbor
npm test --prefix benchmarks/harbor
Push-Location benchmarks/harbor
.\.venv\Scripts\python.exe -X utf8 -m unittest discover -s tests -p test_environment.py
Pop-Location
```

Task definitions follow Harbor schema 1.4 and explicitly register in `runtime/cases.mjs` and the Windows environment allowlist. Additions must provide their own expected state and verifier; absent implementations are not successful runs.

## OpenClaw 2026.11.13

Use a command-line Node version supported by the target core (`>=24.16.0 <25 || >=26.1.0`). New disposable profiles use the 11.13 configuration contract without the retired heartbeat key and explicitly mark plugin policy migration complete.

The Copilot credential adapter accepts only individually reviewed 2026.10.10 and 2026.11.13 runtimes. The 11.13 adapter resolves public exports in minified modules and uses the native protected auth authority store. Its optional synthetic-token round-trip test is enabled with `MICROCLAW_HARBOR_TEST_OPENCLAW_DIR` pointing to the real package. No real token is printed or placed in a fixture.

Report writes retain the prior file while retrying temporary Windows replacement locks. A definitive MXC startup security stop fails acceptance promptly. See the [11.13 validation record](../../docs/reference/openclaw-2026.11.13-upgrade-validation-2026-12-02.md) for shared-runtime verification and its limits.
