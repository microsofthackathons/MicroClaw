export { removeProviderConnectionConfig } from "../../../src/provider-connection-config";

export type ModelApiFormat = "openai-chat" | "openai-responses" | "anthropic";
export type ModelInputCapability = "text" | "image";
export type ModelReasoningEffort =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "adaptive"
  | "max";

export interface ModelProviderConnectionInput {
  providerKey: string;
  baseUrl: string;
  apiKey: string;
  apiFormat: ModelApiFormat;
}

export interface ModelProviderInput extends ModelProviderConnectionInput {
  modelName: string;
  input?: ModelInputCapability[];
}

export interface ModelProviderUpdate extends ModelProviderInput {
  originalModelName: string;
  displayName: string;
  reasoningEffort: ModelReasoningEffort;
}

export type ModelProviderValidationError =
  | "providerKeyRequired"
  | "invalidProviderKey"
  | "modelNameRequired"
  | "baseUrlRequired"
  | "invalidBaseUrl"
  | "apiKeyRequired"
  | "invalidCredentialReference";

type JsonObject = Record<string, unknown>;

const PROVIDER_KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const CREDENTIAL_REFERENCE_PATTERN = /^\$\{([A-Z][A-Z0-9_]*)\}$/;

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asJsonObject(value: unknown): JsonObject {
  return isJsonObject(value) ? value : {};
}

function getPrimaryModel(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  const selector = asJsonObject(value);
  return typeof selector.primary === "string" ? selector.primary : undefined;
}

export function getDefaultAgentModelOverride(
  config: unknown,
): { agentId: string; modelRef: string } | null {
  const agents = asJsonObject(asJsonObject(config).agents);
  const entries = Array.isArray(agents.list) ? agents.list.filter(isJsonObject) : [];
  const defaultAgent = entries.find((agent) => agent.default === true) ?? entries[0];
  const modelRef = getPrimaryModel(defaultAgent?.model);
  if (typeof defaultAgent?.id !== "string" || !modelRef?.trim()) return null;
  return { agentId: defaultAgent.id, modelRef };
}

function replacePrimaryModel(value: unknown, modelRef?: string): unknown {
  if (typeof value === "string") return modelRef;
  const selector = { ...asJsonObject(value) };
  if (modelRef) selector.primary = modelRef;
  else delete selector.primary;
  return Object.keys(selector).length > 0 ? selector : undefined;
}

export function getCredentialReferenceName(value: string): string | null {
  return CREDENTIAL_REFERENCE_PATTERN.exec(value.trim())?.[1] ?? null;
}

export function isValidHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      Boolean(url.hostname) &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

export function validateModelProviderInput(
  input: ModelProviderInput,
  options: { requireApiKey?: boolean } = {},
): ModelProviderValidationError | null {
  return (
    validateModelProviderConnectionInput(input, options) ||
    (input.modelName.trim() ? null : "modelNameRequired")
  );
}

export function validateModelProviderConnectionInput(
  input: ModelProviderConnectionInput,
  options: { requireApiKey?: boolean } = {},
): ModelProviderValidationError | null {
  const providerKey = input.providerKey.trim();
  const baseUrl = input.baseUrl.trim();
  const apiKey = input.apiKey.trim();

  if (!providerKey) return "providerKeyRequired";
  if (!PROVIDER_KEY_PATTERN.test(providerKey)) return "invalidProviderKey";
  if (!baseUrl) return "baseUrlRequired";
  if (!isValidHttpUrl(baseUrl)) return "invalidBaseUrl";
  if (options.requireApiKey !== false && !apiKey) return "apiKeyRequired";
  if (
    (apiKey.includes("${") || apiKey.includes("}")) &&
    getCredentialReferenceName(apiKey) === null
  ) {
    return "invalidCredentialReference";
  }
  return null;
}

export function resolveApiValue(apiFormat: ModelApiFormat): string {
  if (apiFormat === "anthropic") return "anthropic-messages";
  if (apiFormat === "openai-responses") return "openai-responses";
  return "openai-completions";
}

