# Desktop system management approvals

OpenClaw's `openclaw` tool delegates management work to its system agent. These
changes use `openclaw.approval.requested` and `openclaw.approval.resolved`, not the
Windows Node `exec.approval.*` protocol. The desktop must advertise the upstream
`approvals` delivery capability; `exec-approvals` alone does not receive them.
Capabilities describe event delivery. Existing operator scopes are unchanged.

## Ownership

- `desktop/src/system-approvals/service.ts` owns the desktop review queue,
  connection epochs, replay and decision preflight. OpenClaw owns authorization,
  the immutable operation, approval consumption and execution.
- `system-approvals/ipc.ts` exposes four narrow operations to the trusted main
  renderer. The renderer cannot choose a Gateway method, approval kind or payload.
- `useSystemApprovals.ts` adapts the system review queue to the existing
  `PermissionDialog.vue`. There is one approval surface with shared sizing,
  content scrolling, countdown, buttons and keyboard focus handling. `App.vue`
  selects command approvals first and routes system decisions through separate,
  identity-bound events. The former standalone system dialog has been removed.
  `main.ts` only wires lifecycle and events.

This bridge consumes only `system-agent` approvals. Windows Node commands retain
their existing approval and folder-grant path. It does not grant WeChat ownership,
change tool permissions, or implement a second agent-creation API. Plugin-owned
approval flows are outside this module; the generic upstream capability must not
be interpreted as permission to resolve other approval kinds through this IPC.

## Review and execution

System-management summaries are an optional, versioned display extension. A
separate presentation preload reads the actual pending operation at the Gateway
request owner and attaches allowlisted facts bound to the existing proposal hash.
It uses the shared `system-approvals/display-schema.json` registry for every
supported persistent operation. It never parses `description`, inspects agent
names for keywords, or turns persona instructions into permission guarantees.
The upstream config classifier owns path/value redaction; secrets and long or
complex config values are not copied into summary metadata.

The preload is pinned to the installed release and source hashes. Unknown
versions, changed source, missing display resources, invalid metadata, and display
projection errors retain the upstream request. The desktop then shows the original
proposal. Failure to build a summary cannot authorize, suppress or invalidate a
valid base approval. A genuinely incompatible base approval protocol still fails
closed through the existing unavailable-state handling.

The renderer localizes operation/fact keys into a short title, one-sentence effect
and a small field list. Full original text is available through an initially
collapsed “View full change” disclosure. Display facts participate in desktop
preflight comparison, so changing them requires a fresh review token. Approval
authority, expiry, allowed decisions and execution remain upstream-owned.

The service reads `openclaw.approval.list` on connection and periodically to recover
missed events. A connection change invalidates all local review tokens. In-flight
reads cannot overwrite newer requested/resolved events or resurrect dismissed
approvals. Multiple proposals remain separate queue entries.

Before a decision, the service rereads the full pending proposal and compares its
id, operation hash, description, agent and timestamps with the displayed version.
It then calls `approval.resolve` with the exact id, `kind: "system-agent"`, and
either `allow-once` or `deny`. No decision is automatically retried after a lost
response. Expiry is enforced locally and by the Gateway; the UI never invents a
timeout decision on behalf of the user.

`approval.get` and resolve responses contain a durable presentation whose
description is sanitized and truncated to 512 characters by OpenClaw. Those
responses recover the outcome by immutable operation identity; they do not replace
the full proposal preflight. Comparing their abbreviated text with the full
request would incorrectly block long agent purposes.

The resolver's top-level `applied` means the approval decision was recorded. It
does **not** mean the requested change ran. Only an application result event with
`applicationStatus: "applied"` produces the completion state and refreshes the
Agent roster. Otherwise the UI reports approval, uncertainty or failure and refers
to the final chat result. A result event received before the RPC reply is retained.

Once a decision is confirmed, the modal closes and the next pending review can be
shown. An approved request remains tracked in the service until an execution
result arrives. Final outcomes are non-blocking notifications, deduplicated across
snapshots; settled entries are then dismissed. A lost decision response keeps the
status-recovery UI open. Closing a modal never implies that creation succeeded.

## Native input compatibility

