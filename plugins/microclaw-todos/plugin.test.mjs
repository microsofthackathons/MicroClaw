import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import plugin, { toolGuard, sourceRoute, operatorGuard } from "./index.mjs";

const config = { agents: { entries: { main: {}, specialist: {} } } };
const owner = {
  agentId: "main",
  sessionKey: "agent:main:private-thread",
  sessionId: "session-one",
  memoryAudience: { kind: "owner-private", agentId: "main" },
  assertInvocationCurrent() {},
  messageChannel: "webchat",
};
test("private-owner tools reject groups, subagents, cross-agent audiences and missing authority", () => {
  assert.equal(toolGuard(owner, config), "main");
  assert.equal(
    toolGuard({ ...owner, memoryAudience: undefined, senderIsOwner: true }, config),
    "main",
  );
  assert.throws(() => toolGuard({ ...owner, memoryAudience: undefined }, config));
  assert.throws(() =>
    toolGuard(
      {
        ...owner,
        memoryAudience: undefined,
        senderIsOwner: true,
        messageChannel: "openclaw-weixin",
      },
      config,
    ),
  );
  for (const patch of [
    { assertInvocationCurrent: null },
    { memoryAudience: { kind: "conversation" } },
    { senderIsOwner: false },
    { agentId: "specialist" },
    { sessionKey: "agent:main:subagent:child" },
    { sessionKey: "agent:main:telegram:group:group-1" },
  ])
    assert.throws(() => toolGuard({ ...owner, ...patch }, config));
  assert.throws(() => toolGuard(owner, config, { aborted: true }));
});
test("desktop goes to the agent's main session; phone captures the verified source, never a model target", () => {
  assert.deepEqual(sourceRoute(owner, "main"), { channel: "webchat", to: "agent:main:main" });
  assert.throws(() => sourceRoute({ ...owner, messageChannel: "openclaw-weixin" }, "main"));
  assert.deepEqual(
    sourceRoute(
      {
        ...owner,
        messageChannel: "openclaw-weixin",
        requesterSenderId: "owner",
        deliveryContext: { channel: "openclaw-weixin", accountId: "account", to: "owner" },
      },
      "main",
    ),
    { channel: "openclaw-weixin", accountId: "account", to: "owner" },
  );
});
test("RPC authority cannot be forged by a tool runtime or stale operator", () => {
  const options = {
    client: {
      connect: { role: "operator", scopes: ["operator.admin"] },
      internal: { authenticatedOperator: true },
    },
    hasCurrentClientAuthority: () => true,
  };
  operatorGuard(options);
  assert.throws(() => operatorGuard({ ...options, hasCurrentClientAuthority: () => false }));
  assert.throws(() =>
    operatorGuard({
      ...options,
      client: {
        ...options.client,
        internal: { authenticatedOperator: true, agentRuntimeIdentity: {} },
      },
    }),
  );
});
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "microclaw-todo-plugin-test-"));
  let now = Date.parse("2026-11-30T00:00:00Z");
  let service;
  let tick;
  const tools = {};
  const methods = {};
  const calls = [];
  const cfg = structuredClone(config);
  const api = {
    runtime: {
      version: "2026.11.13",
      config: { current: () => cfg },
      gateway: {
        request: async (...args) => {
          calls.push(args);
        },
      },
    },
    registerTool: (factory, options) => {
      tools[options.name] = factory;
    },
    registerGatewayMethod(name, handler) {
      methods[name] = handler;
    },
    registerService: (s) => {
      service = s;
    },
  };
  plugin.register(api);
  service.start({
    stateDir: root,
    logger: { warn() {} },
    scheduler: {
      now: () => now,
      signal: new AbortController().signal,
      schedule: (p) => {
        tick = p.run;
        return { stop: async () => {} };
      },
    },
  });
  t.after(async () => {
    await service.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const client = {
    connId: "desktop",
    connect: { role: "operator", scopes: ["operator.admin"] },
    internal: { authenticatedOperator: true },
  };
  function request(method, params = {}, source = client) {
    let value;
    let failure;
    methods[`microclaw.todos.${method}`]({
      params,
      client: source,
      hasCurrentClientAuthority: () => true,
      respond(ok, payload, error) {
        if (ok) value = payload;
        else failure = error;
      },
    });
    if (failure) throw new Error(failure.message);
    return value;
  }
  return {
    tools,
    request,
    calls,
    client,
    config: cfg,
    tick: () => tick(),
    advance: (ms) => {
      now += ms;
    },
  };
}

test("operator claims are single-use, main-session bound, and unknown sends are not retried", async (t) => {
  const f = fixture(t);
  const { tools, request, calls, client } = f;
  const add = tools.todo_add.create(owner);
  const created = await add.execute("call-1", { text: "报销", remindAt: "2026-11-30T00:00:01Z" });
  assert.equal(created.isError, undefined);
  f.advance(1000);
  await f.tick();
  assert.equal(calls.length, 0);
  const claim = request("claim").delivery;
  assert.equal(claim.sessionKey, "agent:main:main");
  assert.throws(
    () => request("prepare", { id: claim.id }, { ...client, connId: "other" }),
    /another connection/,
  );
  const delivery = request("prepare", { id: claim.id }).delivery;
  assert.ok(delivery.message.includes("报销"));
  assert.equal(delivery.route.channel, "webchat");
  assert.throws(() => request("prepare", { id: claim.id }), /already/);
  request("settle", { id: claim.id, status: "unknown" });
  f.advance(60_000);
  await f.tick();
  assert.equal(request("claim").delivery, null);
  assert.equal(calls.length, 0);
  const list = JSON.parse(
    (await tools.todo_list.create(owner).execute("list-1", {})).content[0].text,
  );
  assert.equal(list.items[0].reminder.status, "unknown");
  const denied = await add.execute("call-2", { text: "Injected target", agentId: "specialist" });
  assert.equal(denied.isError, true);
});

for (const pauseSource of ["config", "environment"]) {
  test(`pausing via ${pauseSource} releases an unprepared claim for later delivery`, async (t) => {
    const f = fixture(t);
    const previousSkipCron = process.env.OPENCLAW_SKIP_CRON;
    if (pauseSource === "environment") {
      delete process.env.OPENCLAW_SKIP_CRON;
      t.after(() => {
        if (previousSkipCron === undefined) delete process.env.OPENCLAW_SKIP_CRON;
        else process.env.OPENCLAW_SKIP_CRON = previousSkipCron;
      });
    }
    const pause = (paused) => {
      if (pauseSource === "config") f.config.cron = { enabled: !paused };
      else if (paused) process.env.OPENCLAW_SKIP_CRON = "1";
      else delete process.env.OPENCLAW_SKIP_CRON;
    };
    const created = f.request("add", {
      agentId: "main",
      requestId: "create",
      text: "Remember",
      remindAt: "2026-11-30T00:00:01Z",
    }).item;
    f.advance(1000);
    const claim = f.request("claim").delivery;
    pause(true);
    assert.equal(f.request("prepare", { id: claim.id }).delivery, null);
    const paused = f.request("list", { agentId: "main" });
    assert.equal(paused.remindersEnabled, false);
    assert.deepEqual(paused.items[0].reminder, {
      ...created.reminder,
      id: paused.items[0].reminder.id,
    });
    assert.throws(() => f.request("prepare", { id: claim.id }), /expired/);
    assert.throws(() => f.request("settle", { id: claim.id, status: "sent" }), /expired/);
    f.advance(180_000);
    await f.tick();
    assert.equal(f.request("claim").delivery, null);
    assert.equal(f.request("list", { agentId: "main" }).items[0].reminder.status, "pending");

    pause(false);
    const retry = f.request("claim").delivery;
    assert.notEqual(retry.id, claim.id);
    assert.match(f.request("prepare", { id: retry.id }).delivery.message, /Remember/);
    f.request("settle", { id: retry.id, status: "sent" });
    assert.equal(f.request("list", { agentId: "main" }).items[0].reminder.status, "sent");
    f.advance(60_000);
    assert.equal(f.request("claim").delivery, null);
  });
}

test("pausing after preparation cannot requeue a possibly delivered message", (t) => {
  const f = fixture(t);
  const item = f.request("add", {
    agentId: "main",
    requestId: "create",
    text: "Before editing",
    remindAt: "2026-11-30T00:00:01Z",
  }).item;
  f.advance(1000);
  const claim = f.request("claim").delivery;
  f.request("update", {
    agentId: "main",
    requestId: "edit",
    id: item.id,
    revision: item.revision,
    text: "After editing",
  });
  const message = f.request("prepare", { id: claim.id }).delivery.message;
  assert.match(message, /After editing/);
  assert.doesNotMatch(message, /Before editing/);
  f.config.cron = { enabled: false };
  assert.throws(() => f.request("prepare", { id: claim.id }), /already/);
  f.request("settle", { id: claim.id, status: "unknown" });
  f.config.cron.enabled = true;
  f.advance(60_000);
  assert.equal(f.request("claim").delivery, null);
  assert.equal(f.request("list", { agentId: "main" }).items[0].reminder.status, "unknown");
});
