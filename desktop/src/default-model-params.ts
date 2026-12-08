import { LOCAL_MODEL_PRESETS } from "./local-model-catalog";
import type { LocalModelHardware } from "./local-model-types";
import { getPrimaryModel } from "./model-setup";
import type {
  ContextWindowOption,
  DefaultModelCapabilities,
  ThinkingLevelOption,
} from "./default-model-params-types";

type JsonObject = Record<string, unknown>;

const GIB = 1024 ** 3;
const DEFAULT_LOCAL_CONTEXT_SIZE = 65_536;
const CLOUD_CONTEXT_PRESETS = [32_768, 65_536, 131_072, 262_144, 524_288, 1_000_000] as const;
const LOCAL_CONTEXT_PRESETS = [16_384, 32_768, 65_536, 131_072] as const;
const GENERIC_FIVE_LEVEL_IDS = ["off", "minimal", "low", "medium", "high"] as const;
const KNOWN_THINKING_LEVELS = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "adaptive",
  "max",
]);

export interface DefaultModelCapabilitiesDependencies {
  gateway(): {
    connected: boolean;
    methods: readonly string[];
    request(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  } | null;
  readConfig(): unknown;
  readHardware(): Promise<LocalModelHardware | null>;
}

function asRecord(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : null;
}

export function formatContextTokensLabel(tokens: number): string {
  if (tokens >= 1_000_000 && tokens % 1_000_000 === 0) return `${tokens / 1_000_000}M`;
  if (tokens >= 1_048_576 && tokens % 1_048_576 === 0) return `${tokens / 1_048_576}M`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  if (tokens >= 1024 && tokens % 1024 === 0) return `${tokens / 1024}K`;
  if (tokens >= 1000 && tokens % 1000 === 0) return `${tokens / 1000}K`;
  return `${Math.round(tokens / 1000)}K`;
}

function parseModelRef(
  raw: unknown,
  config: JsonObject,
): {
  modelRef: string;
  providerKey: string;
  modelId: string;
} | null {
  const candidate =
    typeof raw === "string" && raw.trim() ? raw.trim() : (getPrimaryModel(config)?.trim() ?? "");
  if (!candidate) return null;
  const slash = candidate.indexOf("/");
  if (slash <= 0 || slash === candidate.length - 1) return null;
  const providerKey = candidate.slice(0, slash);
  const modelId = candidate.slice(slash + 1);
  return { modelRef: `${providerKey}/${modelId}`, providerKey, modelId };
}

function findConfiguredModelEntry(
  config: JsonObject,
  providerKey: string,
  modelId: string,
): { provider: JsonObject | null; model: JsonObject | null } {
  const providers = asRecord(asRecord(config.models).providers);
  if (!Object.hasOwn(providers, providerKey)) return { provider: null, model: null };
  const provider = asRecord(providers[providerKey]);
  const models = Array.isArray(provider.models) ? provider.models : [];
  const model =
    models
      .map(asRecord)
      .find(
        (entry) =>
          typeof entry.id === "string" && entry.id.trim().toLowerCase() === modelId.toLowerCase(),
      ) ?? null;
  return { provider, model };
}

function readConfiguredThinking(config: JsonObject, modelRef: string): string | null {
  const modelDefaults = asRecord(asRecord(asRecord(config.agents).defaults).models);
  const entry = asRecord(modelDefaults[modelRef]);
  const raw = asRecord(entry.params).thinking;
  if (raw === false || raw === "disabled") return "off";
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "none") return "off";
  return KNOWN_THINKING_LEVELS.has(normalized) ? normalized : null;
}

function parseGatewayThinkingLevels(raw: unknown): ThinkingLevelOption[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const levels: ThinkingLevelOption[] = [];
  for (const item of raw) {
    const entry = asRecord(item);
    const id = typeof entry.id === "string" ? entry.id.trim().toLowerCase() : "";
    if (!id || id === "ultra" || !KNOWN_THINKING_LEVELS.has(id) || seen.has(id)) continue;
    seen.add(id);
    const label = typeof entry.label === "string" && entry.label.trim() ? entry.label.trim() : id;
    levels.push({ id, label });
  }
  return levels;
}

