import { describe, expect, it } from "vitest";
import {
  ensureEnabledPluginsAllowed,
  ensureGitHubCopilotProviderPlugin,
  ensureSelectedModelProviderPlugins,
} from "./model-provider-plugins";

describe("ensureSelectedModelProviderPlugins", () => {
  it.each([
    { defaults: { model: "github-copilot/gpt-6.1-sol" } },
    { defaults: { model: { primary: "github-copilot/gpt-6.1-sol" } } },
    {
      defaults: {
        model: { primary: "qwen/qwen3.7-plus", fallbacks: ["github-copilot/gpt-6.1-sol"] },
      },
    },
    { list: [{ id: "main", model: "github-copilot/gpt-6.1-sol" }] },
    { entries: { main: { model: { primary: "github-copilot/gpt-6.1-sol" } } } },
  ])(
    "prepares Copilot for configured default, fallback, and agent model references: %j",
    (agents) => {
      const config = { agents };

      expect(ensureSelectedModelProviderPlugins(config)).toBe(true);
      expect(config).toMatchObject({
        plugins: {
          entries: { "github-copilot": { enabled: true } },
        },
      });
      expect(ensureSelectedModelProviderPlugins(config)).toBe(false);
    },
  );

  it("enables the bundled GitHub Copilot plugin for a selected Copilot model", () => {
    const config = {
      agents: { defaults: { model: { primary: "github-copilot/gpt-5.4" } } },
      plugins: {
        allow: ["memory-core"],
        deny: ["github-copilot", "other-plugin"],
        entries: { "other-plugin": { enabled: true } },
      },
    };

    expect(ensureSelectedModelProviderPlugins(config)).toBe(true);
    expect(config.plugins).toEqual({
      allow: ["memory-core", "github-copilot"],
      deny: ["other-plugin"],
      entries: {
        "other-plugin": { enabled: true },
        "github-copilot": { enabled: true },
      },
    });
    expect(ensureSelectedModelProviderPlugins(config)).toBe(false);
  });

  it("enables the bundled MiniMax plugin when a MiniMax model or provider is configured", () => {
    const config = {
      models: { providers: { minimax: { baseUrl: "https://api.minimaxi.com/anthropic" } } },
      agents: { defaults: { model: { primary: "minimax/MiniMax-M3" } } },
      plugins: { allow: ["openclaw-weixin"] },
    };

    expect(ensureSelectedModelProviderPlugins(config)).toBe(true);
    expect(config.plugins).toEqual({
      allow: ["openclaw-weixin", "minimax"],
      entries: { minimax: { enabled: true } },
    });
    expect(ensureSelectedModelProviderPlugins(config)).toBe(false);
  });

  it("does not change plugins for models that do not need one", () => {
    const config = {
      agents: { defaults: { model: "qwen/qwen3.7-plus" } },
    };

    expect(ensureSelectedModelProviderPlugins(config)).toBe(false);
    expect(config).not.toHaveProperty("plugins");
  });

  it("can explicitly prepare Copilot before it becomes the selected model", () => {
    const config = { agents: { defaults: { model: "qwen/qwen3.7-plus" } } };
    expect(ensureGitHubCopilotProviderPlugin(config)).toBe(true);
    expect(config).toMatchObject({
      plugins: {
        entries: { "github-copilot": { enabled: true } },
      },
    });
  });

  it("preserves an unrestricted empty allowlist when enabling a model provider", () => {
    const config = { plugins: { allow: [] as string[] } };
    expect(ensureGitHubCopilotProviderPlugin(config)).toBe(true);
    expect(config.plugins.allow).toEqual([]);
  });
});

describe("ensureEnabledPluginsAllowed", () => {
  it.each([
    { entries: { weixin: { enabled: true } } },
    { allow: [], entries: { weixin: { enabled: true } } },
  ])("does not turn an unrestricted plugin policy into an allowlist: %j", (plugins) => {
    const config = { plugins };
    const expected = structuredClone(plugins);
    expect(ensureEnabledPluginsAllowed(config)).toBe(false);
    expect(config.plugins).toEqual(expected);
  });

  it("keeps explicitly enabled plugins in an existing restrictive allowlist", () => {
    const config = {
      plugins: {
        allow: ["existing"],
        entries: { enabled: { enabled: true }, disabled: { enabled: false } },
      },
    };
    expect(ensureEnabledPluginsAllowed(config)).toBe(true);
    expect(config.plugins.allow).toEqual(["existing", "enabled"]);
    expect(ensureEnabledPluginsAllowed(config)).toBe(false);
  });
});
