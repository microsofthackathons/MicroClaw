import { DEFAULT_AGENT_IDS, LEGACY_AGENT_ID_ALIASES } from "./agent-catalog";

interface AgentDeletionGateway {
  connected: boolean;
  methods: readonly string[];
  request(method: string, params: unknown, timeoutMs: number): Promise<unknown>;
}

async function deleteGatewayAgent(gateway: AgentDeletionGateway, agentId: string): Promise<void> {
  // Always preserve workspace files. Native deletion owns run draining,
  // cron/binding cleanup, session purging and shared-resource protection.
  // Do not retry: a lost response may follow a committed deletion.
  const result = await gateway.request("agents.delete", { agentId, deleteFiles: false }, 120_000);
  const value = result as {
    ok?: unknown;
    agentId?: unknown;
    failed?: unknown;
    purgeFailed?: unknown;
  } | null;
  if (
    value?.ok !== true ||
    value.agentId !== agentId ||
    value.purgeFailed ||
    (value.failed !== undefined && (!Array.isArray(value.failed) || value.failed.length > 0))
  )
    throw new Error(
      "Agent deletion was not confirmed complete. Refresh the agent list before retrying.",
    );
}

/** A user-facing management action, deliberately separate from model tools. */
export function registerAgentDeletionIpc<Event>(
  ipc: {
    handle(channel: string, handler: (event: Event, input: unknown) => Promise<unknown>): void;
  },
  options: {
    assertTrusted: (event: Event) => void;
    getGateway: () => AgentDeletionGateway | null;
    beginChange: () => () => void;
  },
): void {
  ipc.handle("agents:delete", async (event, input) => {
    options.assertTrusted(event);
    if (typeof input !== "string" || !/^[a-z0-9][a-z0-9_-]*$/.test(input))
      throw new Error("A valid agent id is required");
    if (DEFAULT_AGENT_IDS.includes(input)) throw new Error("The main assistant cannot be deleted");
    const gateway = options.getGateway();
    if (!gateway?.connected) throw new Error("Gateway not connected");
    if (!gateway.methods.includes("agents.delete"))
      throw new Error("This Gateway does not support agent deletion");

    const release = options.beginChange();
    try {
      await deleteGatewayAgent(gateway, input);

      // Remove synthesized legacy aliases (e.g. painter -> office-artisan) via native
      // deletion too so ensureAgentPersonasConfig cannot resurrect the deleted agent on restart.
      const legacyAliases = Object.entries(LEGACY_AGENT_ID_ALIASES)
        .filter(([, targetId]) => targetId === input)
        .map(([legacyId]) => legacyId);
      if (legacyAliases.length > 0 && gateway.methods.includes("agents.list")) {
        const listed = (await gateway.request("agents.list", undefined, 30_000)) as {
          agents?: Array<{ id?: unknown }>;
        } | null;
        const remainingIds = new Set(
          Array.isArray(listed?.agents)
            ? listed.agents
                .map((entry) =>
                  typeof entry?.id === "string" ? entry.id.trim().toLowerCase() : "",
                )
                .filter(Boolean)
            : [],
        );
        for (const aliasId of legacyAliases) {
          if (!remainingIds.has(aliasId)) continue;
          await deleteGatewayAgent(gateway, aliasId);
        }
      }

      return { agentId: input };
    } finally {
      release();
    }
  });
}
