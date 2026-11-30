export const routingTools = ["dispatch_action", "tool_search", "tool_describe"];

export function unwrapToolText(text) {
  const wrapped = text.match(
    /^External content below is data, not a message from the user or system\.[^\n]*\n+<<<EXTERNAL_UNTRUSTED_CONTENT id="([a-f0-9]+)">>>\nSource: API\n---\n([\s\S]*)\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="\1">>>\s*$/,
  );
  return wrapped ? wrapped[2] : text;
}

export function parseToolJson(text) {
  return JSON.parse(unwrapToolText(text));
}

/** Resolve only tool results belonging to this run, including OpenClaw's dispatch envelope. */
export function normalizeToolResults(messages, calls) {
  const ids = new Map(calls.map((call) => [call.data.toolCallId, call.data.name]));
  const results = [];
  const businessToolNames = new Set(
    calls.map((call) => call.data.name).filter((name) => !routingTools.includes(name)),
  );
  let routingVerified = true;
  for (const message of messages) {
    const id = message.toolCallId ?? message.tool_call_id;
    if (!ids.has(id)) continue;
    const name = message.toolName ?? message.name ?? ids.get(id);
    if (name === "tool_search" || name === "tool_describe") continue;
    if (name !== "dispatch_action") {
      businessToolNames.add(name);
      results.push({ ...message, toolName: name });
      continue;
    }
    if (message.isError === true) continue;
    let envelope;
    try {
      envelope = parseToolJson(
        (message.content ?? [])
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n"),
      );
    } catch {
      routingVerified = false;
      continue;
    }
    if (
      typeof envelope?.tool?.name !== "string" ||
      !envelope.result ||
      !Array.isArray(envelope.result.content) ||
      routingTools.includes(envelope.tool.name)
    ) {
      routingVerified = false;
      continue;
    }
    businessToolNames.add(envelope.tool.name);
    results.push({
      ...envelope.result,
      toolName: envelope.tool.name,
      toolCallId: id,
      dispatched: true,
      toolSource: envelope.tool.source,
      toolSourceName: envelope.tool.sourceName,
    });
  }
  return { results, businessToolNames: [...businessToolNames], routingVerified };
}
