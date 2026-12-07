import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { benchRoot, validateConfig } from "../runtime/config.mjs";
import { formatExpectedAboutVersion } from "../runtime/settings-smoke-desktop.mjs";
import { evaluateSettingsUiSmoke } from "../runtime/settings-smoke-verifier.mjs";

const loadExpected = async () =>
  JSON.parse(
    await fs.readFile(path.join(benchRoot, "tasks/settings-ui-smoke/tests/expected.json"), "utf8"),
  );

test("settings-ui-smoke supports uiOnly config without cloud model credentials", () => {
  const uiOnly = { schema: 1, uiOnly: true, appPath: "C:\\MicroClawDesktop.exe" };
  assert.deepEqual(validateConfig(uiOnly, "settings-ui-smoke"), []);
});

test("formatExpectedAboutVersion mirrors About version formatting", () => {
  assert.equal(
    formatExpectedAboutVersion({ version: "1.0.2", commit: "8712a6b", dirty: false }),
    "1.0.2 (8712a6b)",
  );
  assert.equal(
    formatExpectedAboutVersion({ version: "1.0.2", commit: "8712a6b", dirty: true }),
    "1.0.2 (8712a6b-dirty)",
  );
  assert.equal(formatExpectedAboutVersion({ version: "1.0.2", commit: null }), "1.0.2");
  assert.equal(formatExpectedAboutVersion(null), "");
});

test("settings-ui-smoke verifier enforces general, usage, privacy, about, zero-error, and layout gates", async () => {
  const expected = await loadExpected();
  const valid = {
    schema: 1,
    task: "settings-ui-smoke",
    status: "COMPLETE",
    checkpoints: [
      { name: "isolated", at: 10, ok: true, language: "zh-CN" },
      {
        name: "general-verified",
        at: 20,
        ok: true,
        gatewayConnectedBadge: true,
        restartBtnVisible: true,
        exportLogBtnVisible: true,
        darkThemeSaved: true,
        lightThemeRestored: true,
        minimizeToTrayRoundTrip: true,
      },
      { name: "usage-verified", at: 30, ok: true, refreshVisible: true, usageSpendText: "¥0.00" },
      {
        name: "privacy-verified",
        at: 40,
        ok: true,
        initialBasicActive: true,
        disabledInBasic: 5,
        disabledInStrict: 0,
        piiTogglePersisted: true,
        disabledAfterRestore: 5,
        clearHistoryVisible: true,
      },
      {
        name: "about-verified",
        at: 50,
        ok: true,
        version: "1.0.2",
        commit: "8712a6b",
        hasCommitHash: true,
        hasOpenClawVersionLeak: false,
        clipboardMatched: true,
        updateBtnVisible: true,
        updateBtnEnabled: true,
        legalLinkHrefs: [
          "https://microclaw.microsoft.com/eula.html",
          "https://www.microsoft.com/privacy/privacystatement",
        ],
      },
      {
        name: "ux-audit",
        at: 60,
        ok: true,
        errors: {
          pageErrorCount: 0,
          consoleErrorCount: 0,
          uiErrorCount: 0,
          unexpectedGatewayExits: 0,
        },
        layout: {
          viewportClips: 0,
          horizontalOverflows: 0,
          untranslatedKeyCount: 0,
          rawTechnicalErrorCount: 0,
        },
        ux: { warnings: [] },
      },
      { name: "cleanup", at: 70, ok: true, forced: false },
    ],
  };

  assert.deepEqual(evaluateSettingsUiSmoke(valid, expected), {
    status: "PASS",
    reward: 1,
    uxWarnings: [],
  });

  const leakedOpenClaw = structuredClone(valid);
  leakedOpenClaw.checkpoints[4].hasOpenClawVersionLeak = true;
  assert.ok(
    evaluateSettingsUiSmoke(leakedOpenClaw, expected).failures.includes("about-settings-proof"),
  );

  const brokenPrivacy = structuredClone(valid);
  brokenPrivacy.checkpoints[3].disabledInStrict = 2;
  assert.ok(
    evaluateSettingsUiSmoke(brokenPrivacy, expected).failures.includes("privacy-settings-proof"),
  );

  const withUiError = structuredClone(valid);
  withUiError.checkpoints[5].errors.uiErrorCount = 1;
  assert.ok(evaluateSettingsUiSmoke(withUiError, expected).failures.includes("zero-error-gate"));
});
