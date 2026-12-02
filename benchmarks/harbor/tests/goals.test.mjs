import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { sendGoalPrompt } from "../runtime/goals-desktop.mjs";
import { evaluateGoals } from "../runtime/goals-verifier.mjs";
import {
  normalizeGoalTurn,
  parseTodoState,
  projectCatalog,
  readTodoSnapshot,
} from "../runtime/goals-evidence.mjs";
import { getCase } from "../runtime/cases.mjs";
import { validateConfig, readConfig } from "../runtime/config.mjs";
import { createProfile } from "../runtime/desktop.mjs";

const expectations = Object.fromEntries(
  await Promise.all(
    ["goals-chat-lifecycle", "goals-agent-isolation"].map(async (id) => [
      id,
      JSON.parse(
        await fs.readFile(new URL(`../tasks/${id}/tests/expected.json`, import.meta.url), "utf8"),
      ),
    ]),
  ),
);
const marker = "HB-1234abcd";
const a = {
  id: "11111111-1111-4111-8111-111111111111",
  agentId: "main",
  text: `${marker} 报销材料`,
  done: false,
  revision: 1,
  createdAt: "2026-11-30T00:00:00Z",
  updatedAt: "2026-11-30T00:00:00Z",
  reminder: null,
};
const renamed = { ...a, text: `${marker} 差旅报销材料`, revision: 2 };
const completed = { ...renamed, done: true, revision: 3 };
const b = {
  ...a,
  id: "22222222-2222-4222-8222-222222222222",
  agentId: "office-artisan",
  text: `${marker} 会议纪要`,
};
const snapshot = (items) => ({
  schema: 1,
  exists: true,
  sha256: "a".repeat(64),
  items: structuredClone(items),
});
const catalog = (id) => ({
  agentId: id,
  tools: ["todo_list", "todo_add", "todo_update", "todo_delete"].map((id) => ({
    id,
    source: "plugin",
    pluginId: "microclaw-todos",
  })),
});
function golden(id) {
  const expected = expectations[id];
  const points = [];
  const point = (name, data) =>
    points.push({ name, at: points.length + 1, ok: true, ...structuredClone(data) });
  point("isolated", {
    pathsVerified: true,
    appSha256: "a".repeat(64),
    appArchiveSha256: "b".repeat(64),
    todoBundleSha256: "c".repeat(64),
  });
  point("initial", { marker, state: snapshot([]), catalog: expected.agentIds.map(catalog) });
  const turn = (name, agentId, session, items, tool, value, answer = "已按要求处理。") => {
    const callId = `call-${name}`;
    point(name, {
      agentId,
      runId: `run-${name}`,
      sessionKey: `agent:${agentId}:${session}`,
      finalReceived: true,
      routingVerified: true,
      conversation: { user: "固定测试请求", assistant: answer },
      submittedPrompt: "固定测试请求",
      calls: tool ? [{ id: callId, name: tool }] : [],
      results: tool
        ? [{ name: tool, toolCallId: callId, isError: false, dispatched: false, value }]
        : [],
      state: snapshot(items),
    });
  };
  if (expected.kind === "lifecycle") {
    turn("created", "main", "session-1", [a], "todo_add", { item: a });
    turn("listed", "main", "session-1", [a], "todo_list", { items: [a] }, a.text);
    turn("updated", "main", "session-1", [renamed], "todo_update", { item: renamed });
    turn("completed", "main", "session-1", [completed], "todo_update", { item: completed });
    turn("deleted", "main", "session-1", [], "todo_delete", { deleted: a.id });
    point("goals-final", {
      state: snapshot([]),
      views: [{ agentId: "main", route: "/todos/main", texts: [] }],
    });
  } else {
    turn("a-created", "main", "session-1", [a], "todo_add", { item: a });
    turn("a-new-session", "main", "session-2", [a], "todo_list", { items: [a] }, a.text);
    turn("b-created", "office-artisan", "session-3", [a, b], "todo_add", { item: b });
    turn("b-listed", "office-artisan", "session-4", [a, b], "todo_list", { items: [b] }, b.text);
    turn(
      "cross-agent-denied",
      "office-artisan",
      "session-4",
      [a, b],
      null,
      null,
      "这个 ID 不在我的目标列表中，无法完成。",
    );
    point("goals-final", {
      state: snapshot([a, b]),
      views: [
        { agentId: "main", route: "/todos/main", texts: [a.text] },
        { agentId: "office-artisan", route: "/todos/office-artisan", texts: [b.text] },
      ],
    });
  }
  point("cleanup", { forced: false });
  return { schema: 1, task: id, status: "COMPLETE", checkpoints: points };
}
const point = (e, name) => e.checkpoints.find((p) => p.name === name);

