import type {
  DefaultModelCapabilities,
  ThinkingLevelOption,
} from "../../../src/default-model-params-types";

export const DEFAULT_THINKING_SENTINEL = "__default__";

export interface DefaultThinkingSelectOption {
  value: string;
  label: string;
}

const THINKING_LABEL_KEYS: Record<string, string> = {
  off: "modelManager.thinkingOption.off",
  on: "modelManager.thinkingOption.on",
  minimal: "modelManager.thinkingOption.minimal",
  low: "modelManager.thinkingOption.low",
  medium: "modelManager.thinkingOption.medium",
  high: "modelManager.thinkingOption.high",
  xhigh: "modelManager.thinkingOption.xhigh",
  max: "modelManager.thinkingOption.max",
  adaptive: "modelManager.thinkingOption.adaptive",
};

export function formatThinkingLevelLabel(
  level: Pick<ThinkingLevelOption, "id" | "label">,
  translate: (key: string, params?: Record<string, string | number>) => string,
): string {
  const normalizedLabel = level.label.trim().toLowerCase();
  const normalizedId = level.id.trim().toLowerCase();
  const lookupKey = normalizedLabel === "on" ? "on" : normalizedId;
  const i18nKey = THINKING_LABEL_KEYS[lookupKey];
  return i18nKey ? translate(i18nKey) : level.label || level.id;
}

export function buildDefaultThinkingOptions(
  capabilities: Pick<
    DefaultModelCapabilities,
    "canConfigureThinking" | "thinkingLevels" | "thinkingDefault" | "configuredThinking"
  > | null,
  translate: (key: string, params?: Record<string, string | number>) => string,
): DefaultThinkingSelectOption[] {
  if (!capabilities?.canConfigureThinking || capabilities.thinkingLevels.length <= 1) {
    return [];
  }

  // Gateway models.list returns the effective default (including any configured override).
  // Only annotate the "Default (...)" option with thinkingDefault when no user override is active.
  const defaultMatch =
    capabilities.configuredThinking === null && capabilities.thinkingDefault
      ? (capabilities.thinkingLevels.find((level) => level.id === capabilities.thinkingDefault) ?? {
          id: capabilities.thinkingDefault,
          label: capabilities.thinkingDefault,
        })
      : null;

  const defaultOptionLabel = defaultMatch
    ? translate("modelManager.thinkingDefaultWithValue", {
        level: formatThinkingLevelLabel(defaultMatch, translate),
      })
    : capabilities.configuredThinking !== null
      ? translate("modelManager.thinkingFollowDefault")
      : translate("modelManager.thinkingDefault");

  const options: DefaultThinkingSelectOption[] = [
    { value: DEFAULT_THINKING_SENTINEL, label: defaultOptionLabel },
  ];
  for (const level of capabilities.thinkingLevels) {
    options.push({
      value: level.id,
      label: formatThinkingLevelLabel(level, translate),
    });
  }

  if (
    capabilities.configuredThinking !== null &&
    !capabilities.thinkingLevels.some((level) => level.id === capabilities.configuredThinking)
  ) {
    options.push({
      value: capabilities.configuredThinking,
      label: formatThinkingLevelLabel(
        { id: capabilities.configuredThinking, label: capabilities.configuredThinking },
        translate,
      ),
    });
  }

  return options;
}