export function matchesProviderConnection(config: unknown, input: ModelProviderInput): boolean {
  const provider = asJsonObject(
    asJsonObject(asJsonObject(asJsonObject(config).models).providers)[input.providerKey.trim()],
  );
  return (
    typeof provider.baseUrl === "string" &&
    provider.baseUrl.trim().replace(/\/+$/, "") === input.baseUrl.trim().replace(/\/+$/, "") &&
    typeof provider.apiKey === "string" &&
    provider.apiKey.trim() === input.apiKey.trim() &&
    provider.api === resolveApiValue(input.apiFormat)
  );
}

export function normalizeModelInput(value: unknown): ModelInputCapability[] {
  if (!Array.isArray(value)) return ["text"];
  const capabilities = value.filter(
    (item): item is ModelInputCapability => item === "text" || item === "image",
  );
  return capabilities.length > 0 ? capabilities : ["text"];
}

function updateModelDefaults(
  existingDefaults: JsonObject,
  oldModelRef: string,
  newModelRef: string,
  reasoningEffort?: ModelReasoningEffort,
): JsonObject {
  const nextDefaults = { ...existingDefaults };
  if (getPrimaryModel(existingDefaults.model) === oldModelRef) {
    nextDefaults.model = replacePrimaryModel(existingDefaults.model, newModelRef);
  }

  const existingModelDefaults = asJsonObject(existingDefaults.models);
  const oldModelDefaults = asJsonObject(existingModelDefaults[oldModelRef]);
  const newModelDefaults = asJsonObject(existingModelDefaults[newModelRef]);
  const nextModelDefaults = { ...existingModelDefaults };
  if (oldModelRef !== newModelRef) delete nextModelDefaults[oldModelRef];

  const nextEntry = {
    ...oldModelDefaults,
    ...newModelDefaults,
  };
  if (reasoningEffort) {
    const params = { ...asJsonObject(nextEntry.params) };
    if (reasoningEffort === "off") delete params.thinking;
    else params.thinking = reasoningEffort;
    if (Object.keys(params).length > 0) nextEntry.params = params;
    else delete nextEntry.params;
  }

  if (
    Object.keys(nextEntry).length > 0 ||
    Object.hasOwn(existingModelDefaults, oldModelRef) ||
    Object.hasOwn(existingModelDefaults, newModelRef)
  )
    nextModelDefaults[newModelRef] = nextEntry;
  else delete nextModelDefaults[newModelRef];
  if (Object.keys(nextModelDefaults).length > 0) nextDefaults.models = nextModelDefaults;
  else delete nextDefaults.models;
  return nextDefaults;
}