function isGenericFiveLevelLadder(levels: ThinkingLevelOption[]): boolean {
  return (
    levels.length === GENERIC_FIVE_LEVEL_IDS.length &&
    GENERIC_FIVE_LEVEL_IDS.every((id, index) => levels[index]?.id === id)
  );
}

function collapseBinaryThinking(
  levels: ThinkingLevelOption[],
  thinkingDefault: string | null,
  configuredThinking: string | null,
): {
  levels: ThinkingLevelOption[];
  thinkingDefault: string | null;
  configuredThinking: string | null;
} {
  const binaryLevels: ThinkingLevelOption[] = [
    { id: "off", label: "off" },
    { id: "low", label: "on" },
  ];
  const normalizedDefault = thinkingDefault === "off" ? "off" : thinkingDefault ? "low" : "low";
  const normalizedConfigured =
    configuredThinking === null ? null : configuredThinking === "off" ? "off" : "low";
  return {
    levels: binaryLevels,
    thinkingDefault: normalizedDefault,
    configuredThinking: normalizedConfigured,
  };
}

function buildCloudContextOptions(
  nativeContextWindow: number | null,
  configuredContextTokens: number | null,
): ContextWindowOption[] {
  const candidates = new Set<number>();
  for (const preset of CLOUD_CONTEXT_PRESETS) {
    if (nativeContextWindow !== null) {
      if (preset < nativeContextWindow) candidates.add(preset);
    } else if (preset <= 262_144) {
      candidates.add(preset);
    }
  }
  if (
    configuredContextTokens !== null &&
    (nativeContextWindow === null || configuredContextTokens < nativeContextWindow)
  ) {
    candidates.add(configuredContextTokens);
  }
  return [...candidates]
    .sort((a, b) => a - b)
    .map((tokens) => ({ tokens, label: formatContextTokensLabel(tokens) }));
}

function estimateLocalContextMemoryGiB(baseMemoryGiB: number, contextTokens: number): number {
  if (contextTokens <= 16_384) return baseMemoryGiB * 0.75;
  if (contextTokens <= 32_768) return baseMemoryGiB * 0.88;
  if (contextTokens <= 65_536) return baseMemoryGiB;
  return baseMemoryGiB * 1.35 + 2;
}

export function buildLocalContextOptions(
  modelRef: string,
  configuredContextTokens: number | null,
  hardware: LocalModelHardware | null,
): ContextWindowOption[] {
  const preset = LOCAL_MODEL_PRESETS.find((entry) => entry.modelRef === modelRef);
  const candidates = new Set<number>(LOCAL_CONTEXT_PRESETS);
  if (configuredContextTokens !== null) candidates.add(configuredContextTokens);
  const sorted = [...candidates].sort((a, b) => a - b);

  const validHardware =
    hardware &&
    Number.isFinite(hardware.totalMemoryBytes) &&
    Number.isFinite(hardware.availableMemoryBytes) &&
    hardware.totalMemoryBytes > 0 &&
    hardware.availableMemoryBytes >= 0 &&
    hardware.availableMemoryBytes <= hardware.totalMemoryBytes
      ? hardware
      : null;

  const systemBudgetGiB = validHardware
    ? Math.max(
        0,
        validHardware.totalMemoryBytes - Math.max(2 * GIB, validHardware.totalMemoryBytes * 0.25),
      ) / GIB
    : null;
  const gpuBudgetGiB =
    validHardware && validHardware.accelerator === "cuda"
      ? Math.max(
          0,
          ...validHardware.gpus.map((gpu) =>
            Number.isFinite(gpu.totalMemoryBytes) && gpu.totalMemoryBytes > 0
              ? Math.max(0, gpu.totalMemoryBytes - Math.max(GIB, gpu.totalMemoryBytes * 0.1)) / GIB
              : 0,
          ),
        )
      : null;

  let recommendedTokens = DEFAULT_LOCAL_CONTEXT_SIZE;
  if (preset && validHardware && systemBudgetGiB !== null) {
    if (validHardware.accelerator === "cpu" && validHardware.totalMemoryBytes <= 16 * GIB) {
      recommendedTokens = 32_768;
    } else if (
      estimateLocalContextMemoryGiB(preset.memoryGiB, DEFAULT_LOCAL_CONTEXT_SIZE) > systemBudgetGiB
    ) {
      recommendedTokens = 32_768;
    }
    if (estimateLocalContextMemoryGiB(preset.memoryGiB, recommendedTokens) > systemBudgetGiB) {
      recommendedTokens = 16_384;
    }
  }

  return sorted.map((tokens) => {
    let disabled = false;
    let disabledReason: "memory" | "gpu-memory" | undefined;
    if (
      preset &&
      validHardware &&
      systemBudgetGiB !== null &&
      tokens > DEFAULT_LOCAL_CONTEXT_SIZE
    ) {
      const neededGiB = estimateLocalContextMemoryGiB(preset.memoryGiB, tokens);
      if (neededGiB > systemBudgetGiB) {
        disabled = true;
        disabledReason = "memory";
      } else if (gpuBudgetGiB !== null && neededGiB > gpuBudgetGiB) {
        disabled = true;
        disabledReason = "gpu-memory";
      }
    }
    // Always keep the user's currently configured value selectable so they aren't stuck.
    if (configuredContextTokens === tokens) {
      disabled = false;
      disabledReason = undefined;
    }
    return {
      tokens,
      label: formatContextTokensLabel(tokens),
      ...(tokens === recommendedTokens ? { recommended: true } : {}),
      ...(disabled ? { disabled: true, disabledReason } : {}),
    };
  });
}

