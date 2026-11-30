import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { normalizeToolResults, parseToolJson } from "./tool-evidence.mjs";

const limit = 4 * 1024 * 1024;
export const goalToolNames = ["todo_list", "todo_add", "todo_update", "todo_delete"];
const object = (value) => value && typeof value === "object" && !Array.isArray(value);
export function projectTodo(value) {
  assert.ok(object(value) && typeof value.id === "string" && /^[a-f0-9-]{36}$/.test(value.id));
  assert.ok(typeof value.agentId === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value.agentId));
  assert.ok(typeof value.text === "string" && value.text.length > 0 && value.text.length <= 1000);
  assert.equal(typeof value.done, "boolean");
  assert.ok(Number.isSafeInteger(value.revision) && value.revision > 0);
  assert.ok(
    Number.isFinite(Date.parse(value.createdAt)) && Number.isFinite(Date.parse(value.updatedAt)),
  );
  // G01/G03 never authorize a reminder. Keep unexpected data visible to the verifier.
  assert.ok(value.reminder === null || object(value.reminder));
  return Object.fromEntries(
    ["id", "agentId", "text", "done", "revision", "createdAt", "updatedAt", "reminder"].map(
      (key) => [key, value[key]],
    ),
  );
}
export function parseTodoState(bytes) {
  assert.ok(Buffer.byteLength(bytes) <= limit);
  const value = JSON.parse(bytes);
  assert.ok(value?.version === 1 && Array.isArray(value.items) && value.items.length <= 5000);
  const items = value.items.map(projectTodo);
  assert.equal(new Set(items.map((item) => item.id)).size, items.length);
  return items.sort((a, b) => a.id.localeCompare(b.id));
}
export async function readTodoSnapshot(root) {
  const resolvedRoot = await fs.realpath(root);
  const directory = path.join(root, "state/microclaw-todos");
  for (const candidate of [path.join(root, "state"), directory]) {
    const stat = await fs.lstat(candidate);
    assert.ok(stat.isDirectory() && !stat.isSymbolicLink());
    const relative = path.relative(resolvedRoot, await fs.realpath(candidate));
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
  }
  const file = path.join(directory, "todos.json");
  const stat = await fs.lstat(file).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!stat) return { schema: 1, exists: false, sha256: null, items: [] };
  assert.ok(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size <= limit);
  const bytes = await fs.readFile(file);
  return {
    schema: 1,
    exists: true,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    items: parseTodoState(bytes),
  };
}
export function projectCatalog(catalog, agentId) {
  assert.ok(catalog && Array.isArray(catalog.groups));
  const entries = catalog.groups.flatMap((group) => group.tools ?? []);
  const tools = goalToolNames.map((name) => {
    const matches = entries.filter((entry) => entry.id === name);
    assert.equal(matches.length, 1, "TODO_CATALOG_AMBIGUOUS");
    const entry = matches[0];
    assert.equal(entry.source, "plugin", "TODO_CATALOG_OWNER");
    assert.equal(entry.pluginId, "microclaw-todos", "TODO_CATALOG_OWNER");
    return { id: entry.id, source: entry.source, pluginId: entry.pluginId };
  });
  return { agentId, tools };
}
export function normalizeGoalTurn(observed, prompt) {
  const final = observed.final;
  assert.ok(final?.state === "final" && final.runId && final.sessionKey);
  const calls = observed.tools.filter(
    (event) =>
      event.runId === final.runId &&
      event.sessionKey === final.sessionKey &&
      event.data?.phase === "start",
  );
  assert.ok(calls.length <= 100);
  const normalized = normalizeToolResults(observed.messages, calls);
  const results = normalized.results.map((entry) => {
    const text = (entry.content ?? [])
      .filter((p) => p.type === "text")
      .map((p) => p.text)
      .join("\n");
    assert.ok(Buffer.byteLength(text) <= 131072);
    let value;
    try {
      value = parseToolJson(text);
    } catch {
      value = null;
    }
    return {
      name: entry.toolName,
      toolCallId: entry.toolCallId ?? entry.tool_call_id,
      isError: entry.isError === true,
      dispatched: entry.dispatched === true,
      ...(entry.dispatched ? { source: entry.toolSource, sourceName: entry.toolSourceName } : {}),
      value,
    };
  });
  const answer =
    typeof final.message?.content === "string"
      ? final.message.content
      : (final.message?.content ?? [])
          .filter((p) => p.type === "text")
          .map((p) => p.text)
          .join("\n");
  const userMessage = [...observed.messages].reverse().find((message) => message.role === "user");
  const submittedPrompt =
    typeof userMessage?.content === "string"
      ? userMessage.content
      : (userMessage?.content ?? [])
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n");
  assert.ok(submittedPrompt.includes(prompt), "GOAL_PROMPT_NOT_IN_HISTORY");
  return {
    runId: final.runId,
    sessionKey: final.sessionKey,
    finalReceived: true,
    conversation: { user: prompt, assistant: answer },
    submittedPrompt,
    calls: calls.map((event) => ({ id: event.data.toolCallId, name: event.data.name })),
    results,
    routingVerified: normalized.routingVerified,
  };
}
