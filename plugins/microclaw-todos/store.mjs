import fs from "node:fs";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";

const MAX_ITEMS = 500;
const MAX_BYTES = 4 * 1024 * 1024;
const DAY = 86_400_000;
const REMINDER_STATES = new Set(["pending", "sending", "sent", "unknown", "missed"]);
export class TodoError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
export function check(value, message, code = "INVALID_REQUEST") {
  if (!value) throw new TodoError(code, message);
}
export function agentId(value) {
  check(
    typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value),
    "Invalid agent identity.",
  );
  return value;
}
export function mainKey(id) {
  return `agent:${agentId(id)}:main`;
}
function text(value) {
  check(
    typeof value === "string" &&
      value.trim().length > 0 &&
      value.length <= 1000 &&
      !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value),
    "Todo text must contain 1–1000 characters.",
  );
  return value.trim();
}
function remindAt(value, now) {
  if (value === null || value === undefined) return null;
  check(
    typeof value === "string" && /T.*(?:Z|[+-]\d\d:\d\d)$/.test(value),
    "Reminder time must include a timezone offset.",
  );
  const time = Date.parse(value);
  check(
    Number.isFinite(time) && time > now && time <= now + 366 * DAY,
    "Choose a reminder within the next year.",
  );
  return new Date(time).toISOString();
}
export function validRoute(route, id) {
  if (!route || typeof route !== "object") return false;
  if (route.channel === "webchat") return route.to === mainKey(id) && !route.accountId;
  return (
    typeof route.channel === "string" &&
    /^[a-z][a-z0-9_-]{0,63}$/.test(route.channel) &&
    typeof route.to === "string" &&
    route.to.length > 0 &&
    route.to.length <= 256 &&
    typeof route.accountId === "string" &&
    route.accountId.length > 0 &&
    route.accountId.length <= 128 &&
    !/[\u0000-\u001f\u007f]/.test(route.to + route.accountId)
  );
}
function keys(params, allowed) {
  check(
    params &&
      typeof params === "object" &&
      !Array.isArray(params) &&
      Object.keys(params).every((k) => allowed.includes(k)),
    "Unexpected Todo arguments.",
  );
}
function regular(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  check(
    !stat ||
      (stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size <= MAX_BYTES),
    "Todo storage is not a regular bounded file.",
    "UNAVAILABLE",
  );
  return stat;
}