function writeProviderModel(
  existing: JsonObject,
  input: ModelProviderInput,
  options: {
    originalModelName: string;
    displayName: string;
    reasoningEffort?: ModelReasoningEffort;
    select: boolean;
  },
): JsonObject {
  const providerKey = input.providerKey.trim();
  const modelName = input.modelName.trim();
  const originalModelName = options.originalModelName.trim();
  const oldModelRef = `${providerKey}/${originalModelName}`;
  const newModelRef = `${providerKey}/${modelName}`;
  const existingModelsConfig = asJsonObject(existing.models);
  const existingProviders = asJsonObject(existingModelsConfig.providers);
  const existingProvider = asJsonObject(existingProviders[providerKey]);
  const existingProviderModels = Array.isArray(existingProvider.models)
    ? existingProvider.models
    : [];
  const originalModel = existingProviderModels.find(
    (model) => isJsonObject(model) && model.id === originalModelName,
  );
  const targetModel = existingProviderModels.find(
    (model) => isJsonObject(model) && model.id === modelName,
  );
  const model: JsonObject = {
    ...asJsonObject(originalModel),
    ...asJsonObject(targetModel),
    id: modelName,
    name: options.displayName.trim() || modelName,
  };
  const isMinimaxM3 = providerKey === "minimax" && /^minimax-m3(?:\b|[-.])/i.test(modelName);
  if (input.apiFormat === "anthropic" && !isMinimaxM3) delete model.input;
  else
    model.input = normalizeModelInput(input.input ?? (isMinimaxM3 ? ["text", "image"] : undefined));
  if (isMinimaxM3) {
    if (model.reasoning === undefined) model.reasoning = true;
    if (model.contextWindow === undefined) model.contextWindow = 1_000_000;
    if (model.maxTokens === undefined) model.maxTokens = 131_072;
  }
  if (options.reasoningEffort) {
    if (options.reasoningEffort === "off") delete model.reasoning;
    else model.reasoning = true;
  }

  const originalModelIndex = existingProviderModels.findIndex(
    (entry) => isJsonObject(entry) && entry.id === originalModelName,
  );
  const targetModelIndex = existingProviderModels.findIndex(
    (entry) => isJsonObject(entry) && entry.id === modelName,
  );
  const providerModels = existingProviderModels.filter(
    (entry) => !isJsonObject(entry) || (entry.id !== originalModelName && entry.id !== modelName),
  );
  const insertionIndex =
    originalModelIndex >= 0
      ? originalModelIndex
      : targetModelIndex >= 0
        ? targetModelIndex
        : providerModels.length;
  providerModels.splice(Math.min(insertionIndex, providerModels.length), 0, model);

  const existingAgents = asJsonObject(existing.agents);
  const existingDefaults = asJsonObject(existingAgents.defaults);
  let nextDefaults = updateModelDefaults(
    existingDefaults,
    oldModelRef,
    newModelRef,
    options.reasoningEffort,
  );
  const allowed = asJsonObject(nextDefaults.models);
  if (!options.select && Object.keys(allowed).length && !Object.hasOwn(allowed, newModelRef)) {
    nextDefaults.models = { ...allowed, [newModelRef]: {} };
  }
  if (options.select) {
    nextDefaults = {
      ...nextDefaults,
      model: replacePrimaryModel(nextDefaults.model, newModelRef),
    };
  }

  return {
    ...existing,
    models: {
      ...existingModelsConfig,
      mode: existingModelsConfig.mode ?? "merge",
      providers: {
        ...existingProviders,
        [providerKey]: {
          ...existingProvider,
          baseUrl: input.baseUrl.trim().replace(/\/+$/, ""),
          apiKey: input.apiKey.trim(),
          api: resolveApiValue(input.apiFormat),
          models: providerModels,
        },
      },
    },
    agents: {
      ...existingAgents,
      defaults: nextDefaults,
    },
  };
}

export function mergeModelProviderConfig(
  existing: JsonObject,
  input: ModelProviderInput,
  options: { select?: boolean; displayName?: string } = {},
): JsonObject {
  return writeProviderModel(existing, input, {
    originalModelName: input.modelName,
    displayName: options.displayName ?? input.modelName,
    select: options.select ?? true,
  });
}

export function mergeModelProviderConnectionConfig(
  existing: JsonObject,
  input: ModelProviderConnectionInput,
): JsonObject {
  const models = asJsonObject(existing.models);
  const providers = asJsonObject(models.providers);
  const providerKey = input.providerKey.trim();
  const provider = asJsonObject(providers[providerKey]);
  return {
    ...existing,
    models: {
      ...models,
      mode: models.mode ?? "merge",
      providers: {
        ...providers,
        [providerKey]: {
          ...provider,
          baseUrl: input.baseUrl.trim().replace(/\/+$/, ""),
          apiKey: input.apiKey.trim(),
          api: resolveApiValue(input.apiFormat),
          models: Array.isArray(provider.models) ? provider.models : [],
        },
      },
    },
  };
}

export function updateModelProviderConfig(
  existing: JsonObject,
  input: ModelProviderUpdate,
): JsonObject {
  return writeProviderModel(existing, input, {
    originalModelName: input.originalModelName,
    displayName: input.displayName,
    reasoningEffort: input.reasoningEffort,
    select: false,
  });
}

