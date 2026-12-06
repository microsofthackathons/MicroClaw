export function evaluateLocalModelLifecycle(evidence, expected) {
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

  const clean = byName.get("initial-clean");
  if (
    clean?.supported !== true ||
    clean?.mutable !== true ||
    clean?.pluginInstalled !== false ||
    clean?.pluginEnabled !== false ||
    clean?.hasProviderConfig !== false ||
    clean?.extensionInstalled !== false ||
    clean?.ggufCount !== 0
  ) {
    failures.push("initial-clean-proof");
  }

  const catalog = byName.get("catalog-opened");
  if (
    catalog?.hasChineseHeading !== true ||
    !(catalog?.modelCount >= 4) ||
    !catalog?.targetButton ||
    catalog.targetButton.disabled !== false
  ) {
    failures.push("catalog-ui-proof");
  }

  const install = byName.get("install-and-download");
  if (
    install?.primaryModel !== expected.targetModelRef ||
    install?.extensionInstalled !== true ||
    install?.targetGgufPresent !== true ||
    (expected.expectedDownloadBytes && install?.targetGgufSize !== expected.expectedDownloadBytes)
  ) {
    failures.push("local-model-install-proof");
  }

  const chat = byName.get("local-chat-verified");
  if (
    chat?.sessionModelRef !== expected.targetModelRef ||
    chat?.turn1FinalState !== "final" ||
    chat?.tokenMatched !== true ||
    chat?.turn2FinalState !== "final" ||
    chat?.mathMatched !== true
  ) {
    failures.push("local-model-chat-proof");
  }

  const removed = byName.get("provider-removed");
  if (
    removed?.hasProviderConfig !== false ||
    removed?.pluginEnabledInConfig !== false ||
    removed?.capabilityPluginEnabled !== false ||
    (typeof removed?.primaryAfterRemove === "string" &&
      removed.primaryAfterRemove.startsWith("llama-cpp/")) ||
    removed?.wsStillConnected !== true
  ) {
    failures.push("local-model-remove-proof");
  }

  const audit = byName.get("ux-audit");
  const errors = audit?.errors;
  if (
    !errors ||
    errors.pageErrorCount !== 0 ||
    errors.consoleErrorCount !== 0 ||
    errors.uiErrorCount !== 0 ||
    errors.operationErrorCount !== 0 ||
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
    layout.rawTechnicalErrorCount !== 0 ||
    layout.stackedBackdropEvents !== 0
  ) {
    failures.push("modal-ux-critical-gate");
  }

  const uxWarnings = Array.isArray(audit?.ux?.warnings) ? audit.ux.warnings : [];
  return failures.length
    ? { status: "FAIL", reward: 0, failures: [...new Set(failures)], uxWarnings }
    : { status: "PASS", reward: 1, uxWarnings };
}
