export function evaluateCloudModelLifecycle(evidence, expected) {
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
  if (expected.providerKey && isolated?.providerKey !== expected.providerKey) {
    failures.push("provider-mismatch");
  }

  const clean = byName.get("initial-clean");
  if (clean?.hasProviderConfig !== false) {
    failures.push("initial-clean-proof");
  }

  const form = byName.get("provider-form-opened");
  if (
    form?.baseUrlValue !== expected.expectedBaseUrl ||
    form?.baseUrlDisabled !== true ||
    form?.saveDisabledWhileEmpty !== true
  ) {
    failures.push("provider-form-proof");
  }

  const connected = byName.get("provider-connected");
  if (
    connected?.hasProviderConfig !== true ||
    connected?.hasApiKey !== true ||
    connected?.baseUrl !== expected.expectedBaseUrl
  ) {
    failures.push("provider-connect-proof");
  }

  const selected = byName.get("default-model-selected");
  const expectedPrefix = `${expected.providerKey}/`;
  if (
    typeof selected?.chosenModelRef !== "string" ||
    !selected.chosenModelRef.startsWith(expectedPrefix) ||
    !(selected?.discoveredModelCount >= 1)
  ) {
    failures.push("default-model-select-proof");
  }
  const params = selected?.defaultModelParams;
  if (
    !params ||
    params.ok !== true ||
    params.live !== true ||
    params.contextMode !== "budget" ||
    !(params.nativeContextWindow >= 128_000) ||
    params.contextControlsHidden !== true ||
    (params.canConfigureThinking === true &&
      (params.thinkingControlVisible !== true ||
        params.sameRowAsModelPicker !== true ||
        params.thinkingRoundTripOk !== true))
  ) {
    failures.push("default-model-params-proof");
  } else {
    const levels = Array.isArray(params.exposedThinkingLevels) ? params.exposedThinkingLevels : [];
    if (
      /^qwen\/qwen3\.8-(?:max|flash)(?:$|-)/i.test(selected.chosenModelRef) &&
      !levels.includes("xhigh")
    ) {
      failures.push("qwen-xhigh-capability-proof");
    }
    if (
      /^minimax\/MiniMax-M3\.1-Flash(?:-Preview)?$/i.test(selected.chosenModelRef) &&
      (!levels.includes("max") || levels.includes("off"))
    ) {
      failures.push("minimax-m31-capability-proof");
    }
  }

  const chat = byName.get("cloud-chat-verified");
  if (
    !chat?.chosenModelRef ||
    chat?.chosenModelRef !== selected?.chosenModelRef ||
    chat?.sessionModelRef !== chat?.chosenModelRef ||
    chat?.turn1FinalState !== "final" ||
    chat?.tokenMatched !== true
  ) {
    failures.push("cloud-model-chat-proof");
  }

  const removed = byName.get("provider-removed");
  if (
    removed?.hasProviderConfig !== false ||
    (typeof removed?.primaryAfterRemove === "string" &&
      removed.primaryAfterRemove.startsWith(expectedPrefix)) ||
    removed?.wsStillConnected !== true
  ) {
    failures.push("provider-remove-proof");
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