export function selectPrimaryModelConfig(
  existing: JsonObject,
  modelRef: string,
  options: { ensureAllowed?: boolean } = {},
): JsonObject {
  const existingAgents = asJsonObject(existing.agents);
  const existingDefaults = asJsonObject(existingAgents.defaults);
  const nextDefaults: JsonObject = {
    ...existingDefaults,
    model: replacePrimaryModel(existingDefaults.model, modelRef),
  };
  if (options.ensureAllowed) {
    const existingAllowedModels = asJsonObject(existingDefaults.models);
    nextDefaults.models = {
      ...existingAllowedModels,
      [modelRef]: asJsonObject(existingAllowedModels[modelRef]),
    };
  }
  return {
    ...existing,
    agents: {
      ...existingAgents,
      defaults: nextDefaults,
    },
  };
}

export interface DefaultModelParamsUpdate {
  modelRef: string;
  /** string sets agents.defaults.models[ref].params.thinking; null restores model default; undefined leaves unchanged. */
  thinkingLevel?: ModelReasoningEffort | null;
  /** Positive integer sets models.providers[p].models[id].contextTokens; null clears override; undefined leaves unchanged. */
  contextTokens?: number | null;
  /** Positive integer updates llama-cpp contextWindow, contextTokens, and params.contextSize; undefined leaves unchanged. */
  localContextSize?: number;
}

export function updateDefaultModelParamsConfig(
  existing: JsonObject,
  update: DefaultModelParamsUpdate,
): JsonObject {
  const modelRef = update.modelRef.trim();
  const slash = modelRef.indexOf("/");
  if (slash <= 0 || slash === modelRef.length - 1) {
    throw new Error(`Invalid model reference "${update.modelRef}"`);
  }
  const providerKey = modelRef.slice(0, slash);
  const modelId = modelRef.slice(slash + 1);

  let nextAgents = existing.agents;
  if (update.thinkingLevel !== undefined) {
    const existingAgents = asJsonObject(existing.agents);
    const existingDefaults = asJsonObject(existingAgents.defaults);
    const existingModelDefaults = asJsonObject(existingDefaults.models);
    const hadEntry = Object.hasOwn(existingModelDefaults, modelRef);
    const currentEntry = { ...asJsonObject(existingModelDefaults[modelRef]) };
    const params = { ...asJsonObject(currentEntry.params) };
    if (update.thinkingLevel === null) {
      delete params.thinking;
    } else {
      params.thinking = update.thinkingLevel;
    }
    if (Object.keys(params).length > 0) currentEntry.params = params;
    else delete currentEntry.params;

    const nextModelDefaults = { ...existingModelDefaults };
    if (Object.keys(currentEntry).length > 0 || hadEntry) {
      nextModelDefaults[modelRef] = currentEntry;
    } else {
      delete nextModelDefaults[modelRef];
    }

    const nextDefaults: JsonObject = { ...existingDefaults };
    if (Object.keys(nextModelDefaults).length > 0) nextDefaults.models = nextModelDefaults;
    else delete nextDefaults.models;

    nextAgents = {
      ...existingAgents,
      defaults: nextDefaults,
    };
  }

  let nextModels = existing.models;
  const wantsContextBudget = update.contextTokens !== undefined;
  const wantsLocalContextSize = update.localContextSize !== undefined;
  if (wantsContextBudget || wantsLocalContextSize) {
    const existingModelsConfig = asJsonObject(existing.models);
    const existingProviders = asJsonObject(existingModelsConfig.providers);
    if (Object.hasOwn(existingProviders, providerKey)) {
      const existingProvider = asJsonObject(existingProviders[providerKey]);
      const existingProviderModels = Array.isArray(existingProvider.models)
        ? [...existingProvider.models]
        : [];
      const existingIndex = existingProviderModels.findIndex(
        (entry) =>
          isJsonObject(entry) &&
          typeof entry.id === "string" &&
          entry.id.trim().toLowerCase() === modelId.toLowerCase(),
      );
      if (existingIndex >= 0 || wantsContextBudget) {
        const baseModel: JsonObject =
          existingIndex >= 0
            ? { ...asJsonObject(existingProviderModels[existingIndex]) }
            : { id: modelId, name: modelId };
        if (wantsLocalContextSize && providerKey === "llama-cpp") {
          const size = Math.floor(update.localContextSize!);
          if (!Number.isFinite(size) || size <= 0) {
            throw new Error("Local context size must be a positive integer");
          }
          baseModel.contextWindow = size;
          baseModel.contextTokens = size;
          baseModel.params = { ...asJsonObject(baseModel.params), contextSize: size };
        } else if (wantsContextBudget) {
          if (update.contextTokens === null) {
            delete baseModel.contextTokens;
          } else {
            const tokens = Math.floor(update.contextTokens!);
            if (!Number.isFinite(tokens) || tokens <= 0) {
              throw new Error("Context token limit must be a positive integer");
            }
            baseModel.contextTokens = tokens;
          }
        }
        if (existingIndex >= 0) {
          existingProviderModels[existingIndex] = baseModel;
        } else if (update.contextTokens !== null) {
          existingProviderModels.push(baseModel);
        }
        nextModels = {
          ...existingModelsConfig,
          providers: {
            ...existingProviders,
            [providerKey]: {
              ...existingProvider,
              models: existingProviderModels,
            },
          },
        };
      }
    }
  }

  return {
    ...existing,
    ...(nextModels !== undefined ? { models: nextModels } : {}),
    ...(nextAgents !== undefined ? { agents: nextAgents } : {}),
  };
}

