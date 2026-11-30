interface Delivery {
  id: string;
  agentId: string;
  sessionKey: string;
  route: { channel: string; to: string; accountId?: string };
  message: string;
}
export interface TodoGateway {
  connected: boolean;
  connectionGeneration: number;
  methods: readonly string[];
  request<T = unknown>(method: string, params: Record<string, unknown>): Promise<T>;
}

/** Only the desktop's owner-authenticated connection can send these fixed reminder messages. */
export class TodoDispatcher {
  private timer?: ReturnType<typeof setInterval>;
  private flight: Promise<void> | null = null;
  private stopped = false;
  constructor(private readonly gateway: () => TodoGateway | null) {}
  start(): void {
    this.stopped = false;
    if (!this.timer) {
      this.timer = setInterval(() => {
        void this.tick().catch(() => {});
      }, 15_000);
      this.timer.unref();
    }
  }
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
  tick(): Promise<void> {
    if (this.flight) return this.flight;
    this.flight = this.dispatch().finally(() => {
      this.flight = null;
    });
    return this.flight;
  }
  private async dispatch(): Promise<void> {
    const gateway = this.gateway();
    if (this.stopped || !gateway?.connected || !gateway.methods.includes("microclaw.todos.claim"))
      return;
    const generation = gateway.connectionGeneration;
    const current = () =>
      !this.stopped &&
      this.gateway() === gateway &&
      gateway.connected &&
      gateway.connectionGeneration === generation;
    const { delivery: claim } = await gateway.request<{
      delivery: Pick<Delivery, "id" | "agentId" | "sessionKey"> | null;
    }>("microclaw.todos.claim", {});
    if (!claim || !current()) return;
    if (
      !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(claim.agentId) ||
      claim.sessionKey !== `agent:${claim.agentId}:main`
    )
      throw new Error("Invalid Todo main-session destination");
    let attempted = false;
    try {
      // Native patch with no changes creates a missing main session without inference.
      await gateway.request("sessions.patch", { key: claim.sessionKey });
      if (!current()) return;
      const { delivery } = await gateway.request<{ delivery: Delivery | null }>(
        "microclaw.todos.prepare",
        { id: claim.id },
      );
      if (!delivery || !current()) return;
      if (
        delivery.id !== claim.id ||
        delivery.agentId !== claim.agentId ||
        delivery.sessionKey !== claim.sessionKey ||
        typeof delivery.message !== "string" ||
        delivery.message.length > 25_000
      )
        throw new Error("Invalid Todo delivery payload");
      attempted = true;
      if (delivery.route.channel === "webchat") {
        if (delivery.route.to !== claim.sessionKey)
          throw new Error("Invalid Todo desktop destination");
        await gateway.request("chat.inject", {
          sessionKey: claim.sessionKey,
          message: delivery.message,
          label: "Todo",
        });
      } else {
        await gateway.request("send", {
          ...delivery.route,
          sessionKey: claim.sessionKey,
          message: delivery.message,
          idempotencyKey: `microclaw-todo:${delivery.id}`,
        });
      }
      if (current())
        await gateway.request("microclaw.todos.settle", { id: claim.id, status: "sent" });
    } catch {
      if (current())
        await gateway
          .request("microclaw.todos.settle", {
            id: claim.id,
            status: attempted ? "unknown" : "missed",
          })
          .catch(() => {});
    }
  }
}
