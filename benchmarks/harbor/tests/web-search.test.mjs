import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { benchRoot, validateConfig } from "../runtime/config.mjs";
import { credentialPaths } from "../runtime/credentials.mjs";
import { analyzeWebSearchResults } from "../runtime/web-search-desktop.mjs";
import { evaluateWebSearchLifecycle } from "../runtime/web-search-verifier.mjs";

const loadExpected = async (taskId) =>
  JSON.parse(
    await fs.readFile(path.join(benchRoot, "tasks", taskId, "tests/expected.json"), "utf8"),
  );

test("web search tasks register protected credential paths and enforce model + provider key validation", () => {
  assert.ok(credentialPaths.includes("brave.apiKey"));
  assert.ok(credentialPaths.includes("tavily.apiKey"));

  const baseModel = {
    schema: 1,
    appPath: "C:\\MicroClawDesktop.exe",
    model: {
      provider: "openai-compatible",
      baseUrl: "http://localhost:1234/v1",
      id: "gpt-test",
      apiKey: "sk-test",
    },
  };

  assert.deepEqual(validateConfig(baseModel, "web-search-parallel-ui-lifecycle"), []);
  assert.deepEqual(validateConfig(baseModel, "web-search-brave-ui-lifecycle"), ["brave.apiKey"]);
  assert.deepEqual(validateConfig(baseModel, "web-search-tavily-ui-lifecycle"), ["tavily.apiKey"]);

  assert.deepEqual(
    validateConfig(
      { ...baseModel, brave: { apiKey: "BSA-synthetic-key" } },
      "web-search-brave-ui-lifecycle",
    ),
    [],
  );
  assert.deepEqual(
    validateConfig(
      { ...baseModel, tavily: { apiKey: "tvly-synthetic-key" } },
      "web-search-tavily-ui-lifecycle",
    ),
    [],
  );

  const uiOnly = { schema: 1, uiOnly: true, appPath: "C:\\MicroClawDesktop.exe" };
  assert.ok(
    validateConfig(uiOnly, "web-search-parallel-ui-lifecycle").includes("model.inference-required"),
  );
});

test("analyzeWebSearchResults verifies grounded URLs, provider identity, and rejects tool errors", () => {
  const payload = JSON.stringify({
    provider: "parallel",
    results: [
      {
        title: "OpenClaw Repository",
        url: "https://github.com/openclaw/openclaw",
        snippet: "Open source agent framework",
      },
    ],
  });
  const okNormalized = {
    results: [
      {
        toolName: "web_search",
        isError: false,
        content: [
          {
            type: "text",
            text: `<<<EXTERNAL_UNTRUSTED_CONTENT id="1">>>\nSource: Web Search\n---\n${payload}\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="1">>>`,
          },
        ],
      },
    ],
  };

  const pass = analyzeWebSearchResults(
    okNormalized,
    "找到了 OpenClaw 仓库：https://github.com/openclaw/openclaw",
    "parallel",
  );
  assert.equal(pass.successfulResultCount, 1);
  assert.equal(pass.errorResultCount, 0);
  assert.equal(pass.providerMatches, true);
  assert.equal(pass.groundedHostMatched, true);

  const innerWrappedJson = JSON.stringify({
    provider: "brave",
    results: [
      {
        title:
          '<<<EXTERNAL_UNTRUSTED_CONTENT id="ab12">>>\nSource: Web Search\n---\nOpenClaw\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="ab12">>>',
        url: "https://github.com/openclaw/openclaw",
      },
    ],
  });
  const innerWrapped = analyzeWebSearchResults(
    {
      results: [
        {
          toolName: "web_search",
          isError: false,
          content: [{ type: "text", text: innerWrappedJson }],
        },
      ],
    },
    "OpenClaw: https://github.com/openclaw/openclaw",
    "brave",
  );
  assert.equal(innerWrapped.providerMatches, true);
  assert.deepEqual(innerWrapped.observedProviders, ["brave"]);
  assert.equal(innerWrapped.groundedHostMatched, true);

  const ungrounded = analyzeWebSearchResults(okNormalized, "这是一个与链接无关的回复", "parallel");
  assert.equal(ungrounded.groundedHostMatched, false);

  const wrongProvider = analyzeWebSearchResults(
    okNormalized,
    "https://github.com/openclaw/openclaw",
    "brave",
  );
  assert.equal(wrongProvider.providerMatches, false);

  const errored = analyzeWebSearchResults(
    {
      results: [
        {
          toolName: "web_search",
          isError: false,
          content: [{ type: "text", text: JSON.stringify({ error: "missing_api_key" }) }],
        },
      ],
    },
    "搜索失败",
    "brave",
  );
  assert.equal(errored.successfulResultCount, 0);
  assert.equal(errored.errorResultCount, 1);
});

