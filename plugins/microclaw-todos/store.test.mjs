import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TodoStore, mainKey } from "./store.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "microclaw-todos-test-"));
  let now = Date.parse("2026-11-30T00:00:00Z");
  let store = new TodoStore(root, () => now);
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const route = { channel: "webchat", to: mainKey("main") };
  return {
    root,
    route,
    get store() {
      return store;
    },
    advance(ms) {
      now += ms;
    },
    restart() {
      store.close();
      store = new TodoStore(root, () => now);
    },
    add(params, id = "main", key = crypto.randomUUID()) {
      return store.mutate(id, "add", params, key, { channel: "webchat", to: mainKey(id) }).item;
    },
  };
}
test("todos persist across service restarts and stay isolated by stable agent identity", (t) => {
  const f = fixture(t);
  const item = f.add({ text: "报销" });
  f.add({ text: "周报" }, "office-artisan");
  f.restart();
  assert.equal(f.store.list("main").items[0].id, item.id);
  assert.equal(f.store.list("office-artisan").items.length, 1);
  assert.throws(
    () =>
      f.store.mutate(
        "office-artisan",
        "update",
        { id: item.id, revision: 1, done: true },
        "other",
        null,
      ),
    /not found/,
  );
});
test("identical retries create once, distinct requests can have the same title, and conflicting replay fails", (t) => {
  const f = fixture(t);
  const item = f.add({ text: "Same" }, "main", "retry");
  assert.equal(f.add({ text: "Same" }, "main", "retry").id, item.id);
  assert.notEqual(f.add({ text: "Same" }).id, item.id);
  assert.throws(() => f.add({ text: "Different" }, "main", "retry"), /reused/);
});
test("stale conversation updates cannot overwrite a newer completion", (t) => {
  const f = fixture(t);
  const item = f.add({ text: "Report", remindAt: "2026-11-30T09:00:00+08:00" });
  f.store.mutate("main", "update", { id: item.id, revision: 1, done: true }, "done", null);
  assert.throws(
    () =>
      f.store.mutate("main", "update", { id: item.id, revision: 1, text: "Old edit" }, "old", null),
    /changed/,
  );
  assert.equal(f.store.list("main").items[0].reminder, null);
});
test("final authority revocation leaves both memory and disk unchanged", (t) => {
  const f = fixture(t);
  let calls = 0;
  assert.throws(
    () =>
      f.store.mutate("main", "add", { text: "Unauthorized" }, "revoked", null, () => {
        if (++calls === 3) throw new Error("revoked");
      }),
    /revoked/,
  );
  assert.deepEqual(f.store.list("main").items, []);
  f.restart();
  assert.deepEqual(f.store.list("main").items, []);
});
test("recording a todo does not schedule it and timezones are required for reminders", (t) => {
  const f = fixture(t);
  f.add({ text: "Just record" });
  assert.equal(
    f.store.claimDue(() => true),
    null,
  );
  for (const remindAt of ["2026-11-30T12:00:00", "2026-11-29T12:00:00Z", "not-a-date"])
    assert.throws(() => f.add({ text: "Invalid", remindAt }));
  assert.throws(
    () =>
      f.store.mutate(
        "main",
        "add",
        { text: "Missing route", remindAt: "2026-12-01T00:00:00Z" },
        "bad-route",
        null,
      ),
    /destination/,
  );
});
test("completion and rescheduling invalidate a claimed reminder before dispatch", (t) => {
  const f = fixture(t);
  const item = f.add({ text: "Reminder", remindAt: "2026-11-30T00:00:01Z" });
  f.advance(1000);
  const batch = f.store.claimDue(() => true);
  assert.equal(batch.items.length, 1);
  f.store.mutate(
    "main",
    "update",
    { id: item.id, revision: 1, remindAt: "2026-12-01T00:00:00Z" },
    "reschedule",
    f.route,
  );
  assert.deepEqual(
    f.store.currentBatch(batch, () => true),
    [],
  );
  f.store.settle(batch, "sent");
  assert.equal(f.store.list("main").items[0].reminder.status, "pending");
});
test("uncertain delivery survives restart without blind replay", (t) => {
  const f = fixture(t);
  f.add({ text: "Possibly sent", remindAt: "2026-11-30T00:00:01Z" });
  f.advance(1000);
  assert.ok(f.store.claimDue(() => true));
  f.restart();
  f.advance(60_000);
  assert.equal(f.store.list("main").items[0].reminder.status, "unknown");
  assert.equal(
    f.store.claimDue(() => true),
    null,
  );
});

