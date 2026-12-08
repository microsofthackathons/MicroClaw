import { readAgentRoster } from "./agent-roster";
import { includeInRestrictedPluginAllowlist } from "./plugin-allowlist";

type JsonObject = Record<string, unknown>;

const GITHUB_COPILOT_PROVIDER = "github-copilot";
const MINIMAX_PROVIDER = "minimax";
const BUNDLED_MODEL_PROVIDER_PLUGINS = [GITHUB_COPILOT_PROVIDER, MINIMAX_PROVIDER] as const;

function asJsonObject(value: unknown): JsonObject | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

export function getSelectedModelProviderPluginIds(config: JsonObject): string[] {
  const agents = asJsonObject(config.agents);
  const defaults = asJsonObject(agents?.defaults);
  const selections = [
    defaults?.model,
    ...readAgentRoster(agents).map((entry) => entry.config.model),
  ];
  const models = selections.flatMap((model) => {
    if (typeof model === "string") return [model];
    const modelConfig = asJsonObject(model);
    return [
      modelConfig?.primary,
      ...(Array.isArray(modelConfig?.fallbacks) ? modelConfig.fallbacks : []),
    ];
  });
  const providers = asJsonObject(asJsonObject(config.models)?.providers);
  return BUNDLED_MODEL_PROVIDER_PLUGINS.filter(
    (pluginId) =>
      models.some((model) => typeof model === "string" && model.startsWith(`${pluginId}/`)) ||
      (pluginId === MINIMAX_PROVIDER && Boolean(providers && Object.hasOwn(providers, pluginId))),
  );
}

function ensureBundledModelProviderPlugin(config: JsonObject, pluginId: string): boolean {
  let changed = false;
  let plugins = asJsonObject(config.plugins);
  if (!plugins) {
    plugins = {};
    config.plugins = plugins;
    changed = true;
  }

  let entries = asJsonObject(plugins.entries);
  if (!entries) {
    entries = {};
    plugins.entries = entries;
    changed = true;
  }

  let entry = asJsonObject(entries[pluginId]);
  if (!entry) {
    entry = {};
    entries[pluginId] = entry;
    changed = true;
  }
  if (entry.enabled !== true) {
    entry.enabled = true;
    changed = true;
  }

  if (includeInRestrictedPluginAllowlist(plugins, pluginId)) changed = true;

  if (Array.isArray(plugins.deny) && plugins.deny.includes(pluginId)) {
    plugins.deny = plugins.deny.filter((id) => id !== pluginId);
    changed = true;
  }

  return changed;
}

/**
 * Enable the bundled GitHub Copilot provider plugin.
 * Returns true when the config was changed.
 */
export function ensureGitHubCopilotProviderPlugin(config: JsonObject): boolean {
  return ensureBundledModelProviderPlugin(config, GITHUB_COPILOT_PROVIDER);
}

export function ensureSelectedModelProviderPlugins(config: JsonObject): boolean {
  const pluginIds = getSelectedModelProviderPluginIds(config);
  if (!pluginIds.length) return false;
  let changed = false;
  for (const pluginId of pluginIds) {
    if (ensureBundledModelProviderPlugin(config, pluginId)) changed = true;
  }
  return changed;
}

export function ensureEnabledPluginsAllowed(config: JsonObject): boolean {
  const plugins = asJsonObject(config.plugins);
  const entries = asJsonObject(plugins?.entries);
  if (!plugins || !entries) return false;
  let changed = false;
  for (const [id, entry] of Object.entries(entries)) {
    if (asJsonObject(entry)?.enabled === true && includeInRestrictedPluginAllowlist(plugins, id))
      changed = true;
  }
  return changed;
}