for (const [taskId, providerId, pluginId, requiresKey] of [
  ["web-search-parallel-ui-lifecycle", "parallel-free", "parallel", false],
  ["web-search-brave-ui-lifecycle", "brave", "brave", true],
  ["web-search-tavily-ui-lifecycle", "tavily", "tavily", true],
]) {
  test(`${taskId} verifier enforces lifecycle, real web_search proof, persistence, and zero-error gate`, async () => {
    const expected = await loadExpected(taskId);
    const valid = {
      schema: 1,
      task: taskId,
      status: "COMPLETE",
      checkpoints: [
        { name: "isolated", at: 10, ok: true, language: "zh-CN", providerId, pluginId },
        {
          name: "initial-clean",
          at: 20,
          ok: true,
          providerId,
          enableBtnVisible: true,
          diskProviderBefore: null,
          pluginEnabledBefore: false,
        },
        {
          name: "provider-configured",
          at: 30,
          ok: true,
          providerId,
          pluginId,
          provider: providerId,
          enabled: true,
          pluginEnabledInConfig: true,
          inPluginAllow: true,
          hasApiKey: requiresKey,
        },
        {
          name: "search-chat-verified",
          at: 40,
          ok: true,
          providerId,
          pluginId,
          finalState: "final",
          routingVerified: true,
          businessToolNames: ["web_search"],
          successfulResultCount: 1,
          errorResultCount: 0,
          providerMatches: true,
          groundedHostMatched: true,
        },
        {
          name: "persistence-verified",
          at: 50,
          ok: true,
          providerId,
          notConfiguredVisible: false,
          enableVisibleAfterReturn: false,
          wsStillConnected: true,
          diskProviderAfter: providerId,
          pluginEnabledAfter: true,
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

    assert.deepEqual(evaluateWebSearchLifecycle(valid, expected), {
      status: "PASS",
      reward: 1,
      uxWarnings: [],
    });

    const withUiError = structuredClone(valid);
    withUiError.checkpoints[5].errors.uiErrorCount = 1;
    assert.ok(
      evaluateWebSearchLifecycle(withUiError, expected).failures.includes("zero-error-gate"),
    );

    const noSearchTool = structuredClone(valid);
    noSearchTool.checkpoints[3].businessToolNames = [];
    assert.ok(
      evaluateWebSearchLifecycle(noSearchTool, expected).failures.includes("web-search-chat-proof"),
    );

    const wrongDiskProvider = structuredClone(valid);
    wrongDiskProvider.checkpoints[4].diskProviderAfter = "other";
    assert.ok(
      evaluateWebSearchLifecycle(wrongDiskProvider, expected).failures.includes(
        "persistence-proof",
      ),
    );

    if (requiresKey) {
      const missingKey = structuredClone(valid);
      missingKey.checkpoints[2].hasApiKey = false;
      assert.ok(
        evaluateWebSearchLifecycle(missingKey, expected).failures.includes(
          "provider-configure-proof",
        ),
      );
    }
  });
}
