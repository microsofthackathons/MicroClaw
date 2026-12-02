# MicroClaw Todos

Personal, persistent todos for each configured Agent. The desktop's **Goals / 目标** entry follows the selected Agent. Chat tools and the list operate on the same Gateway-owned store.

The page uses a centered Tracking list and category-based creation entry points. Selecting a category opens a short introduction; “Let's do it” opens a separate chat with a localized draft to refine the goal before adding it. Categories guide the creation prompt without adding a new storage taxonomy. Click an item to edit it; the page menu contains direct goal entry, completed items and refresh. Direct entry and editing use a small form, with reminder time shown only when requested.

Users can ask an Agent to remember an item, list its todos, complete an item, or set a one-time reminder. Internal execution plans do not belong in this list. A todo without an explicit reminder remains a list item; it does not start repeated check-ins.

## Tools

- `todo_list`: returns this Agent's items and current revisions.
- `todo_add`: accepts `text` and optional `remindAt`.
- `todo_update`: requires the returned `id` and `revision`; edits text, marks done/reopens, or changes/cancels `remindAt`.
- `todo_delete`: requires `id` and `revision`; deletes the item and cancels its reminder.

Reminder timestamps must include an explicit timezone offset and be within the next year. `remindAt: null` removes a reminder. Completing an item removes its reminder; reopening does not rearm it. Changing text alone preserves the existing reminder and destination. List again on a revision conflict; do not guess which item “done” refers to when multiple items match.

Reminder identity is separate from the todo's text revision. Preparation reads the current text for each still-valid reminder; edits after preparation preserve the in-flight delivery and do not schedule a second notification. Pausing reminders before preparation releases the claim back to pending and invalidates its old acknowledgment. Already-prepared deliveries retain their sent/unknown outcome, so pausing cannot replay a possibly delivered message.

The Agent is taken from native invocation context, never from model arguments. Owner-private audience checks protect the list; native local owner tool invocations also use the host-authenticated owner bit. Group, subagent, unknown-owner and cross-Agent calls are rejected. Desktop RPCs require a current authenticated administrator connection and are not exposed through the model tools.

## Reminders

Reminders use fixed text, with no model call. Each notification is attributed to `agent:<id>:main`. A reminder set in desktop chat or the Todo page goes to that main conversation. A reminder set in an authorized personal messaging turn captures that turn's channel, account and recipient. Destinations do not follow the last active chat. Editing a reminder's time on the desktop explicitly moves that reminder to the main conversation; the editor states this before saving.

This MVP binds one destination **per reminder**, rather than adding an Agent-wide notification-settings UI. It does not broadcast an item to multiple channels. Phone delivery still depends on the connected channel and its native account policy; setting a desktop reminder does not implicitly subscribe a phone.

The native plugin owns durable state and the notification queue. Because `chat.inject` is an administrator API, the plugin does not request elevated privileges. The desktop's existing authenticated Gateway connection polls for due work every 15 seconds, prepares a claim, sends through native `chat.inject` or `send`, and acknowledges it. Claims are connection-bound and single-use. The native service scheduler retires abandoned claims; restarts turn in-progress sends into unknown delivery rather than replaying them.

Notifications for the same Agent and destination coalesce into batches of at most 20 items. All Agents share a 30-second delivery interval. Items more than 24 hours late are marked missed. Global `cron.enabled: false` or `OPENCLAW_SKIP_CRON=1` prevents dispatch. Explicit app exit stops the Gateway and dispatcher. There is no cloud scheduler or machine wake-up service.

## Storage and lifecycle

`<OpenClaw state>/microclaw-todos/todos.json` contains the versioned store. It is separate from transcripts, so conversation resets do not remove todos. Writes are serialized in one service and published atomically, with final invocation-authority checks, revision conflicts and bounded idempotency receipts. A writer lock prevents competing services. Corrupt storage is rejected rather than reset. Treat this directory as private application state, not an Agent-editable Markdown file.

The packaged runtime contains only `package.json`, `openclaw.plugin.json`, `index.mjs` and `store.mjs`. Desktop startup verifies the OpenClaw 2026.11.13 pin, publishes a content-addressed copy, and checks every file before reuse. Explicit plugin disables, deny entries and finite tool allowlists remain authoritative.

## Verification

Run `npm run test:todos` from the repository root, and the tests under `desktop/src/todos` and `desktop/renderer/src/views/TodosView.test.ts`.

The opt-in native contract test uses `MICROCLAW_OPENCLAW_TEST_PACKAGE_DIR` with the exact installed OpenClaw package directory:

```powershell
$env:MICROCLAW_OPENCLAW_TEST_PACKAGE_DIR = 'C:\path\to\openclaw'
cd desktop
npx vitest run src/todos/gateway.integration.test.ts
```

It starts an isolated Gateway with synthetic credentials and a local endpoint that rejects inference. It verifies native Todo tools, RPC isolation, revision conflicts, and actual text injection into main-session history with zero inference requests. Unit tests cover phone-route capture and native send parameters; browser checks use synthetic data. These checks do not certify real WeChat delivery, which requires a configured test account and a real service check.
