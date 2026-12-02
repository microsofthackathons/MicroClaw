# OpenClaw 2026.11.13 shared-runtime validation

Date: 2026-12-02. Bundled core: 2026.10.10 → 2026.11.13. MicroClaw: 1.0.1 → 1.0.2.

This record covers the shared desktop, native Windows execution, Weixin channel, Todo plugin,
local model integration and installer changes. Build outputs and private trial profiles stay local.
Integration-workspace observations below are distinguished from checks of this upstream branch;
they do not assert that every configuration or external account has passed acceptance.

## Source and runtime

- [Official release](https://github.com/openclaw/openclaw/releases/tag/v2026.11.13).
- The core npm tarball SHA-256 is `2fae5b891a0bafa93fcd9b293d1ea09eaf282b099a44c2cfdbf0587ac169ce84`, checked against npm integrity and the official release manifest.
- Node 26.13.0 was used locally; the core requires `>=24.16.0 <25 || >=26.1.0`.
- Weixin remains 2.4.6 with its reviewed SDK target updated to 11.13. The local-model provider remains the separately reviewed 2026.10.5 package.

## Compatibility changes

1. Update installer/build pins, plugin host declarations and the product version without unrelated dependency upgrades.
2. Audit the minified 11.13 modules and retain exact SHA-256 and single-match patch points. Unknown source is rejected. Nine protected modules cover approval forwarding, prepared execution identity, native dispatch, execution descriptions and the Cron resume fence.
3. Keep operator-only one-use approval, command/CWD/access bindings, final dispatch authority, fail-closed handling of uncertain execution and remote approval identity checks.
4. Scope the negative CWD readiness probe to its explicit readiness Agent and transition session. An unowned `node` session fails before CWD enforcement when multiple Agents are configured; that error is not accepted as a successful directory denial. The native positive readiness-proof session contract is unchanged.
5. Correct the Windows exec tool description to match the bundled Node's CMD transport and explicit PowerShell calls. Preserve denial guidance and the non-Windows branch. Verify the description actually returned to a model by `tool_search`; `tools.catalog` can expose only a short label.
6. Avoid generating retired heartbeat configuration. Cross-version installation runs the target Doctor after a verified recovery point and before strict target configuration validation. Fresh fixtures mark their explicit plugin-policy migration complete.
7. Update model configuration RPC usage, local-provider host capabilities, approval-display and system-Agent input adapters.
8. Add the reviewed 11.13 lightweight snapshot contract, including Todo data and browser/Parallel classification. Unclassified plugins remain rejected.

## Shared-runtime evidence from the local integration workspace

| Check | Observed result |
| --- | --- |
| Actual 11.13 Gateway + packaged Windows Node | Full BaseContainer CMD/PowerShell execution, consent, mode changes and outside-directory denial passed. |
| Readiness and automatic transitions | 68 tests passed, including the actual 11.13 multi-Agent session resolver. |
| Source-bound compatibility and approval replay | 80 tests passed against actual published modules, including the Windows description and unchanged non-Windows behavior. |
| Weixin packaged runtime | 22 tests passed; the actual host loaded the plugin. Real phone sign-in and message delivery were not run. |
| Todo and system approvals | Actual Gateway integration tests passed. |
| Local-model provider | Isolated install, enable/disable, hot reload and model-download confirmation/cancellation passed without model weights or inference. |
| Goals G01/G03 | Real Copilot `gpt-6.1-sol`, independent persisted-state checks and graceful shutdown passed. Two initial G03 startup failures were retained before the readiness fix. |

The Goals harness now accepts only reviewed credential runtimes, resolves named exports in
minified modules, and restores only the selected provider through native protected storage.
A synthetic-token round trip against the real 11.13 API passed without exposing actual credentials.
Fresh profiles use the current configuration contract. Definitive startup security failures are
detected promptly; report writes preserve the previous file while retrying temporary Windows locks.

## Installer transaction evidence

Synthetic history was seeded through the real 10.10 Gateway using a preserved desktop ASAR.
The migration harness then used frozen installer modules, the target desktop ZIP and its manifest:

- A failure injected after the real Doctor/history checks rolled back to 10.10 with prior history and protected files intact (517.70 seconds).
- A 10.10 → 11.13 upgrade preserved history, allowed a new write and retained it after restart (367.86 seconds).
- Same-version repair was verified again after the multi-Agent fix, preserving history and protected files and reporting 11.13 after restart (211.69 seconds).

These are isolated data/runtime transaction tests, not a complete graphical Windows installation.
The later exec-description change affected only the reviewed compatibility resource; installer source
identity was unchanged. Those earlier migration runs are not represented as a new run of this PR's
packaged executable. Reproducible entry points are `scripts/verify_bundled_runtime_upgrade.py` and
`scripts/verify_bundled_history.cjs`.

## Validation of the upstream split

Checks completed in the isolated upstream checkout with its own clean npm dependencies:

| Check | Result |
| --- | --- |
| Desktop Vitest | 2,848 passed, 70 conditional skips; the Todo, Weixin and prepared-resource prechecks also passed. |
| Renderer Vitest | 1,216 passed, 2 skips. |
| Focused published-runtime suites | 148 passed with the real 11.13 package enabled. |
| Shared Harbor framework | 32 passed, including the actual protected credential API round trip with a synthetic token. |
| Harbor Python environment adapter | 5 passed. |
| Python unittest discovery | 578 passed, 6 skips (584 discovered). |
| Backup JavaScript checks | 12 passed. |
| Build and static checks | Desktop/renderer compilation, full Prettier check, ESLint and Ruff check/format passed. Existing vendored Weixin warnings remain. |

The initial Harbor startup fixture still modeled the distribution-specific bridge; it was corrected
to the upstream Goals readiness API and given a bounded unit-test wait, then the full shared harness
passed. The split starts from upstream main, retains
the existing Goals-only Harbor entry points, and carries shared fixes without introducing other
distribution-specific service code or task packages. Existing Agent deletion was already merged
in upstream #402 and is not introduced again here.

## Boundaries

- Real Weixin phone sign-in and delivery remain NOT_RUN; native-host and mocked-service checks do not replace them.
- No real user installation, HKCU/Defender/shortcut flow, production rollout or independent Windows VM installation was performed by the local migration harness.
- Local packages were unsigned. Publication and signing remain separate release steps.
- The runs are compatibility and recovery checks, not a performance baseline or a claim that every end-user task passes.

See the [upgrade runbook](openclaw-bundled-upgrade-runbook.md) and [implementation plan](../plans/2026-12-01-openclaw-11.13-upgrade.md).
