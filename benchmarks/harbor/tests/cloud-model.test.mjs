import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { benchRoot, validateConfig } from "../runtime/config.mjs";
import { credentialPaths } from "../runtime/credentials.mjs";
import { chooseDiscoveredModel } from "../runtime/cloud-model-desktop.mjs";
import { evaluateCloudModelLifecycle } from "../runtime/cloud-model-verifier.mjs";

const loadExpected = async (taskId) =>
  JSON.parse(
    await fs.readFile(path.join(benchRoot, "tasks", taskId, "tests/expected.json"), "utf8"),
  );

test("qwen and minimax tasks register protected credential paths and validate provider keys", () => {
  assert.ok(credentialPaths.includes("qwen.apiKey"));
  assert.ok(credentialPaths.includes("minimax.apiKey"));

  const baseUiOnly = { schema: 1, uiOnly: true, appPath: "C:\\MicroClawDesktop.exe" };
  assert.deepEqual(validateConfig(baseUiOnly, "qwen-model-ui-lifecycle"), ["qwen.apiKey"]);
  assert.deepEqual(validateConfig(baseUiOnly, "minimax-model-ui-lifecycle"), ["minimax.apiKey"]);

  assert.deepEqual(
    validateConfig({ ...baseUiOnly, qwen: { apiKey: "sk-qwen-test" } }, "qwen-model-ui-lifecycle"),
    [],
  );
  assert.deepEqual(
    validateConfig(
      { ...baseUiOnly, minimax: { apiKey: "sk-minimax-test" } },
      "minimax-model-ui-lifecycle",
    ),
    [],
  );
});

test("chooseDiscoveredModel respects overrides, preferred flash lists, snapshots, disabled items, and low-cost fallback", () => {
  const choices = [
    { modelRef: "qwen/qwen-disabled", disabled: true },
    { modelRef: "qwen/qwen3.8-max", disabled: false },
    { modelRef: "qwen/qwen3.8-flash", disabled: false },
    { modelRef: "qwen/qwen3.6-flash", disabled: false },
  ];
  assert.equal(
    chooseDiscoveredModel(choices, "qwen", ["qwen3.8-flash", "qwen3.6-flash"]),
    "qwen/qwen3.8-flash",
  );
  assert.equal(
    chooseDiscoveredModel(choices, "qwen", ["qwen3.8-flash"], "qwen3.6-flash"),
    "qwen/qwen3.6-flash",
  );
  assert.equal(
    chooseDiscoveredModel(
      [
        { modelRef: "qwen/qwen3.8-max", disabled: false },
        { modelRef: "qwen/qwen3.8-flash-2026-10-01", disabled: false },
      ],
      "qwen",
      ["qwen3.8-flash"],
    ),
    "qwen/qwen3.8-flash-2026-10-01",
  );
  assert.equal(
    chooseDiscoveredModel(
      [
        { modelRef: "minimax/MiniMax-M3", disabled: false },
        { modelRef: "minimax/MiniMax-M3.1-Flash", disabled: false },
      ],
      "minimax",
      ["MiniMax-M3.1-Flash"],
    ),
    "minimax/MiniMax-M3.1-Flash",
  );
  assert.equal(
    chooseDiscoveredModel(
      [
        { modelRef: "qwen/qwen3.8-max", disabled: false },
        { modelRef: "qwen/qwen-turbo-latest", disabled: false },
      ],
      "qwen",
      ["qwen-not-listed"],
    ),
    "qwen/qwen-turbo-latest",
  );
  assert.equal(chooseDiscoveredModel([{ modelRef: "qwen/a", disabled: true }], "qwen"), null);
});

