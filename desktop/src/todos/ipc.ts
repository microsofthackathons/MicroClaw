interface Gateway {
  connected: boolean;
  request(method: string, params: Record<string, unknown>): Promise<unknown>;
}
export function registerTodoIpc(
  ipc: {
    handle(channel: string, handler: (event: unknown, params: unknown) => Promise<unknown>): void;
  },
  gateway: () => Gateway | null,
): void {
  for (const action of ["list", "add", "update", "delete"]) {
    ipc.handle(`todos:${action}`, async (_event, params) => {
      const client = gateway();
      if (!client?.connected) throw new Error("Gateway not connected");
      const input = action === "list" ? { agentId: params } : params;
      if (!input || typeof input !== "object" || Array.isArray(input))
        throw new Error("Invalid Todo request");
      return client.request(`microclaw.todos.${action}`, input as Record<string, unknown>);
    });
  }
}
