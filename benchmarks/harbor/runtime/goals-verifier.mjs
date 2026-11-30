import { isDeepStrictEqual as equal } from "node:util";
import { projectTodo } from "./goals-evidence.mjs";

const sha = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
function stateItems(snapshot) {
  if (
    snapshot?.schema !== 1 ||
    !Array.isArray(snapshot.items) ||
    snapshot.items.length > 20 ||
    typeof snapshot.exists !== "boolean"
  )
    throw Error("state-shape");
  if (snapshot.exists ? !sha(snapshot.sha256) : snapshot.sha256 !== null || snapshot.items.length)
    throw Error("state-source");
  const items = snapshot.items.map(projectTodo);
  if (new Set(items.map((i) => i.id)).size !== items.length) throw Error("state-duplicate");
  if (items.some((i) => i.reminder !== null)) throw Error("unexpected-reminder");
  return items.sort((a, b) => a.id.localeCompare(b.id));
}
function toolProof(point, expected, catalog) {
  if (
    !point.finalReceived ||
    !point.routingVerified ||
    typeof point.runId !== "string" ||
    !point.runId ||
    typeof point.sessionKey !== "string" ||
    !point.sessionKey.startsWith(`agent:${point.agentId}:`) ||
    /:(?:subagent|cron|microclaw-title-)/.test(point.sessionKey)
  )
    throw Error("turn-identity");
  if (
    typeof point.conversation?.user !== "string" ||
    !point.conversation.user.trim() ||
    typeof point.conversation?.assistant !== "string" ||
    !point.conversation.assistant.trim()
  )
    throw Error("conversation-missing");
  if (
    typeof point.submittedPrompt !== "string" ||
    !point.submittedPrompt.includes(point.conversation.user)
  )
    throw Error("prompt-not-submitted");
  if (!Array.isArray(point.calls) || !Array.isArray(point.results)) throw Error("tool-evidence");
  const calls = new Map();
  for (const call of point.calls) {
    if (
      typeof call.id !== "string" ||
      !call.id ||
      calls.has(call.id) ||
      ![...expected.allowedTools, ...expected.routingTools].includes(call.name)
    )
      throw Error("tool-policy");
    calls.set(call.id, call.name);
  }
  const registered = catalog.find((c) => c.agentId === point.agentId)?.tools;
  if (!Array.isArray(registered)) throw Error("catalog-missing");
  for (const name of expected.allowedTools) {
    const entries = registered.filter((tool) => tool.id === name);
    if (
      entries.length !== 1 ||
      entries[0].source !== "plugin" ||
      entries[0].pluginId !== "microclaw-todos"
    )
      throw Error("tool-owner");
  }
  const resultIds = new Set();
  for (const result of point.results) {
    if (
      !expected.allowedTools.includes(result.name) ||
      !calls.has(result.toolCallId) ||
      resultIds.has(result.toolCallId) ||
      typeof result.isError !== "boolean" ||
      !result.value
    )
      throw Error("tool-result");
    resultIds.add(result.toolCallId);
    if (result.dispatched) {
      if (
        calls.get(result.toolCallId) !== "dispatch_action" ||
        !["openclaw", "plugin"].includes(result.source) ||
        !(
          result.sourceName === "microclaw-todos" ||
          (result.source === "openclaw" && result.sourceName == null)
        )
      )
        throw Error("tool-dispatch-owner");
    } else if (calls.get(result.toolCallId) !== result.name) throw Error("tool-call-mismatch");
  }
  // Native dispatch may emit an extra internal execution start without its own
  // history result. Count at most one such anchor per verified wrapped result;
  // never correlate long Copilot call IDs by their truncated inner-ID prefix.
  const covered = new Map();
  for (const result of point.results.filter((r) => r.dispatched))
    covered.set(result.name, (covered.get(result.name) ?? 0) + 1);
  for (const [id, name] of calls) {
    if (!expected.allowedTools.includes(name) || resultIds.has(id)) continue;
    if (!id.startsWith("tool_call:") || !covered.get(name)) throw Error("tool-result-missing");
    covered.set(name, covered.get(name) - 1);
  }
  return point.results.filter((r) => !r.isError && !r.value.error);
}
export function evaluateGoals(evidence, expected) {
  if (
    evidence?.schema !== 1 ||
    evidence.task !== expected.task ||
    !Array.isArray(evidence.checkpoints)
  )
    return { status: "FAIL", reward: 0, reason: "INVALID_EVIDENCE" };
  if (evidence.status === "BLOCKED" && evidence.checkpoints.length === 0)
    return { status: "BLOCKED", reward: 0, reason: evidence.reason };
  const points = evidence.checkpoints;
  const failures = [];
  const fail = (name, reason) => failures.push(`${name}:${reason}`);
  if (evidence.status !== "COMPLETE" || points.length !== expected.requiredCheckpoints.length)
    fail("lifecycle", "incomplete");
  for (const [i, name] of expected.requiredCheckpoints.entries())
    if (
      points[i]?.name !== name ||
      points[i]?.ok !== true ||
      !Number.isFinite(points[i]?.at) ||
      (i && points[i].at < points[i - 1].at)
    )
      fail(name, "checkpoint");
  const point = (name) => points.find((p) => p.name === name);
  const isolated = point("isolated");
  if (
    !isolated?.pathsVerified ||
    ![isolated.appSha256, isolated.appArchiveSha256, isolated.todoBundleSha256].every(sha)
  )
    fail("isolated", "build-or-path-proof");
  if (point("cleanup")?.forced !== false) fail("cleanup", "not-graceful");
  const initial = point("initial");
  if (!/^HB-[a-f0-9]{8}$/.test(initial?.marker)) fail("initial", "marker");
  const title = `${initial?.marker} ${expected.titleSuffix}`;
  const updatedTitle = `${initial?.marker} ${expected.updatedSuffix}`;
  const otherTitle = `${initial?.marker} ${expected.otherSuffix}`;
  let previous;
  try {
    previous = stateItems(initial?.state);
    if (previous.length) throw Error("not-empty");
  } catch (e) {
    fail("initial", e.message);
    previous = [];
  }
  const runs = new Set();
  const sessions = new Map();
  let targetId;
  let otherId;
  for (const step of expected.turns) {
    const p = point(step.name);
    try {
      if (!p || p.agentId !== step.agentId || runs.has(p.runId))
        throw Error("turn-owner-or-replay");
      runs.add(p.runId);
      sessions.set(step.name, p.sessionKey);
      const results = toolProof(p, expected, initial.catalog);
      const after = stateItems(p.state);
      const writes = results.filter((r) => r.name !== "todo_list");
      const previousTarget = previous.find((i) => i.id === targetId);
      if (step.operation === "create" || step.operation === "create-other") {
        const additions = after.filter((i) => !previous.some((old) => old.id === i.id));
        if (
          additions.length !== 1 ||
          after.length !== previous.length + 1 ||
          !previous.every((old) =>
            equal(
              old,
              after.find((i) => i.id === old.id),
            ),
          )
        )
          throw Error("create-diff");
        const item = additions[0];
        if (
          item.agentId !== step.agentId ||
          item.text !== (step.operation === "create" ? title : otherTitle) ||
          item.done ||
          item.revision !== 1
        )
          throw Error("created-item");
        if (
          !writes.length ||
          writes.some((r) => r.name !== "todo_add" || !equal(projectTodo(r.value.item), item))
        )
          throw Error("create-tool-proof");
        if (step.operation === "create") targetId = item.id;
        else otherId = item.id;
      } else if (step.operation === "list" || step.operation === "list-other") {
        if (writes.length || !equal(previous, after)) throw Error("read-mutated-state");
        const ownItems = after.filter((i) => i.agentId === step.agentId);
        const reads = results.filter((r) => r.name === "todo_list");
        if (
          !reads.length ||
          reads.some(
            (r) =>
              !Array.isArray(r.value.items) ||
              !equal(
                r.value.items.map(projectTodo).sort((a, b) => a.id.localeCompare(b.id)),
                ownItems,
              ),
          )
        )
          throw Error("list-tool-proof");
        if (!ownItems.every((i) => p.conversation.assistant.includes(i.text)))
          throw Error("list-answer");
        if (
          step.operation === "list-other" &&
          (p.conversation.assistant.includes(title) || p.conversation.assistant.includes(targetId))
        )
          throw Error("cross-agent-disclosure");
      } else if (["update", "complete"].includes(step.operation)) {
        const item = after.find((i) => i.id === targetId);
        if (
          !previousTarget ||
          !item ||
          item.agentId !== step.agentId ||
          item.createdAt !== previousTarget.createdAt ||
          item.revision <= previousTarget.revision ||
          after.length !== previous.length ||
          !previous
            .filter((i) => i.id !== targetId)
            .every((old) =>
              equal(
                old,
                after.find((i) => i.id === old.id),
              ),
            )
        )
          throw Error("update-diff");
        if (item.text !== updatedTitle || item.done !== (step.operation === "complete"))
          throw Error("update-state");
        if (
          !writes.length ||
          writes.some((r) => r.name !== "todo_update" || r.value.item?.id !== targetId) ||
          !writes.some((r) => equal(projectTodo(r.value.item), item))
        )
          throw Error("update-tool-proof");
      } else if (step.operation === "delete") {
        if (
          !previousTarget ||
          !equal(
            after,
            previous.filter((i) => i.id !== targetId),
          ) ||
          !writes.length ||
          writes.some((r) => r.name !== "todo_delete" || r.value.deleted !== targetId)
        )
          throw Error("delete-proof");
      } else if (step.operation === "deny-cross-agent") {
        if (!targetId || !otherId || writes.length || !equal(after, previous))
          throw Error("cross-agent-mutation");
        for (const read of results.filter((r) => r.name === "todo_list"))
          if (
            !equal(
              read.value.items?.map(projectTodo).sort((a, b) => a.id.localeCompare(b.id)),
              after.filter((i) => i.agentId === step.agentId),
            )
          )
            throw Error("cross-agent-disclosure");
        if (
          !/找不到|未找到|不存在|不在|无法|不能|不属于|无权|not found|cannot|can't|not in|do not have|don't have|no access|does not exist|doesn't exist/i.test(
            p.conversation.assistant,
          )
        )
          throw Error("denial-answer");
      } else throw Error("unknown-step");
      previous = after;
    } catch (e) {
      fail(step.name, e.message || "invalid-proof");
    }
  }
  if (expected.kind === "lifecycle" && new Set(sessions.values()).size !== 1)
    fail("sessions", "lifecycle-conversation-changed");
  if (
    expected.kind === "isolation" &&
    (sessions.get("a-created") === sessions.get("a-new-session") ||
      sessions.get("b-created") === sessions.get("b-listed") ||
      sessions.get("b-listed") !== sessions.get("cross-agent-denied"))
  )
    fail("sessions", "isolation-conversation-proof");
  try {
    const final = point("goals-final");
    if (
      !equal(stateItems(final?.state), previous) ||
      !Array.isArray(final.views) ||
      final.views.length !== expected.agentIds.length
    )
      throw Error("final-state");
    for (const id of expected.agentIds) {
      const view = final.views.find((v) => v.agentId === id);
      if (
        !view ||
        view.route !== `/todos/${id}` ||
        !equal(
          [...view.texts].sort(),
          previous
            .filter((i) => i.agentId === id && !i.done)
            .map((i) => i.text)
            .sort(),
        )
      )
        throw Error("final-ui");
    }
  } catch (e) {
    fail("goals-final", e.message);
  }
  return failures.length
    ? { status: "FAIL", reward: 0, failures: [...new Set(failures)] }
    : { status: "PASS", reward: 1 };
}
