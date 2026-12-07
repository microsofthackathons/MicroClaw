export function evaluateWebSearchLifecycle(evidence, expected) {
  if (
    evidence?.schema !== 1 ||
    evidence.task !== expected.task ||
    !Array.isArray(evidence.checkpoints)
  ) {
    return { status: "FAIL", reward: 0, reason: "INVALID_EVIDENCE" };
  }
  if (evidence.status === "BLOCKED" && evidence.checkpoints.length === 0) {
    return { status: "BLOCKED", reward: 0, reason: evidence.reason ?? "CONFIGURATION_REQUIRED" };
  }

  const failures = [];
  if (evidence.status !== "COMPLETE") failures.push("incomplete-run");

  const points = evidence.checkpoints;
  const byName = new Map(points.map((point) => [point?.name, point]));

  for (let index = 0; index < expected.requiredCheckpoints.length; index += 1) {
    const name = expected.requiredCheckpoints[index];
    const point = points[index];
    if (
      point?.name !== name ||
      point?.ok !== true ||
      !Number.isFinite(point?.at) ||
      (index > 0 && point.at < points[index - 1]?.at)
    ) {
      failures.push(`checkpoint-${name}`);
    }
  }
  if (points.length !== expected.requiredCheckpoints.length) {
    failures.push("checkpoint-count-mismatch");
  }
  if (byName.get("cleanup")?.forced === true) failures.push("forced-cleanup");

  const isolated = byName.get("isolated");
  if (expected.language && isolated?.language !== expected.language) {
    failures.push("locale-mismatch");
  }
  if (expected.providerId && isolated?.providerId !== expected.providerId) {
    failures.push("provider-mismatch");
  }

  const clean = byName.get("initial-clean");
  if (clean?.diskProviderBefore !== null || clean?.pluginEnabledBefore !== false) {
    failures.push("initial-clean-proof");
  }

  const configured = byName.get("provider-configured");
  if (
    configured?.provider !== expected.providerId ||
    configured?.enabled !== true ||
    configured?.pluginEnabledInConfig !== true ||
    configured?.inPluginAllow !== true ||
    (expected.requiresKey === true && configured?.hasApiKey !== true)
  ) {
    failures.push("provider-configure-proof");
  }

  const chat = byName.get("search-chat-verified");
  if (
    chat?.finalState !== "final" ||
    chat?.routingVerified !== true ||
    !Array.isArray(chat?.businessToolNames) ||
    !chat.businessToolNames.includes("web_search") ||
    !(chat?.successfulResultCount >= 1) ||
    chat?.errorResultCount !== 0 ||
    chat?.providerMatches !== true ||
    chat?.groundedHostMatched !== true
  ) {
    failures.push("web-search-chat-proof");
  }

  const persisted = byName.get("persistence-verified");
  if (
    persisted?.notConfiguredVisible !== false ||
    persisted?.enableVisibleAfterReturn !== false ||
    persisted?.diskProviderAfter !== expected.providerId ||
    persisted?.pluginEnabledAfter !== true ||
    persisted?.wsStillConnected !== true
  ) {
    failures.push("persistence-proof");
  }

  const audit = byName.get("ux-audit");
  const errors = audit?.errors;
  if (
    !errors ||
    errors.pageErrorCount !== 0 ||
    errors.consoleErrorCount !== 0 ||
    errors.uiErrorCount !== 0 ||
    errors.unexpectedGatewayExits !== 0
  ) {
    failures.push("zero-error-gate");
  }

  const layout = audit?.layout;
  if (
    !layout ||
    layout.viewportClips !== 0 ||
    layout.horizontalOverflows !== 0 ||
    layout.untranslatedKeyCount !== 0 ||
    layout.rawTechnicalErrorCount !== 0
  ) {
    failures.push("ux-layout-critical-gate");
  }

  const uxWarnings = Array.isArray(audit?.ux?.warnings) ? audit.ux.warnings : [];
  return failures.length
    ? { status: "FAIL", reward: 0, failures: [...new Set(failures)], uxWarnings }
    : { status: "PASS", reward: 1, uxWarnings };
}