In OpenClaw 2026.10.10, `create_agent` accepts both `purpose` and `role` when staging
a proposal, but workspace bootstrap rejects that combination after approval.
`openclaw-system-agent-input-compat.mjs` moves this specific native invariant to
the input boundary before proposal staging. The tool schema explains the mutually
exclusive options, and an invalid call returns an actionable `ToolInputError`.
The model must submit corrected input for a new approval; neither the operation
nor an existing approval is silently rewritten or replayed. A default local
workspace is valid for a custom purpose and does not require an explicit path.

Optional parameters also have an explicit nullable representation in the tool's
published schema. In the observed Copilot Responses run, the model filled every
field, repeatedly chose `coordinator` together with `purpose`, and hit the three
identical-tool-errors limit. An optional enum with only bundled roles did not
offer an explicit absent value. Merely returning “omit role” was insufficient.
The adapter permits null for every declared optional top-level parameter and
normalizes those nulls to omission before operation construction and hashing.
Required parameters, unknown fields, non-null values, role validation, and
approval checks retain their original semantics. A selected role is never
silently removed to make a conflicting request pass.

This input adapter is separate from the optional display adapter and is bound to
the release plus hashes of both the tool and workspace validator. It changes no
permissions or execution checks. Unrecognized releases keep native validation
and emit a compatibility warning. MicroClaw maintains these adapters against its
pinned runtime; upgrading that runtime requires reviewing their source contracts.

## Agent creation and command routing

OpenClaw creates a custom Agent without a per-agent `tools.exec` block. Its exec
resolver inherits each unset field from global `tools.exec`. The MXC route check
must validate that effective policy: requiring an explicit duplicate on every
Agent incorrectly treats a successful native creation as route drift and stops
the Gateway. The global route remains independently validated, and explicit
per-agent overrides must still match the app-owned node and command consent
policy. An exec `mode` preset cannot stand in for the required `ask: "always"`.
The check does not rewrite a new Agent or grant it additional permissions.

Both host mode and MXC mode attest Gateway snapshots through
`attestWindowsNodeGatewaySnapshot`, including the applied revision hash, and use
`validateWindowsNodeCommandPolicy` for the effective route. Host-mode connection
preparation no longer compares the entire config with a rewritten copy. Applying
the app-owned route removes the exec `mode` shorthand at the global and per-agent
levels before imposing explicit security/ask fields; unrelated exec settings
are preserved. The MXC-named exports remain compatibility aliases, not separate
validators.

A drift report is distinct from a locked-policy report. An active lease alongside
drift does not justify telling the user that the policy is already locked; the
drift blocker itself still triggers fail-closed handling.

## Managed restarts

Settings, tray, health recovery, authentication recovery, and internal restart
callers share `restartManagedGateway`. It acquires the existing lifecycle owner
before marking the restart in progress; concurrent restart requests join the
same operation, while conflicting lifecycle changes remain blocked. Host mode
waits for its app-owned node to connect. MXC mode uses the existing automatic
readiness transition, replacing the process at its locked-start step and then
renewing containment proofs, the activation lease, and ingress readiness. HTTP
readiness alone does not complete an MXC restart. Replacement failures remain
inside that transition's fail-closed handler. No sandbox setting is toggled to
restart the Gateway.

## Validation

Focused main-process tests cover malformed proposals, changed text/hash/deadline,
duplicate clicks, concurrent decisions, expiry, lost replies, stale lists,
disconnects and trusted-renderer IPC. Renderer tests cover text escaping,
snapshot/event races, local IPC failure, queuing behind command approvals,
cleanup and approval-versus-execution wording. WebSocket transport tests cover
late events from a retired socket during an immediate stop/start.

The opt-in `system-approvals/gateway.integration.test.ts` uses an isolated installed
Gateway with temporary state, a separate device identity and deterministic local
model responses. It verifies native event delivery, replay after reconnect,
explicit approval, application completion, and the resulting Agent config and
purpose file. It first submits conflicting purpose/role input and verifies that
no approval or workspace was created before correcting the request. It does not
use personal credentials or create a real user Agent.

The default fixture now exercises `openai-responses`, validates generated calls
against the actual transmitted schema, and fills unused fields with null. Set
`MICROCLAW_GATEWAY_E2E_API=openai-completions` for the older transport. These are
deterministic local model responses, not a claim about a real model's decisions.

Run with `MICROCLAW_OPENCLAW_TEST_PACKAGE_DIR` pointing at the installed OpenClaw
package and `MICROCLAW_GATEWAY_E2E_PARENT` at a task-owned build directory. Fixture
logs are retained there. Normal unit runs skip this external-runtime proof.