function findGatewayCatalogModel(
  payload: unknown,
  providerKey: string,
  modelId: string,
): JsonObject | null {
  const models = asRecord(payload).models;
  if (!Array.isArray(models)) return null;
  const targetProvider = providerKey.toLowerCase();
  const targetId = modelId.toLowerCase();
  const targetRef = `${targetProvider}/${targetId}`;
  for (const raw of models) {
    const entry = asRecord(raw);
    const entryProvider =
      typeof entry.provider === "string" ? entry.provider.trim().toLowerCase() : "";
    const entryId = typeof entry.id === "string" ? entry.id.trim().toLowerCase() : "";
    if (entryProvider === targetProvider && (entryId === targetId || entryId === targetRef)) {
      return entry;
    }
  }
  return null;
}

export async function resolveDefaultModelCapabilities(
  deps: DefaultModelCapabilitiesDependencies,
  requestedModelRef?: unknown,
): Promise<DefaultModelCapabilities | null> {
  const config = asRecord(deps.readConfig());
  const parsed = parseModelRef(requestedModelRef, config);
  if (!parsed) return null;
  const { modelRef, providerKey, modelId } = parsed;
  const configuredThinkingRaw = readConfiguredThinking(config, modelRef);
  const { provider: configuredProvider, model: configuredModel } = findConfiguredModelEntry(
    config,
    providerKey,
    modelId,
  );

  let gatewayRow: JsonObject | null = null;
  let live = false;
  const gateway = deps.gateway();
  if (gateway?.connected && gateway.methods.includes("models.list")) {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const result = await gateway.request(
          "models.list",
          { agentId: "main", view: "all", preparedOnly: true },
          10_000,
        );
        gatewayRow = findGatewayCatalogModel(result, providerKey, modelId);
        live = gatewayRow !== null;
        break;
      } catch (error) {
        const retryable =
          error instanceof Error &&
          /UNAVAILABLE|starting|not ready/i.test(error.message) &&
          attempt < 3;
        if (!retryable) {
          gatewayRow = null;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 350));
      }
    }
  }

  let thinkingLevels = parseGatewayThinkingLevels(gatewayRow?.thinkingLevels);
  let thinkingDefault =
    typeof gatewayRow?.thinkingDefault === "string" &&
    KNOWN_THINKING_LEVELS.has(gatewayRow.thinkingDefault.trim().toLowerCase())
      ? gatewayRow.thinkingDefault.trim().toLowerCase()
      : null;
  let configuredThinking = configuredThinkingRaw;

  const isLocal = providerKey === "llama-cpp";
  const isCopilot = providerKey === "github-copilot";

  // Fallback when Gateway is disconnected or model row hasn't been discovered yet.
  if (!live) {
    if (isLocal) {
      thinkingLevels = [
        { id: "off", label: "off" },
        { id: "low", label: "on" },
      ];
      thinkingDefault = "low";
    } else if (configuredModel?.reasoning === true) {
      thinkingLevels = GENERIC_FIVE_LEVEL_IDS.map((id) => ({ id, label: id }));
      thinkingDefault = "low";
    }
  }

  // @openclaw/qwen-provider's stream hook sends enable_thinking (boolean) for non-3.8
  // reasoning models (e.g. qwen3.6/3.7) while OpenClaw core returns the generic 5-level ladder.
  // Collapse that ladder to an honest Off / On toggle so users are not misled into thinking
  // low/medium/high differ on binary-thinking Qwen models. Keep exact multi-level ladders
  // (e.g. qwen3.8-max/flash with off/low/medium/xhigh) intact.
  if (providerKey === "qwen" && isGenericFiveLevelLadder(thinkingLevels)) {
    const collapsed = collapseBinaryThinking(thinkingLevels, thinkingDefault, configuredThinking);
    thinkingLevels = collapsed.levels;
    thinkingDefault = collapsed.thinkingDefault;
    configuredThinking = collapsed.configuredThinking;
  }

  // Local llama.cpp models without explicit multi-level effort support map off/on via
  // chat_template_kwargs.enable_thinking.
  if (isLocal && isGenericFiveLevelLadder(thinkingLevels)) {
    const collapsed = collapseBinaryThinking(thinkingLevels, thinkingDefault, configuredThinking);
    thinkingLevels = collapsed.levels;
    thinkingDefault = collapsed.thinkingDefault;
    configuredThinking = collapsed.configuredThinking;
  }

  // If thinkingLevels has only "off" (non-reasoning model), hide thinking controls.
  const canConfigureThinking = thinkingLevels.length > 1;
  if (!canConfigureThinking) {
    thinkingLevels = [];
  } else if (
    configuredThinking !== null &&
    !thinkingLevels.some((level) => level.id === configuredThinking)
  ) {
    // Keep the user's persisted override visible if it's still valid in config, otherwise drop.
    if (configuredThinking === "high" && thinkingLevels.some((level) => level.id === "xhigh")) {
      configuredThinking = "xhigh";
    }
  }

  const localPreset = isLocal
    ? LOCAL_MODEL_PRESETS.find((entry) => entry.modelRef === modelRef)
    : undefined;

  const nativeContextWindow =
    positiveInteger(gatewayRow?.contextWindow) ??
    positiveInteger(configuredModel?.contextWindow) ??
    (localPreset ? DEFAULT_LOCAL_CONTEXT_SIZE : null);

  const effectiveContextTokens =
    positiveInteger(gatewayRow?.contextTokens) ??
    positiveInteger(configuredModel?.contextTokens) ??
    nativeContextWindow;

  const contextMode: DefaultModelCapabilities["contextMode"] = isLocal
    ? "local-size"
    : isCopilot || !configuredProvider
      ? "readonly"
      : "budget";

  const configuredContextTokens = isLocal
    ? (positiveInteger(asRecord(configuredModel?.params).contextSize) ??
      positiveInteger(configuredModel?.contextTokens) ??
      positiveInteger(configuredModel?.contextWindow) ??
      DEFAULT_LOCAL_CONTEXT_SIZE)
    : positiveInteger(configuredModel?.contextTokens);

  let contextOptions: ContextWindowOption[] = [];
  if (contextMode === "local-size") {
    const hardware = await deps.readHardware().catch(() => null);
    contextOptions = buildLocalContextOptions(modelRef, configuredContextTokens, hardware);
  } else if (contextMode === "budget") {
    contextOptions = buildCloudContextOptions(nativeContextWindow, configuredContextTokens);
  }

  return {
    modelRef,
    providerKey,
    modelId,
    thinkingLevels,
    thinkingDefault,
    configuredThinking,
    canConfigureThinking,
    nativeContextWindow,
    effectiveContextTokens,
    configuredContextTokens,
    contextMode,
    contextOptions,
    requiresLocalReload: isLocal,
    live,
  };
}