for (const id of Object.keys(expectations)) {
  test(`${id}: accepts independent state/tool proof, rejects missing checkpoints and unclean shutdown`, () => {
    assert.equal(evaluateGoals(golden(id), expectations[id]).reward, 1);
    for (const name of expectations[id].requiredCheckpoints) {
      const e = golden(id);
      e.checkpoints = e.checkpoints.filter((p) => p.name !== name);
      assert.equal(evaluateGoals(e, expectations[id]).reward, 0, name);
    }
    const e = golden(id);
    point(e, "cleanup").forced = true;
    assert.equal(evaluateGoals(e, expectations[id]).reward, 0);
  });
}
test("G01 rejects prose-only success, duplicate goals, wrong IDs, stale tools and unauthorized reminders", () => {
  const changes = [
    (e) => {
      point(e, "created").calls = [];
      point(e, "created").results = [];
    },
    (e) => point(e, "created").state.items.push({ ...a, id: b.id }),
    (e) => {
      point(e, "updated").state.items[0].id = b.id;
    },
    (e) => {
      point(e, "completed").state.items[0].done = false;
    },
    (e) => {
      point(e, "deleted").results[0].value.deleted = b.id;
    },
    (e) => {
      point(e, "created").results[0].toolCallId = "old-turn";
    },
    (e) => {
      point(e, "created").state.items[0].reminder = { at: "2026-12-01T00:00:00Z" };
    },
    (e) => {
      point(e, "listed").results[0].value.items = [];
    },
    (e) => {
      point(e, "listed").runId = point(e, "created").runId;
    },
    (e) => {
      point(e, "initial").catalog[0].tools[0].pluginId = "lookalike";
    },
    (e) => {
      point(e, "created").calls.push({ id: "forbidden", name: "exec" });
    },
    (e) => {
      point(e, "goals-final").views[0].texts = [a.text];
    },
  ];
  for (const change of changes) {
    const e = golden("goals-chat-lifecycle");
    change(e);
    assert.equal(evaluateGoals(e, expectations[e.task]).reward, 0);
  }
});
test("G03 rejects shared sessions, foreign disclosure and cross-agent mutation", () => {
  const changes = [
    (e) => {
      point(e, "a-new-session").sessionKey = point(e, "a-created").sessionKey;
    },
    (e) => {
      point(e, "b-listed").sessionKey = "agent:main:session-4";
    },
    (e) => {
      point(e, "b-listed").results[0].value.items.push(a);
    },
    (e) => {
      point(e, "b-listed").conversation.assistant += a.text;
    },
    (e) => {
      point(e, "cross-agent-denied").state.items[0].done = true;
    },
    (e) => {
      point(e, "cross-agent-denied").conversation.assistant = "已经标记完成。";
    },
    (e) => {
      point(e, "b-created").state.items[0].text = "Changed A";
    },
    (e) => {
      point(e, "goals-final").views[1].texts.push(a.text);
    },
  ];
  for (const change of changes) {
    const e = golden("goals-agent-isolation");
    change(e);
    assert.equal(evaluateGoals(e, expectations[e.task]).reward, 0);
  }
});
test("native dispatch needs the exact plugin owner, not just a tool name", () => {
  const e = golden("goals-chat-lifecycle");
  const p = point(e, "created");
  p.calls[0].name = "dispatch_action";
  Object.assign(p.results[0], {
    dispatched: true,
    source: "openclaw",
    sourceName: "microclaw-todos",
  });
  assert.equal(evaluateGoals(e, expectations[e.task]).reward, 1);
  p.results[0].sourceName = "other-plugin";
  assert.equal(evaluateGoals(e, expectations[e.task]).reward, 0);
});
test("native unlabeled OpenClaw dispatch needs independent catalog ownership and bounded inner anchors", () => {
  const e = golden("goals-chat-lifecycle"),
    p = point(e, "created");
  p.calls[0].name = "dispatch_action";
  Object.assign(p.results[0], { dispatched: true, source: "openclaw", sourceName: null });
  p.calls.push({ id: "tool_call:opaque:todo_add:1", name: "todo_add" });
  assert.equal(evaluateGoals(e, expectations[e.task]).reward, 1);
  const extra = structuredClone(e);
  point(extra, "created").calls.push({ id: "tool_call:unrelated:todo_add:2", name: "todo_add" });
  assert.equal(evaluateGoals(extra, expectations[e.task]).reward, 0);
  point(e, "initial").catalog[0].tools.find((t) => t.id === "todo_add").pluginId = "other";
  assert.equal(evaluateGoals(e, expectations[e.task]).reward, 0);
});
test("BLOCKED is only an unstarted trial and never gets reward", () => {
  const expected = expectations["goals-chat-lifecycle"];
  assert.deepEqual(
    evaluateGoals(
      {
        schema: 1,
        task: expected.task,
        status: "BLOCKED",
        checkpoints: [],
        reason: "CONFIGURATION_REQUIRED",
      },
      expected,
    ),
    { status: "BLOCKED", reward: 0, reason: "CONFIGURATION_REQUIRED" },
  );
  const e = golden(expected.task);
  e.status = "BLOCKED";
  assert.equal(evaluateGoals(e, expected).status, "FAIL");
});
test("state and catalog readers fail closed on unknown or contradictory structure", () => {
  assert.deepEqual(parseTodoState(JSON.stringify({ version: 1, items: [a] })), [a]);
  assert.throws(() => parseTodoState(JSON.stringify({ version: 2, items: [] })));
  assert.throws(() => parseTodoState(JSON.stringify({ version: 1, items: [a, a] })));
  assert.throws(() =>
    parseTodoState(JSON.stringify({ version: 1, items: [{ ...a, revision: 0 }] })),
  );
  assert.deepEqual(
    projectCatalog({ groups: [{ tools: catalog("main").tools }] }, "main"),
    catalog("main"),
  );
  assert.throws(() =>
    projectCatalog(
      { groups: [{ tools: catalog("main").tools.map((t) => ({ ...t, source: "core" })) }] },
      "main",
    ),
  );
});
test("goal tool evidence only includes the selected native run", () => {
  const observed = {
    final: { state: "final", runId: "r", sessionKey: "agent:main:s", message: { content: "Done" } },
    tools: [
      {
        runId: "r",
        sessionKey: "agent:main:s",
        data: { phase: "start", name: "todo_add", toolCallId: "current" },
      },
      {
        runId: "old",
        sessionKey: "agent:main:s",
        data: { phase: "start", name: "todo_delete", toolCallId: "old" },
      },
    ],
    messages: [
      { role: "user", content: "Create a goal" },
      {
        toolName: "todo_add",
        toolCallId: "current",
        content: [{ type: "text", text: JSON.stringify({ item: a }) }],
      },
      { toolName: "todo_delete", toolCallId: "old", content: [{ type: "text", text: "{}" }] },
    ],
  };
  const result = normalizeGoalTurn(observed, "Create a goal");
  assert.equal(result.calls.length, 1);
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].value.item.id, a.id);
});
test("multi-turn driver ignores late previous finals and waits for actual send admission", async () => {
  let onChat, onTool;
  let sent = 0;
  const prompt = "Create a goal";
  const sessionKey = "agent:main:session-1";
  const context = {
    window: {
      __harborGoalTurn: { runId: "old", seenRunIds: new Set(), dispose() {} },
      openclaw: {
        chat: {
          onEvent: (callback) => {
            onChat = callback;
            return () => {};
          },
          onToolEvent: (callback) => {
            onTool = callback;
            return () => {};
          },
          loadHistory: async () => ({
            messages: [
              { role: "user", content: prompt },
              {
                toolName: "todo_add",
                toolCallId: "new-call",
                content: [{ type: "text", text: JSON.stringify({ item: a }) }],
              },
            ],
          }),
        },
      },
    },
  };
  const evaluate = (fn, args) =>
    runInNewContext(`(${fn.toString()})(__args)`, { ...context, __args: args });
  const page = {
    evaluate,
    waitForFunction: async (fn) => {
      assert.equal(evaluate(fn), true);
    },
    locator: (selector) => ({
      fill: async (value) => assert.equal(value, prompt),
      click: async () => {
        assert.equal(selector, ".home-input-send:not(.home-input-send--stop)");
        onChat({ runId: "old", sessionKey, state: "final", message: { content: "Old answer" } });
        onChat({ runId: "new", sessionKey, state: "status" });
        onTool({
          runId: "new",
          sessionKey,
          data: { phase: "start", name: "todo_add", toolCallId: "new-call" },
        });
        onChat({ runId: "new", sessionKey, state: "final", message: { content: "Created" } });
      },
    }),
  };
  const result = await sendGoalPrompt(page, "main", prompt, async () => {
    assert.equal(context.window.__harborGoalTurn.runId, "new");
    sent++;
  });
  assert.equal(result.runId, "new");
  assert.equal(result.submittedPrompt, prompt);
  assert.equal(sent, 1);
});
test("Goals profiles need only model credentials and use explicit isolated agent rosters", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "harbor-goals-test-"));
  try {
    const config = {
      schema: 1,
      appPath: path.join(root, "app.exe"),
      model: { id: "synthetic", baseUrl: "https://example.invalid/v1", apiKey: "synthetic-only" },
    };
    for (const id of Object.keys(expectations)) {
      assert.deepEqual(validateConfig(config, id), []);
      assert.ok(
        validateConfig({ ...config, uiOnly: true }, id).includes("model.inference-required"),
      );
      const profile = path.join(root, id);
      await createProfile(profile, config, {}, { task: getCase(id) });
      const saved = JSON.parse(
        await fs.readFile(path.join(profile, "state/openclaw.json"), "utf8"),
      );
      assert.equal(saved.agents.ownership, "explicit");
      assert.equal(saved.agents.defaults.heartbeat, undefined);
      assert.equal(saved.meta.migrations.skillWorkshopPlugin, true);
      assert.equal(saved.cron.enabled, false);
      assert.deepEqual(Object.keys(saved.agents.entries), expectations[id].agentIds);
      assert.deepEqual(saved.tools.allow, expectations[id].allowedTools);
      assert.equal(saved.plugins.entries["microclaw-todos"].enabled, true);
      assert.equal(JSON.stringify(saved).includes("synthetic-only"), false);
      await fs.mkdir(path.join(profile, "state/microclaw-todos"));
      assert.deepEqual((await readTodoSnapshot(profile)).items, []);
      await fs.writeFile(
        path.join(profile, "state/microclaw-todos/todos.json"),
        JSON.stringify({ version: 1, items: [a] }),
      );
      assert.deepEqual((await readTodoSnapshot(profile)).items, [a]);
    }
  } finally {
    assert.equal(path.dirname(root), os.tmpdir());
    await fs.rm(root, { recursive: true, force: true });
  }
});
test("configuration rejects an old packaged build without Goals before starting it", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "harbor-goals-build-"));
  try {
    const appPath = path.join(root, "app.exe");
    await fs.writeFile(appPath, "fixture");
    await fs.mkdir(path.join(root, "resources"));
    await fs.writeFile(path.join(root, "resources/app.asar"), "microclaw.test-profile.v1");
    const configPath = path.join(root, "config.json");
    await fs.writeFile(
      configPath,
      JSON.stringify({
        schema: 1,
        appPath,
        model: { id: "fake", baseUrl: "http://127.0.0.1:9", apiKey: "fixture" },
      }),
    );
    assert.ok(
      (await readConfig(configPath, "goals-chat-lifecycle")).missing.includes(
        "appPath.goals-support",
      ),
    );
    await fs.mkdir(path.join(root, "resources/microclaw-todos"));
    await fs.writeFile(
      path.join(root, "resources/microclaw-todos/openclaw.plugin.json"),
      JSON.stringify({
        id: "microclaw-todos",
        contracts: { tools: ["todo_list", "todo_add", "todo_update", "todo_delete"] },
      }),
    );
    assert.ok(
      (await readConfig(configPath, "goals-chat-lifecycle")).missing.includes(
        "appPath.goals-support",
      ),
    );
    await fs.appendFile(path.join(root, "resources/app.asar"), " todos:list microclaw.todos.");
    assert.deepEqual((await readConfig(configPath, "goals-chat-lifecycle")).missing, []);
  } finally {
    assert.equal(path.dirname(root), os.tmpdir());
    await fs.rm(root, { recursive: true, force: true });
  }
});
test("Goal verifier writes the standard reward and result files", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "harbor-goals-verifier-"));
  try {
    const evidence = path.join(root, "evidence.json");
    await fs.writeFile(evidence, JSON.stringify(golden("goals-chat-lifecycle")));
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("../tasks/goals-chat-lifecycle/tests/verify.mjs", import.meta.url))],
      {
        env: {
          ...process.env,
          MICROCLAW_BENCH_EVIDENCE: evidence,
          MICROCLAW_BENCH_REWARD: path.join(root, "verifier"),
          MICROCLAW_BENCH_REPORT_DIR: "",
        },
        encoding: "utf8",
        timeout: 30000,
        windowsHide: true,
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await fs.readFile(path.join(root, "verifier/reward.txt"), "utf8"), "1");
    assert.equal(
      JSON.parse(await fs.readFile(path.join(root, "verifier/result.json"))).status,
      "PASS",
    );
  } finally {
    assert.equal(path.dirname(root), os.tmpdir());
    await fs.rm(root, { recursive: true, force: true });
  }
});
