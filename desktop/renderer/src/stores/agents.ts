import { defineStore } from "pinia";
import { ref, computed } from "vue";
import { t, locale } from "../i18n";
import {
  AGENT_CATALOG,
  DEFAULT_AGENT_IDS,
  LEGACY_AGENT_ID_ALIASES,
  type AgentCatalogEntry,
} from "../../../src/agent-catalog";

export interface QuickTask {
  title: string;
  desc: string;
}

export interface Agent {
  id: string;
  name: string;
  description?: string;
  avatar?: string;
  image?: string;
  tags?: string[];
  quickTasks?: QuickTask[];
  isAdded?: boolean;
}

interface RuntimeAgent {
  id: string;
  name: string;
  description?: string;
}

const agentAssetModules = import.meta.glob("../assets/*.png", {
  eager: true,
  query: "?url",
  import: "default",
}) as Record<string, string>;

function getAgentAssetUrl(filename: string): string {
  const key = `../assets/${filename}`;
  return agentAssetModules[key] || "";
}

/** Resolve a catalog entry into an Agent with translated strings. */
function resolveCatalogAgent(def: AgentCatalogEntry, isAdded: boolean): Agent {
  return {
    id: def.id,
    name: t(def.nameKey),
    description: t(def.descKey),
    avatar: getAgentAssetUrl(def.avatar),
    image: getAgentAssetUrl(def.image),
    tags: def.tagKeys.map((k) => t(k)),
    quickTasks: def.taskKeys.map((tk) => ({
      title: t(tk.titleKey),
      desc: t(tk.descKey),
    })),
    isAdded,
  };
}

function normalizeRuntimeAgents(value: unknown): RuntimeAgent[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((candidate) => {
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      typeof (candidate as { id?: unknown }).id !== "string"
    ) {
      return [];
    }
    const id = (candidate as { id: string }).id;
    if (Object.hasOwn(LEGACY_AGENT_ID_ALIASES, id)) return [];
    const nameValue = (candidate as { name?: unknown }).name;
    const descriptionValue = (candidate as { description?: unknown }).description;
    return [
      {
        id,
        name: typeof nameValue === "string" && nameValue ? nameValue : id,
        ...(typeof descriptionValue === "string" ? { description: descriptionValue } : {}),
      },
    ];
  });
}

export const useAgentStore = defineStore("agents", () => {
  const remoteAgents = ref<RuntimeAgent[]>([{ id: "main", name: "Assistant" }]);
  const currentAgentId = ref("main");
  const pendingAgentChanges = new Set<string>();
  let rosterRevision = 0;
  let fetchGeneration = 0;
  const installedAgentIds = computed(() => new Set(remoteAgents.value.map((agent) => agent.id)));

  const agents = computed<Agent[]>(() => {
    void locale.value;
    return remoteAgents.value.map((runtimeAgent) => {
      const catalogAgent = AGENT_CATALOG.find((agent) => agent.id === runtimeAgent.id);
      if (catalogAgent) {
        return resolveCatalogAgent(catalogAgent, true);
      }
      return {
        ...runtimeAgent,
        avatar: getAgentAssetUrl("main-avatar.png"),
        image: getAgentAssetUrl("main-avatar.png"),
        isAdded: true,
      };
    });
  });

  const marketAgents = computed(() => {
    void locale.value;
    return AGENT_CATALOG.filter((agent) => agent.id !== "main").map((agent) =>
      resolveCatalogAgent(agent, installedAgentIds.value.has(agent.id)),
    );
  });

  function selectAgent(agentId: string) {
    currentAgentId.value = agentId;
  }

  async function addAgent(agentId: string) {
    if (installedAgentIds.value.has(agentId) || pendingAgentChanges.has(agentId)) return;
    pendingAgentChanges.add(agentId);
    rosterRevision++;
    try {
      const result = await window.openclaw.agents.add(agentId);
      if (!Array.isArray(result.agents)) {
        throw new Error("OpenClaw returned an invalid agent roster");
      }
      remoteAgents.value = normalizeRuntimeAgents(result.agents);
    } finally {
      rosterRevision++;
      pendingAgentChanges.delete(agentId);
    }
  }

  async function removeAgent(agentId: string) {
    if (!installedAgentIds.value.has(agentId) || pendingAgentChanges.has(agentId)) return;
    pendingAgentChanges.add(agentId);
    rosterRevision++;
    try {
      const result = await window.openclaw.agents.remove(agentId);
      if (!Array.isArray(result.agents)) {
        throw new Error("OpenClaw returned an invalid agent roster");
      }
      remoteAgents.value = normalizeRuntimeAgents(result.agents);
      if (currentAgentId.value === agentId) {
        currentAgentId.value = "main";
      }
    } finally {
      rosterRevision++;
      pendingAgentChanges.delete(agentId);
    }
  }

  function canDeleteAgent(agentId: string): boolean {
    return (
      installedAgentIds.value.has(agentId) &&
      !DEFAULT_AGENT_IDS.includes(agentId) &&
      agents.value.length > 1
    );
  }

  async function deleteAgent(agentId: string) {
    if (!canDeleteAgent(agentId)) throw new Error("This agent cannot be deleted");
    if (pendingAgentChanges.size) throw new Error("Another agent change is already in progress");
    pendingAgentChanges.add(agentId);
    rosterRevision++;
    try {
      const result = await window.openclaw.agents.delete(agentId);
      if (result.agentId !== agentId) throw new Error("Agent deletion was not confirmed");
      remoteAgents.value = remoteAgents.value.filter((agent) => agent.id !== agentId);
      if (currentAgentId.value === agentId) {
        currentAgentId.value = installedAgentIds.value.has("main")
          ? "main"
          : remoteAgents.value[0].id;
      }
    } finally {
      rosterRevision++;
      pendingAgentChanges.delete(agentId);
    }
  }

  async function fetchAgents() {
    const revision = rosterRevision;
    const generation = ++fetchGeneration;
    try {
      const result = await window.openclaw.agents.list();
      if (
        revision === rosterRevision &&
        generation === fetchGeneration &&
        !pendingAgentChanges.size &&
        Array.isArray(result.agents)
      ) {
        remoteAgents.value = normalizeRuntimeAgents(result.agents);
      }
    } catch (error) {
      console.warn("[agents] Failed to refresh gateway agents:", error);
    }
  }

  return {
    agents,
    currentAgentId,
    marketAgents,
    selectAgent,
    addAgent,
    removeAgent,
    canDeleteAgent,
    deleteAgent,
    fetchAgents,
  };
});
