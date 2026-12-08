export interface ThinkingLevelOption {
  id: string;
  label: string;
}

export interface ContextWindowOption {
  tokens: number;
  label: string;
  recommended?: boolean;
  disabled?: boolean;
  disabledReason?: "memory" | "gpu-memory";
}

export interface DefaultModelCapabilities {
  modelRef: string;
  providerKey: string;
  modelId: string;
  /** Available thinking/reasoning levels for this model, excluding harness-only "ultra". */
  thinkingLevels: ThinkingLevelOption[];
  /** Provider/model built-in default thinking level when user leaves it unset. */
  thinkingDefault: string | null;
  /** Persisted user override from agents.defaults.models[ref].params.thinking, or null for model default. */
  configuredThinking: string | null;
  /** Whether the user can configure thinking default in Settings. */
  canConfigureThinking: boolean;
  /** Native context window capacity in tokens (e.g. 1000000, 400000, 65536), or null if unknown. */
  nativeContextWindow: number | null;
  /** Effective runtime input token cap reported by Gateway (e.g. 922000 for GPT-5.6), or null. */
  effectiveContextTokens: number | null;
  /** Persisted user context limit (contextTokens for cloud/custom, params.contextSize for llama-cpp), or null for auto/default. */
  configuredContextTokens: number | null;
  /**
   * Editing mode for context window in Settings:
   * - "budget": cloud/custom providers via models.providers.<p>.models[].contextTokens
   * - "local-size": local llama-cpp models via params.contextSize + contextWindow + contextTokens
   * - "readonly": auth-managed built-in providers (e.g. github-copilot) without a local provider block
   */
  contextMode: "budget" | "local-size" | "readonly";
  /** Preset context options filtered by native capacity (cloud) or hardware memory (local). */
  contextOptions: ContextWindowOption[];
  /** True for local llama-cpp models where changing context size applies on next local server reload. */
  requiresLocalReload: boolean;
  /** True when metadata came from live Gateway models.list; false when Gateway was offline or fallback was used. */
  live: boolean;
}
