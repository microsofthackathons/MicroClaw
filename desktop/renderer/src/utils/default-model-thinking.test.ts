import { describe, expect, it } from "vitest";
import { setLocale, t } from "@/i18n";
import {
  buildDefaultThinkingOptions,
  DEFAULT_THINKING_SENTINEL,
  formatThinkingLevelLabel,
} from "./default-model-thinking";

describe("default model thinking selector options", () => {
  it("formats zh-CN and en-US labels including binary on/off and xhigh/max/adaptive", () => {
    setLocale("zh-CN");
    expect(formatThinkingLevelLabel({ id: "off", label: "off" }, t)).toBe("关闭");
    expect(formatThinkingLevelLabel({ id: "low", label: "on" }, t)).toBe("开启");
    expect(formatThinkingLevelLabel({ id: "low", label: "low" }, t)).toBe("低");
    expect(formatThinkingLevelLabel({ id: "medium", label: "medium" }, t)).toBe("中");
    expect(formatThinkingLevelLabel({ id: "high", label: "high" }, t)).toBe("高");
    expect(formatThinkingLevelLabel({ id: "xhigh", label: "xhigh" }, t)).toBe("超高");
    expect(formatThinkingLevelLabel({ id: "max", label: "max" }, t)).toBe("最高");
    expect(formatThinkingLevelLabel({ id: "adaptive", label: "adaptive" }, t)).toBe("自适应");

    setLocale("en-US");
    expect(formatThinkingLevelLabel({ id: "low", label: "on" }, t)).toBe("On");
    expect(formatThinkingLevelLabel({ id: "xhigh", label: "xhigh" }, t)).toBe("XHigh");
    expect(formatThinkingLevelLabel({ id: "max", label: "max" }, t)).toBe("Max");
  });

  it("annotates Default with the model built-in level only when no user override is active", () => {
    setLocale("zh-CN");
    const qwenUnset = buildDefaultThinkingOptions(
      {
        canConfigureThinking: true,
        thinkingLevels: [
          { id: "off", label: "off" },
          { id: "low", label: "low" },
          { id: "medium", label: "medium" },
          { id: "xhigh", label: "xhigh" },
        ],
        thinkingDefault: "xhigh",
        configuredThinking: null,
      },
      t,
    );
    expect(qwenUnset).toEqual([
      { value: DEFAULT_THINKING_SENTINEL, label: "默认（超高）" },
      { value: "off", label: "关闭" },
      { value: "low", label: "低" },
      { value: "medium", label: "中" },
      { value: "xhigh", label: "超高" },
    ]);

    // Once overridden, Gateway's thinkingDefault echoes the override; do not label it "默认（低）".
    const qwenOverridden = buildDefaultThinkingOptions(
      {
        canConfigureThinking: true,
        thinkingLevels: [
          { id: "off", label: "off" },
          { id: "low", label: "low" },
          { id: "medium", label: "medium" },
          { id: "xhigh", label: "xhigh" },
        ],
        thinkingDefault: "low",
        configuredThinking: "low",
      },
      t,
    );
    expect(qwenOverridden[0]).toEqual({
      value: DEFAULT_THINKING_SENTINEL,
      label: "跟随模型默认",
    });
  });

  it("uses On/Off wording for collapsed binary local and Qwen models", () => {
    setLocale("zh-CN");
    const localOptions = buildDefaultThinkingOptions(
      {
        canConfigureThinking: true,
        thinkingLevels: [
          { id: "off", label: "off" },
          { id: "low", label: "on" },
        ],
        thinkingDefault: "low",
        configuredThinking: null,
      },
      t,
    );
    expect(localOptions).toEqual([
      { value: DEFAULT_THINKING_SENTINEL, label: "默认（开启）" },
      { value: "off", label: "关闭" },
      { value: "low", label: "开启" },
    ]);
  });

  it("returns empty options when thinking is unsupported and preserves unknown legacy overrides", () => {
    setLocale("en-US");
    expect(
      buildDefaultThinkingOptions(
        {
          canConfigureThinking: false,
          thinkingLevels: [],
          thinkingDefault: "off",
          configuredThinking: null,
        },
        t,
      ),
    ).toEqual([]);

    const minimaxWithLegacy = buildDefaultThinkingOptions(
      {
        canConfigureThinking: true,
        thinkingLevels: [
          { id: "low", label: "low" },
          { id: "max", label: "max" },
        ],
        thinkingDefault: "minimal",
        configuredThinking: "minimal",
      },
      t,
    );
    expect(minimaxWithLegacy).toEqual([
      { value: DEFAULT_THINKING_SENTINEL, label: "Model default" },
      { value: "low", label: "Low" },
      { value: "max", label: "Max" },
      { value: "minimal", label: "Minimal" },
    ]);
  });
});