export function removeModelProviderConfig(
  existing: JsonObject,
  providerKey: string,
  modelName: string,
  fallbackModelRef?: string,
): JsonObject {
  const modelRef = `${providerKey}/${modelName}`;
  const existingModelsConfig = asJsonObject(existing.models);
  const existingProviders = asJsonObject(existingModelsConfig.providers);
  const existingProvider = asJsonObject(existingProviders[providerKey]);
  const existingProviderModels = Array.isArray(existingProvider.models)
    ? existingProvider.models
    : [];
  if (!existingProviderModels.some((model) => isJsonObject(model) && model.id === modelName)) {
    throw new Error(`Model "${modelRef}" is not configured`);
  }

  const remainingModels = existingProviderModels.filter(
    (model) => !isJsonObject(model) || model.id !== modelName,
  );
  const nextProviders = { ...existingProviders };
  if (remainingModels.length > 0) {
    nextProviders[providerKey] = { ...existingProvider, models: remainingModels };
  } else {
    delete nextProviders[providerKey];
  }

  const existingAgents = asJsonObject(existing.agents);
  const existingDefaults = asJsonObject(existingAgents.defaults);
  const nextDefaults = { ...existingDefaults };
  if (getPrimaryModel(existingDefaults.model) === modelRef) {
    const replacement =
      fallbackModelRef && fallbackModelRef !== modelRef ? fallbackModelRef : undefined;
    const nextSelector = replacePrimaryModel(existingDefaults.model, replacement);
    if (nextSelector === undefined) delete nextDefaults.model;
    else nextDefaults.model = nextSelector;
  }
  const existingAllowedModels = asJsonObject(existingDefaults.models);
  if (Object.prototype.hasOwnProperty.call(existingAllowedModels, modelRef)) {
    const nextAllowedModels = { ...existingAllowedModels };
    delete nextAllowedModels[modelRef];
    if (Object.keys(nextAllowedModels).length > 0) nextDefaults.models = nextAllowedModels;
    else delete nextDefaults.models;
  }

  return {
    ...existing,
    models: {
      ...existingModelsConfig,
      providers: nextProviders,
    },
    agents: {
      ...existingAgents,
      defaults: nextDefaults,
    },
  };
}