for (const [taskId, providerKey, expectedBaseUrl, sampleModelRef, defaultModelParams] of [
  [
    "qwen-model-ui-lifecycle",
    "qwen",
    "https://dashscope.aliyuncs.com/compatible-mode/v1",
    "qwen/qwen3.8-flash",
    {
      ok: true,
      live: true,
      canConfigureThinking: true,
      exposedThinkingLevels: ["off", "low", "medium", "xhigh"],
      thinkingDefault: "xhigh",
      contextMode: "budget",
      nativeContextWindow: 1_000_000,
      thinkingControlVisible: true,
      sameRowAsModelPicker: true,
      contextControlsHidden: true,
      thinkingRoundTripOk: true,
    },
  ],
  [
    "minimax-model-ui-lifecycle",
    "minimax",
    "https://api.minimaxi.com/anthropic",
    "minimax/MiniMax-M3.1-Flash",
    {
      ok: true,
      live: true,
      canConfigureThinking: true,
      exposedThinkingLevels: ["low", "medium", "high", "xhigh", "max"],
      thinkingDefault: "max",
      contextMode: "budget",
      nativeContextWindow: 1_000_000,
      thinkingControlVisible: true,
      sameRowAsModelPicker: true,
      contextControlsHidden: true,
      thinkingRoundTripOk: true,
    },
  ],
]) {
  test(`${taskId} verifier enforces full lifecycle, default model params, zero-error gate, and modal UX critical gate`, async () => {
    const expected = await loadExpected(taskId);
    const valid = {
      schema: 1,
      task: taskId,
      status: "COMPLETE",
      checkpoints: [
        { name: "isolated", at: 10, ok: true, language: "zh-CN", providerKey },
        { name: "initial-clean", at: 20, ok: true, hasProviderConfig: false },
        {
          name: "provider-form-opened",
          at: 30,
          ok: true,
          baseUrlValue: expectedBaseUrl,
          baseUrlDisabled: true,
          saveDisabledWhileEmpty: true,
        },
        {
          name: "provider-connected",
          at: 40,
          ok: true,
          hasProviderConfig: true,
          hasApiKey: true,
          baseUrl: expectedBaseUrl,
        },
        {
          name: "default-model-selected",
          at: 50,
          ok: true,
          chosenModelRef: sampleModelRef,
          discoveredModelCount: 3,
          defaultModelParams,
        },
        {
          name: "cloud-chat-verified",
          at: 60,
          ok: true,
          chosenModelRef: sampleModelRef,
          sessionModelRef: sampleModelRef,
          turn1FinalState: "final",
          tokenMatched: true,
        },
        {
          name: "provider-removed",
          at: 70,
          ok: true,
          hasProviderConfig: false,
          primaryAfterRemove: null,
          wsStillConnected: true,
        },
        {
          name: "ux-audit",
          at: 80,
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
            stackedBackdropEvents: 0,
          },
          ux: { warnings: [] },
        },
        { name: "cleanup", at: 90, ok: true, forced: false },
      ],
    };

    assert.deepEqual(evaluateCloudModelLifecycle(valid, expected), {
      status: "PASS",
      reward: 1,
      uxWarnings: [],
    });

    const missingParams = structuredClone(valid);
    missingParams.checkpoints[4].defaultModelParams.live = false;
    assert.ok(
      evaluateCloudModelLifecycle(missingParams, expected).failures.includes(
        "default-model-params-proof",
      ),
    );

    const wrongCapabilities = structuredClone(valid);
    wrongCapabilities.checkpoints[4].defaultModelParams.exposedThinkingLevels =
      providerKey === "qwen" ? ["off", "low"] : ["off", "low", "high"];
    assert.ok(
      evaluateCloudModelLifecycle(wrongCapabilities, expected).failures.includes(
        providerKey === "qwen" ? "qwen-xhigh-capability-proof" : "minimax-m31-capability-proof",
      ),
    );

    const withUiError = structuredClone(valid);
    withUiError.checkpoints[7].errors.uiErrorCount = 1;
    assert.ok(
      evaluateCloudModelLifecycle(withUiError, expected).failures.includes("zero-error-gate"),
    );

    const wrongModelInChat = structuredClone(valid);
    wrongModelInChat.checkpoints[5].sessionModelRef = "github-copilot/gemini-4-neon";
    assert.ok(
      evaluateCloudModelLifecycle(wrongModelInChat, expected).failures.includes(
        "cloud-model-chat-proof",
      ),
    );

    const leftoverPrimary = structuredClone(valid);
    leftoverPrimary.checkpoints[6].primaryAfterRemove = sampleModelRef;
    assert.ok(
      evaluateCloudModelLifecycle(leftoverPrimary, expected).failures.includes(
        "provider-remove-proof",
      ),
    );
  });
}
