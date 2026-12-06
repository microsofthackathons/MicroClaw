import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { benchRoot, validateConfig } from "../runtime/config.mjs";
import { analyzeModalUxTimeline } from "../runtime/local-model-desktop.mjs";
import { evaluateLocalModelLifecycle } from "../runtime/local-model-verifier.mjs";

const loadExpected = async (taskId) =>
  JSON.parse(
    await fs.readFile(path.join(benchRoot, "tasks", taskId, "tests/expected.json"), "utf8"),
  );

test("local-model-ui-lifecycle verifier enforces zero-error gate, modal UX critical gate, and full lifecycle", async () => {
  const uiOnlyConfig = { schema: 1, uiOnly: true, appPath: "C:\\MicroClawDesktop.exe" };
  assert.deepEqual(validateConfig(uiOnlyConfig, "local-model-ui-lifecycle"), []);
  assert.ok(
    validateConfig(uiOnlyConfig, "goals-chat-lifecycle").includes("model.inference-required"),
  );

  const expected = await loadExpected("local-model-ui-lifecycle");
  const valid = {
    schema: 1,
    task: "local-model-ui-lifecycle",
    status: "COMPLETE",
    checkpoints: [
      { name: "isolated", at: 10, ok: true, language: "zh-CN" },
      {
        name: "initial-clean",
        at: 20,
        ok: true,
        supported: true,
        mutable: true,
        pluginInstalled: false,
        pluginEnabled: false,
        hasProviderConfig: false,
        extensionInstalled: false,
        ggufCount: 0,
      },
      {
        name: "catalog-opened",
        at: 30,
        ok: true,
        hasChineseHeading: true,
        modelCount: 4,
        targetButton: { modelRef: expected.targetModelRef, disabled: false },
      },
      {
        name: "install-and-download",
        at: 40,
        ok: true,
        primaryModel: expected.targetModelRef,
        extensionInstalled: true,
        targetGgufPresent: true,
        targetGgufSize: expected.expectedDownloadBytes,
      },
      {
        name: "local-chat-verified",
        at: 50,
        ok: true,
        sessionModelRef: expected.targetModelRef,
        turn1FinalState: "final",
        tokenMatched: true,
        turn2FinalState: "final",
        mathMatched: true,
      },
      {
        name: "provider-removed",
        at: 60,
        ok: true,
        hasProviderConfig: false,
        pluginEnabledInConfig: false,
        capabilityPluginEnabled: false,
        primaryAfterRemove: null,
        wsStillConnected: true,
      },
      {
        name: "ux-audit",
        at: 70,
        ok: true,
        errors: {
          pageErrorCount: 0,
          consoleErrorCount: 0,
          uiErrorCount: 0,
          operationErrorCount: 0,
          unexpectedGatewayExits: 0,
        },
        layout: {
          viewportClips: 0,
          horizontalOverflows: 0,
          untranslatedKeyCount: 0,
          rawTechnicalErrorCount: 0,
          stackedBackdropEvents: 0,
        },
        ux: { warnings: [] },
      },
      { name: "cleanup", at: 80, ok: true, forced: false },
    ],
  };

  assert.deepEqual(evaluateLocalModelLifecycle(valid, expected), {
    status: "PASS",
    reward: 1,
    uxWarnings: [],
  });

  const withUiError = structuredClone(valid);
  withUiError.checkpoints[6].errors.uiErrorCount = 1;
  assert.ok(
    evaluateLocalModelLifecycle(withUiError, expected).failures.includes("zero-error-gate"),
  );

  const withClip = structuredClone(valid);
  withClip.checkpoints[6].layout.viewportClips = 1;
  assert.ok(
    evaluateLocalModelLifecycle(withClip, expected).failures.includes("modal-ux-critical-gate"),
  );

  const withWarning = structuredClone(valid);
  withWarning.checkpoints[6].ux.warnings = ["modal-flicker:1"];
  assert.deepEqual(evaluateLocalModelLifecycle(withWarning, expected), {
    status: "PASS",
    reward: 1,
    uxWarnings: ["modal-flicker:1"],
  });

  const analysis = analyzeModalUxTimeline(
    [
      { at: 1000, modal: "downloadOverlay", visible: true },
      { at: 1800, modal: "downloadOverlay", visible: false },
      { at: 3000, modal: "downloadOverlay", visible: true },
      { at: 9000, modal: "downloadOverlay", visible: false },
    ],
    [
      { at: 3100, label: "正在下载模型", percent: 20, speedText: "45 MB/s", determinate: true },
      { at: 3600, label: "正在下载模型", percent: 15, speedText: "40 MB/s", determinate: true },
    ],
  );
  assert.equal(analysis.downloadOverlayOpens, 2);
  assert.equal(analysis.flickerCount, 2);
  assert.equal(analysis.determinateSeen, true);
  assert.equal(analysis.speedSeen, true);
  assert.equal(analysis.percentMonotonic, false);
});
