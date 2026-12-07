export function evaluateSettingsUiSmoke(evidence, expected) {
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

  const general = byName.get("general-verified");
  if (
    general?.gatewayConnectedBadge !== true ||
    general?.restartBtnVisible !== true ||
    general?.exportLogBtnVisible !== true ||
    general?.darkThemeSaved !== true ||
    general?.lightThemeRestored !== true ||
    general?.minimizeToTrayRoundTrip !== true
  ) {
    failures.push("general-settings-proof");
  }

  const usage = byName.get("usage-verified");
  if (
    usage?.refreshVisible !== true ||
    typeof usage?.usageSpendText !== "string" ||
    !usage.usageSpendText.trim()
  ) {
    failures.push("usage-settings-proof");
  }

  const privacy = byName.get("privacy-verified");
  if (
    privacy?.initialBasicActive !== true ||
    privacy?.disabledInBasic !== 5 ||
    privacy?.disabledInStrict !== 0 ||
    privacy?.piiTogglePersisted !== true ||
    privacy?.disabledAfterRestore !== 5 ||
    privacy?.clearHistoryVisible !== true
  ) {
    failures.push("privacy-settings-proof");
  }

  const about = byName.get("about-verified");
  if (
    typeof about?.version !== "string" ||
    !/^\d+\.\d+\.\d+/.test(about.version) ||
    about?.hasCommitHash !== true ||
    about?.hasOpenClawVersionLeak !== false ||
    about?.clipboardMatched !== true ||
    about?.updateBtnVisible !== true ||
    about?.updateBtnEnabled !== true ||
    !Array.isArray(about?.legalLinkHrefs) ||
    about.legalLinkHrefs.length !== 2 ||
    about.legalLinkHrefs[0] !== "https://microclaw.microsoft.com/eula.html" ||
    about.legalLinkHrefs[1] !== "https://www.microsoft.com/privacy/privacystatement"
  ) {
    failures.push("about-settings-proof");
  }

  const uxAudit = byName.get("ux-audit");
  const errors = uxAudit?.errors ?? {};
  if (
    errors.pageErrorCount !== 0 ||
    errors.consoleErrorCount !== 0 ||
    errors.uiErrorCount !== 0 ||
    errors.unexpectedGatewayExits !== 0
  ) {
    failures.push("zero-error-gate");
  }

  const layout = uxAudit?.layout ?? {};
  if (
    layout.viewportClips !== 0 ||
    layout.horizontalOverflows !== 0 ||
    layout.untranslatedKeyCount !== 0 ||
    layout.rawTechnicalErrorCount !== 0
  ) {
    failures.push("ux-layout-critical-gate");
  }

  const uxWarnings = Array.isArray(uxAudit?.ux?.warnings) ? uxAudit.ux.warnings : [];
  if (failures.length) {
    return { status: "FAIL", reward: 0, failures: [...new Set(failures)], uxWarnings };
  }
  return { status: "PASS", reward: 1, uxWarnings };
}