/** One service owns writes. All final authority checks and publication are synchronous. */
export class TodoStore {
  constructor(stateDir, now = Date.now) {
    this.now = now;
    this.directory = path.join(stateDir, "microclaw-todos");
    fs.mkdirSync(this.directory, { recursive: true });
    check(
      !fs.lstatSync(this.directory).isSymbolicLink(),
      "Todo storage must not be a link.",
      "UNAVAILABLE",
    );
    this.file = path.join(this.directory, "todos.json");
    this.lock = path.join(this.directory, "writer.lock");
    this.lockToken = randomUUID();
    if (regular(this.lock)) {
      const previous = JSON.parse(fs.readFileSync(this.lock, "utf8"));
      check(
        Number.isSafeInteger(previous.pid) && previous.pid > 0,
        "Invalid Todo writer lock.",
        "UNAVAILABLE",
      );
      let alive = true;
      try {
        process.kill(previous.pid, 0);
      } catch (error) {
        if (error.code === "ESRCH") alive = false;
      }
      check(!alive, "Todo storage already has an active writer.", "UNAVAILABLE");
      fs.unlinkSync(this.lock);
    }
    fs.writeFileSync(this.lock, JSON.stringify({ pid: process.pid, token: this.lockToken }), {
      flag: "wx",
      mode: 0o600,
    });
    try {
      this.data = regular(this.file)
        ? JSON.parse(fs.readFileSync(this.file, "utf8"))
        : { version: 1, items: [], receipts: [], nextDeliveryAt: 0 };
      this.validate();
      // A process died after claiming delivery. Never blindly replay a possibly sent message.
      if (this.data.items.some((item) => item.reminder?.status === "sending")) {
        for (const item of this.data.items)
          if (item.reminder?.status === "sending") item.reminder.status = "unknown";
        this.commit(this.data, () => {});
      }
    } catch (error) {
      this.close();
      throw error;
    }
  }
  validate() {
    const d = this.data;
    check(
      d?.version === 1 &&
        Array.isArray(d.items) &&
        d.items.length <= 5000 &&
        Array.isArray(d.receipts) &&
        d.receipts.length <= 2000 &&
        Number.isFinite(d.nextDeliveryAt),
      "Invalid Todo storage.",
      "UNAVAILABLE",
    );
    const ids = new Set();
    for (const item of d.items) {
      agentId(item.agentId);
      text(item.text);
      check(
        typeof item.id === "string" &&
          /^[a-f0-9-]{36}$/.test(item.id) &&
          !ids.has(item.id) &&
          typeof item.done === "boolean" &&
          Number.isSafeInteger(item.revision) &&
          item.revision > 0 &&
          Number.isFinite(Date.parse(item.createdAt)) &&
          Number.isFinite(Date.parse(item.updatedAt)),
        "Invalid Todo record.",
        "UNAVAILABLE",
      );
      ids.add(item.id);
      if (item.reminder)
        check(
          typeof item.reminder.id === "string" &&
            Number.isFinite(Date.parse(item.reminder.at)) &&
            REMINDER_STATES.has(item.reminder.status) &&
            validRoute(item.reminder.route, item.agentId),
          "Invalid Todo reminder.",
          "UNAVAILABLE",
        );
    }
    for (const receipt of d.receipts)
      check(
        typeof receipt.key === "string" &&
          typeof receipt.fingerprint === "string" &&
          Number.isFinite(receipt.at) &&
          receipt.result,
        "Invalid Todo receipt.",
        "UNAVAILABLE",
      );
  }
  commit(next, guard) {
    check(!this.closed, "Todo service has stopped.", "UNAVAILABLE");
    guard();
    regular(this.file);
    const json = JSON.stringify(next);
    check(Buffer.byteLength(json) <= MAX_BYTES, "Todo storage is full.", "UNAVAILABLE");
    const temporary = path.join(this.directory, `${randomUUID()}.tmp`);
    try {
      const fd = fs.openSync(temporary, "wx", 0o600);
      try {
        fs.writeFileSync(fd, json);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      guard();
      regular(this.file);
      fs.renameSync(temporary, this.file);
      this.data = next;
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
  }
  list(id, guard = () => {}) {
    agentId(id);
    guard();
    check(!this.closed, "Todo service has stopped.", "UNAVAILABLE");
    return {
      items: structuredClone(this.data.items.filter((item) => item.agentId === id)),
      now: new Date(this.now()).toISOString(),
    };
  }
  mutate(id, action, params, requestId, route, guard = () => {}) {
    agentId(id);
    guard();
    check(
      typeof requestId === "string" && requestId.length > 0 && requestId.length <= 256,
      "A stable request ID is required.",
    );
    const allowed =
      action === "add"
        ? ["text", "remindAt"]
        : action === "update"
          ? ["id", "revision", "text", "done", "remindAt"]
          : ["id", "revision"];
    check(["add", "update", "delete"].includes(action), "Unsupported Todo action.");
    keys(params, allowed);
    const receiptKey = createHash("sha256").update(`${id}:${requestId}`).digest("hex");
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([action, params]))
      .digest("hex");
    const receipt = this.data.receipts.find((r) => r.key === receiptKey);
    if (receipt) {
      check(
        receipt.fingerprint === fingerprint,
        "Request ID was reused with different arguments.",
        "CONFLICT",
      );
      return structuredClone(receipt.result);
    }
    const next = structuredClone(this.data);
    const now = this.now();
    const timestamp = new Date(now).toISOString();
    let item;
    if (action === "add") {
      check(
        next.items.filter((i) => i.agentId === id).length < MAX_ITEMS && next.items.length < 5000,
        "Complete or remove older todos before adding more.",
      );
      item = {
        id: randomUUID(),
        agentId: id,
        text: text(params.text),
        done: false,
        revision: 1,
        createdAt: timestamp,
        updatedAt: timestamp,
        reminder: null,
      };
      next.items.push(item);
    } else {
      item = next.items.find((i) => i.id === params.id && i.agentId === id);
      check(item, "Todo not found in this agent's list.", "NOT_FOUND");
      check(
        params.revision === item.revision,
        "Todo changed. List todos again before editing.",
        "CONFLICT",
      );
      if (action === "delete") next.items = next.items.filter((i) => i !== item);
      else {
        check(
          ["text", "done", "remindAt"].some((k) => Object.hasOwn(params, k)),
          "No Todo change supplied.",
        );
        if (Object.hasOwn(params, "text")) item.text = text(params.text);
        if (Object.hasOwn(params, "done")) {
          check(typeof params.done === "boolean", "done must be boolean.");
          item.done = params.done;
        }
        item.revision++;
        item.updatedAt = timestamp;
        if (item.done) item.reminder = null;
      }
    }
    if (action !== "delete" && Object.hasOwn(params, "remindAt")) {
      const at = remindAt(params.remindAt, now);
      check(!at || !item.done, "Completed todos cannot have reminders.");
      check(
        !at || validRoute(route, id),
        "No verified personal reminder destination is available.",
      );
      item.reminder = at
        ? { id: randomUUID(), at, status: "pending", route: structuredClone(route) }
        : null;
    }
    const result = action === "delete" ? { deleted: item.id } : { item: structuredClone(item) };
    next.receipts = next.receipts.filter((r) => now - r.at < 7 * DAY).slice(-1999);
    next.receipts.push({ key: receiptKey, fingerprint, at: now, result });
    this.commit(next, guard);
    return result;
  }
  /** Claim one bounded batch; persist before calling any external transport. */
  claimDue(allowedAgent, guard = () => {}) {
    const now = this.now();
    if (now < this.data.nextDeliveryAt && this.data.nextDeliveryAt - now <= 30_000) return null;
    const next = structuredClone(this.data);
    let changed = false;
    for (const item of next.items) {
      const r = item.reminder;
      if (
        r?.status === "pending" &&
        Date.parse(r.at) <= now &&
        (item.done || now - Date.parse(r.at) > DAY || !allowedAgent(item.agentId))
      ) {
        r.status = "missed";
        changed = true;
      }
    }
    const due = next.items.filter(
      (i) => !i.done && i.reminder?.status === "pending" && Date.parse(i.reminder.at) <= now,
    );
    const first = due[0];
    if (!first) {
      if (changed) this.commit(next, guard);
      return null;
    }
    const route = first.reminder.route;
    const items = due
      .filter(
        (i) =>
          i.agentId === first.agentId && JSON.stringify(i.reminder.route) === JSON.stringify(route),
      )
      .slice(0, 20);
    for (const i of items) i.reminder.status = "sending";
    next.nextDeliveryAt = now + 30_000;
    this.commit(next, guard);
    return { agentId: first.agentId, route, items: structuredClone(items) };
  }
  currentBatch(batch, allowedAgent, guard = () => {}) {
    guard();
    if (!allowedAgent(batch.agentId)) return [];
    // Reminder identity fences cancellation/rescheduling independently of text edits.
    // Take the latest text at prepare time; later edits cannot rearm an in-flight send.
    return structuredClone(
      batch.items.flatMap((old) => {
        const item = this.data.items.find(
          (i) =>
            i.id === old.id &&
            !i.done &&
            i.reminder?.id === old.reminder.id &&
            i.reminder.status === "sending",
        );
        return item ? [item] : [];
      }),
    );
  }
  /** Return an unprepared claim to the queue, fencing any stale batch acknowledgment. */
  release(batch, guard = () => {}) {
    const next = structuredClone(this.data);
    for (const old of batch.items) {
      const item = next.items.find(
        (i) =>
          i.id === old.id && i.reminder?.id === old.reminder.id && i.reminder.status === "sending",
      );
      if (item) {
        item.reminder.id = randomUUID();
        item.reminder.status = "pending";
      }
    }
    this.commit(next, guard);
  }
  settle(batch, status, guard = () => {}) {
    check(["sent", "unknown", "missed"].includes(status), "Invalid delivery status.");
    const next = structuredClone(this.data);
    for (const old of batch.items) {
      const item = next.items.find(
        (i) =>
          i.id === old.id && i.reminder?.id === old.reminder.id && i.reminder.status === "sending",
      );
      if (item) item.reminder.status = status;
    }
    this.commit(next, guard);
  }
  close() {
    this.closed = true;
    if (
      regular(this.lock) &&
      JSON.parse(fs.readFileSync(this.lock, "utf8")).token === this.lockToken
    )
      fs.unlinkSync(this.lock);
  }
}