test("text edits keep the same phone reminder before preparation and after sending starts", (t) => {
  const f = fixture(t);
  const route = { channel: "openclaw-weixin", accountId: "phone", to: "owner" };
  const item = f.store.mutate(
    "main",
    "add",
    {
      text: "Original title",
      remindAt: "2026-11-30T00:00:01Z",
    },
    "create",
    route,
  ).item;
  f.advance(1000);
  const batch = f.store.claimDue(() => true);
  const edit = (revision, text) =>
    f.store.mutate(
      "main",
      "update",
      {
        id: item.id,
        revision,
        text,
      },
      text,
      null,
    ).item;
  const before = edit(item.revision, "Updated before prepare");
  const prepared = f.store.currentBatch(batch, () => true);
  assert.equal(prepared[0].text, "Updated before prepare");
  assert.deepEqual(before.reminder, { ...item.reminder, status: "sending" });
  const after = edit(before.revision, "Updated after prepare");
  assert.equal(prepared[0].text, "Updated before prepare");
  assert.deepEqual(after.reminder, before.reminder);
  f.store.settle(batch, "sent");
  f.restart();
  assert.deepEqual(f.store.list("main").items[0].reminder, { ...item.reminder, status: "sent" });
  assert.equal(f.store.list("main").items[0].text, "Updated after prepare");
  f.advance(60_000);
  assert.equal(
    f.store.claimDue(() => true),
    null,
  );
});

test("releasing an unprepared claim preserves current reminders and fences old acknowledgments", (t) => {
  const f = fixture(t);
  const params = { remindAt: "2026-11-30T00:00:01Z" };
  const retained = f.add({ text: "Retain", ...params });
  const rescheduled = f.add({ text: "Reschedule", ...params });
  const completed = f.add({ text: "Complete", ...params });
  const cancelled = f.add({ text: "Cancel", ...params });
  f.advance(1000);
  const batch = f.store.claimDue(() => true);
  f.store.mutate(
    "main",
    "update",
    { id: rescheduled.id, revision: 1, remindAt: "2026-12-01T00:00:00Z" },
    "reschedule",
    f.route,
  );
  f.store.mutate("main", "update", { id: completed.id, revision: 1, done: true }, "complete", null);
  f.store.mutate(
    "main",
    "update",
    { id: cancelled.id, revision: 1, remindAt: null },
    "cancel",
    null,
  );
  assert.deepEqual(
    f.store.currentBatch(batch, () => true).map((item) => item.id),
    [retained.id],
  );
  f.store.release(batch);
  const items = f.store.list("main").items;
  assert.deepEqual(items[0].reminder, { ...retained.reminder, id: items[0].reminder.id });
  assert.notEqual(items[0].reminder.id, retained.reminder.id);
  assert.equal(items[1].reminder.at, "2026-12-01T00:00:00.000Z");
  assert.equal(items[1].reminder.status, "pending");
  assert.equal(items[2].reminder, null);
  assert.equal(items[3].reminder, null);
  f.advance(60_000);
  const retry = f.store.claimDue(() => true);
  f.store.settle(batch, "sent");
  assert.equal(f.store.list("main").items[0].reminder.status, "sending");
  f.store.settle(retry, "sent");
  assert.equal(f.store.list("main").items[0].reminder.status, "sent");
});
test("sleep catch-up is bounded, coalesces batches, and expired reminders do not flood", (t) => {
  const f = fixture(t);
  f.add({ text: "Old", remindAt: "2026-11-30T00:00:01Z" });
  f.advance(86_401_001);
  assert.equal(
    f.store.claimDue(() => true),
    null,
  );
  assert.equal(f.store.list("main").items[0].reminder.status, "missed");
  f.add({ text: "One", remindAt: "2026-12-01T00:00:10Z" });
  f.add({ text: "Two", remindAt: "2026-12-01T00:00:10Z" });
  f.advance(10_000);
  assert.equal(f.store.claimDue(() => true).items.length, 2);
  assert.equal(
    f.store.claimDue(() => true),
    null,
  );
});
test("removed agents cannot send pending reminders, and reopening does not reschedule", (t) => {
  const f = fixture(t);
  const item = f.add({ text: "Task", remindAt: "2026-11-30T00:00:01Z" });
  f.advance(1000);
  assert.equal(
    f.store.claimDue(() => false),
    null,
  );
  const completed = f.store.mutate(
    "main",
    "update",
    { id: item.id, revision: 1, done: true },
    "complete",
    null,
  ).item;
  const reopened = f.store.mutate(
    "main",
    "update",
    { id: item.id, revision: completed.revision, done: false },
    "reopen",
    null,
  ).item;
  assert.equal(reopened.reminder, null);
});
test("a second writer cannot open the same storage, and corrupt storage is not erased", (t) => {
  const f = fixture(t);
  assert.throws(() => new TodoStore(f.root), /active writer/);
  f.store.close();
  fs.writeFileSync(path.join(f.root, "microclaw-todos", "todos.json"), "bad-json");
  assert.throws(() => new TodoStore(f.root));
  assert.equal(
    fs.readFileSync(path.join(f.root, "microclaw-todos", "todos.json"), "utf8"),
    "bad-json",
  );
});
