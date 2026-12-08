import { describe, expect, it, vi } from "vitest";
import {
  buildLocalContextOptions,
  formatContextTokensLabel,
  resolveDefaultModelCapabilities,
} from "./default-model-params";
import type { LocalModelHardware } from "./local-model-types";

const GIB = 1024 ** 3;

function makeDeps(options: {
  config: Record<string, unknown>;
  gatewayModels?: Array<Record<string, unknown>>;
  connected?: boolean;
  hardware?: LocalModelHardware | null;
}) {
  const gateway =
    options.connected === false
      ? null
      : {
          connected: true,
          methods: ["models.list"],
          request: vi.fn().mockResolvedValue({ models: options.gatewayModels ?? [] }),
        };
  return {
    gateway: () => gateway,
    readConfig: () => options.config,
    readHardware: vi.fn().mockResolvedValue(options.hardware ?? null),
  };
}

describe("resolveDefaultModelCapabilities", () => {
  it("exposes xhigh thinking ladder and 1M context budget options for qwen3.8-max", async () => {
    const deps = makeDeps({
      config: {
        agents: {
          defaults: {
            model: { primary: "qwen/qwen3.8-max" },
            models: { "qwen/qwen3.8-max": { params: { thinking: "xhigh" } } },
          },
        },
        models: {
          providers: {
            qwen: {
              baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
              api: "openai-completions",
              models: [{ id: "qwen3.8-max", name: "qwen3.8-max", contextTokens: 262_144 }],
            },
          },
        },
      },
      gatewayModels: [
        {
          provider: "qwen",
          id: "qwen3.8-max",
          contextWindow: 1_000_000,
          contextTokens: 262_144,
          thinkingDefault: "xhigh",
          thinkingLevels: [
            { id: "off", label: "off" },
            { id: "low", label: "low" },
            { id: "medium", label: "medium" },
            { id: "xhigh", label: "xhigh" },
            { id: "ultra", label: "ultra" },
          ],
        },
      ],
    });

    const result = await resolveDefaultModelCapabilities(deps);
    expect(result).toMatchObject({
      modelRef: "qwen/qwen3.8-max",
      thinkingLevels: [
        { id: "off", label: "off" },
        { id: "low", label: "low" },
        { id: "medium", label: "medium" },
        { id: "xhigh", label: "xhigh" },
      ],
      thinkingDefault: "xhigh",
      configuredThinking: "xhigh",
      canConfigureThinking: true,
      nativeContextWindow: 1_000_000,
      configuredContextTokens: 262_144,
      contextMode: "budget",
      requiresLocalReload: false,
      live: true,
    });
    expect(result?.contextOptions.map((item) => item.tokens)).toEqual([
      32_768, 65_536, 131_072, 262_144, 524_288,
    ]);
  });

  it("collapses generic 5-level thinking ladder to off/on for binary-thinking Qwen models like qwen3.7-plus", async () => {
    const deps = makeDeps({
      config: {
        agents: {
          defaults: {
            model: { primary: "qwen/qwen3.7-plus" },
            models: { "qwen/qwen3.7-plus": { params: { thinking: "high" } } },
          },
        },
        models: {
          providers: {
            qwen: {
              baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
              api: "openai-completions",
              models: [{ id: "qwen3.7-plus", name: "qwen3.7-plus" }],
            },
          },
        },
      },
      gatewayModels: [
        {
          provider: "qwen",
          id: "qwen3.7-plus",
          contextWindow: 1_000_000,
          thinkingDefault: "medium",
          thinkingLevels: [
            { id: "off", label: "off" },
            { id: "minimal", label: "minimal" },
            { id: "low", label: "low" },
            { id: "medium", label: "medium" },
            { id: "high", label: "high" },
            { id: "ultra", label: "ultra" },
          ],
        },
      ],
    });

    const result = await resolveDefaultModelCapabilities(deps);
    expect(result?.thinkingLevels).toEqual([
      { id: "off", label: "off" },
      { id: "low", label: "on" },
    ]);
    expect(result?.thinkingDefault).toBe("low");
    expect(result?.configuredThinking).toBe("low");
  });

  it("preserves MiniMax M3 (off/adaptive) and M3.1-Flash (low..max without off) profiles", async () => {
    const m3Deps = makeDeps({
      config: {
        agents: { defaults: { model: { primary: "minimax/MiniMax-M3" } } },
        models: {
          providers: {
            minimax: {
              baseUrl: "https://api.minimaxi.com/anthropic",
              api: "anthropic-messages",
              models: [{ id: "MiniMax-M3", name: "MiniMax-M3" }],
            },
          },
        },
      },
      gatewayModels: [
        {
          provider: "minimax",
          id: "MiniMax-M3",
          contextWindow: 1_000_000,
          thinkingDefault: "adaptive",
          thinkingLevels: [
            { id: "off", label: "off" },
            { id: "adaptive", label: "adaptive" },
            { id: "ultra", label: "ultra" },
          ],
        },
      ],
    });
    const m3 = await resolveDefaultModelCapabilities(m3Deps);
    expect(m3?.thinkingLevels).toEqual([
      { id: "off", label: "off" },
      { id: "adaptive", label: "adaptive" },
    ]);
    expect(m3?.thinkingDefault).toBe("adaptive");
    expect(m3?.contextMode).toBe("budget");

    const m31Deps = makeDeps({
      config: {
        agents: { defaults: { model: { primary: "minimax/MiniMax-M3.1-Flash" } } },
        models: {
          providers: {
            minimax: {
              baseUrl: "https://api.minimaxi.com/anthropic",
              api: "anthropic-messages",
              models: [{ id: "MiniMax-M3.1-Flash", name: "MiniMax-M3.1-Flash" }],
            },
          },
        },
      },
      gatewayModels: [
        {
          provider: "minimax",
          id: "MiniMax-M3.1-Flash",
          contextWindow: 1_000_000,
          thinkingDefault: "max",
          thinkingLevels: [
            { id: "low", label: "low" },
            { id: "medium", label: "medium" },
            { id: "high", label: "high" },
            { id: "xhigh", label: "xhigh" },
            { id: "max", label: "max" },
          ],
        },
      ],
    });
    const m31 = await resolveDefaultModelCapabilities(m31Deps);
    expect(m31?.thinkingLevels.map((level) => level.id)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(m31?.thinkingDefault).toBe("max");
  });

  it("keeps GitHub Copilot context readonly while supporting thinking defaults and hiding non-thinking models", async () => {
    const gptDeps = makeDeps({
      config: {
        agents: {
          defaults: {
            model: { primary: "github-copilot/gpt-5.6-sol" },
            models: { "github-copilot/gpt-5.6-sol": { params: { thinking: "xhigh" } } },
          },
        },
      },
      gatewayModels: [
        {
          provider: "github-copilot",
          id: "gpt-5.6-sol",
          contextWindow: 1_050_000,
          contextTokens: 922_000,
          thinkingDefault: "medium",
          thinkingLevels: [
            { id: "off", label: "off" },
            { id: "low", label: "low" },
            { id: "medium", label: "medium" },
            { id: "high", label: "high" },
            { id: "xhigh", label: "xhigh" },
            { id: "max", label: "max" },
          ],
        },
      ],
    });
    const gpt = await resolveDefaultModelCapabilities(gptDeps);
    expect(gpt).toMatchObject({
      contextMode: "readonly",
      nativeContextWindow: 1_050_000,
      effectiveContextTokens: 922_000,
      configuredThinking: "xhigh",
      canConfigureThinking: true,
    });
    expect(gpt?.contextOptions).toEqual([]);

    const haikuDeps = makeDeps({
      config: { agents: { defaults: { model: { primary: "github-copilot/claude-haiku-4.5" } } } },
      gatewayModels: [
        {
          provider: "github-copilot",
          id: "claude-haiku-4.5",
          contextWindow: 200_000,
          thinkingDefault: "off",
          thinkingLevels: [{ id: "off", label: "off" }],
        },
      ],
    });
    const haiku = await resolveDefaultModelCapabilities(haikuDeps);
    expect(haiku?.canConfigureThinking).toBe(false);
    expect(haiku?.thinkingLevels).toEqual([]);
  });

  it("guards 128K local context on constrained hardware and exposes reload notice", async () => {
    const hardware: LocalModelHardware = {
      cpu: "Test CPU",
      totalMemoryBytes: 8 * GIB,
      availableMemoryBytes: 5 * GIB,
      accelerator: "cpu",
      gpus: [],
    };
    const deps = makeDeps({
      config: {
        agents: { defaults: { model: { primary: "llama-cpp/qwen3.5-4b-q4_k_m" } } },
        models: {
          providers: {
            "llama-cpp": {
              localService: { ownership: "official" },
              models: [
                {
                  id: "qwen3.5-4b-q4_k_m",
                  name: "Qwen3.5 4B Q4_K_M",
                  contextWindow: 65_536,
                  contextTokens: 65_536,
                  params: { contextSize: 65_536 },
                },
              ],
            },
          },
        },
      },
      connected: false,
      hardware,
    });

    const local = await resolveDefaultModelCapabilities(deps);
    expect(local?.contextMode).toBe("local-size");
    expect(local?.requiresLocalReload).toBe(true);
    expect(local?.configuredContextTokens).toBe(65_536);
    expect(local?.canConfigureThinking).toBe(true);
    const opt128 = local?.contextOptions.find((o) => o.tokens === 131_072);
    expect(opt128?.disabled).toBe(true);
    expect(opt128?.disabledReason).toBe("memory");
    const recommended = local?.contextOptions.find((o) => o.recommended);
    expect(recommended?.tokens).toBe(32_768);
  });

  it("allows 128K local context on high-memory CUDA hardware and formats labels cleanly", () => {
    const hardware: LocalModelHardware = {
      cpu: "Workstation",
      totalMemoryBytes: 64 * GIB,
      availableMemoryBytes: 48 * GIB,
      accelerator: "cuda",
      gpus: [{ name: "RTX 4090", totalMemoryBytes: 24 * GIB, availableMemoryBytes: 22 * GIB }],
    };
    const options = buildLocalContextOptions("llama-cpp/qwen3.5-4b-q4_k_m", 65_536, hardware);
    expect(options.find((o) => o.tokens === 131_072)?.disabled).toBeUndefined();
    expect(options.find((o) => o.tokens === 65_536)?.recommended).toBe(true);
    expect(formatContextTokensLabel(1_000_000)).toBe("1M");
    expect(formatContextTokensLabel(131_072)).toBe("128K");
    expect(formatContextTokensLabel(400_000)).toBe("400K");
  });
});
