import { randomUUID } from "node:crypto";
import type { SystemApproval, SystemApprovalSnapshot, SystemApprovalState } from "./types";
import { readSystemApprovalDisplay } from "./display";

interface Gateway {
  connected: boolean;
  connectionGeneration: number;
  methods: readonly string[];
  request(method: string, params: Record<string, unknown>): Promise<unknown>;
}

const RECONCILE_MS = 15_000;
const REQUIRED_METHODS = ["openclaw.approval.list", "approval.get", "approval.resolve"];
type Proposal = Omit<SystemApproval, "reviewToken" | "state">;
const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const text = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

function proposal(value: unknown): Proposal | null {
  const row = record(value);
  const request = record(row?.request ?? row?.presentation);
  if (
    !row ||
    !request ||
    !text(row.id) ||
    !row.id.startsWith("system-agent:") ||
    row.id.length > 512 ||
    row.id.trim() !== row.id ||
    (request.kind !== undefined && request.kind !== "system-agent") ||
    (row.approvalKind !== undefined && row.approvalKind !== "system-agent") ||
    !text(request.description) ||
    request.description.length > 65_536 ||
    typeof request.proposalHash !== "string" ||
    !/^[a-f0-9]{64}$/.test(request.proposalHash) ||
    !Number.isSafeInteger(row.createdAtMs) ||
    !Number.isSafeInteger(row.expiresAtMs) ||
    (row.createdAtMs as number) < 0 ||
    (row.expiresAtMs as number) <= (row.createdAtMs as number) ||
    !Array.isArray(request.allowedDecisions) ||
    request.allowedDecisions.length !== 2 ||
    !request.allowedDecisions.includes("allow-once") ||
    !request.allowedDecisions.includes("deny")
  )
    return null;
  return {
    id: row.id,
    description: request.description,
    proposalHash: request.proposalHash,
    display: readSystemApprovalDisplay(request.microclawDisplay, request.proposalHash),
    ...(text(request.agentId) ? { agentId: request.agentId } : {}),
    ...(text(request.sessionKey) ? { sessionKey: request.sessionKey } : {}),
    createdAtMs: row.createdAtMs as number,
    expiresAtMs: row.expiresAtMs as number,
  };
}

function sameIdentity(left: Proposal, right: Proposal): boolean {
  return (
    left.id === right.id &&
    left.proposalHash === right.proposalHash &&
    left.agentId === right.agentId &&
    left.createdAtMs === right.createdAtMs &&
    left.expiresAtMs === right.expiresAtMs
  );
}

function sameProposal(left: Proposal, right: Proposal): boolean {
  return (
    sameIdentity(left, right) &&
    left.description === right.description &&
    JSON.stringify(left.display) === JSON.stringify(right.display)
  );
}

function terminalState(value: unknown): SystemApprovalState | null {
  const row = record(value);
  if (row?.status === "allowed" && row.decision === "allow-once") return "approved";
  if (row?.status === "denied" && row.decision === "deny") return "denied";
  if (row?.status === "expired" || row?.status === "cancelled") return row.status;
  return null;
}

/** Owns desktop review state only; the Gateway owns authority and execution.
 * Connect on authenticated WS readiness; feed events and disconnect on loss.
 */
export class SystemApprovalService {
  private binding: { client: Gateway; generation: number } | null = null;
  private epoch = 0;
  private revision = 0;
  private eventRevision = 0;
  private touched = new Map<string, number>();
  private requests = new Map<string, SystemApproval>();
  private dismissed = new Set<string>();
  private unavailable = false;
  private timer?: ReturnType<typeof setTimeout>;
  private refreshTask?: Promise<void>;

  constructor(
    private gateway: () => Gateway | null,
    private publish: (snapshot: SystemApprovalSnapshot) => void,
    private now: () => number = Date.now,
  ) {}

  private current(epoch = this.epoch): boolean {
    const client = this.gateway();
    return (
      epoch === this.epoch &&
      !!this.binding &&
      client === this.binding.client &&
      client.connected &&
      client.connectionGeneration === this.binding.generation
    );
  }

  snapshot(): SystemApprovalSnapshot {
    return {
      revision: this.revision,
      connected: this.current(),
      unavailable: this.unavailable,
      requests: [...this.requests.values()].map((item) => structuredClone(item)),
    };
  }

  getSnapshot(): SystemApprovalSnapshot {
    // GatewayClient.stop() deliberately does not fire an unexpected-disconnect
    // callback. Explicit stops must invalidate review state too.
    if (this.binding && !this.current()) this.disconnect();
    return this.snapshot();
  }

  private emit(): void {
    this.revision++;
    this.publish(this.snapshot());
  }

  connect(): void {
    this.disconnect();
    const client = this.gateway();
    if (!client?.connected) return;
    this.binding = { client, generation: client.connectionGeneration };
    if (!REQUIRED_METHODS.every((method) => client.methods.includes(method))) {
      this.unavailable = true;
      this.emit();
      return;
    }
    const epoch = this.epoch;
    const poll = async () => {
      await this.refresh();
      if (!this.current(epoch)) return;
      this.timer = setTimeout(() => void poll(), RECONCILE_MS);
      this.timer.unref?.();
    };
    void poll();
  }

  disconnect(): void {
    clearTimeout(this.timer);
    this.epoch++;
    this.binding = null;
    this.refreshTask = undefined;
    this.requests.clear();
    this.touched.clear();
    this.dismissed.clear();
    this.unavailable = false;
    this.emit();
  }

  private touch(id: string): void {
    this.touched.set(id, ++this.eventRevision);
  }

  private pending(next: Proposal): void {
    if (this.dismissed.has(next.id)) return;
    const previous = this.requests.get(next.id);
    if (previous && !["pending", "unavailable"].includes(previous.state)) return;
    const unchanged = previous && sameProposal(previous, next);
    this.requests.set(next.id, {
      ...next,
      reviewToken: unchanged ? previous.reviewToken : randomUUID(),
      state: next.expiresAtMs <= this.now() ? "expired" : "pending",
    });
  }

  handleEvent(event: { event: string; payload?: unknown }): boolean {
    if (!["openclaw.approval.requested", "openclaw.approval.resolved"].includes(event.event))
      return false;
    if (!this.current()) return true;
    const row = record(event.payload);
    if (!text(row?.id)) return true;
    this.touch(row.id);
    if (event.event === "openclaw.approval.requested") {
      const next = proposal(row);
      if (next) this.pending(next);
      else this.unavailable = true;
    } else {
      const entry = this.requests.get(row.id);
      if (!entry)
        this.dismissed.add(row.id); // A list in flight must not resurrect it.
      else {
        const request = record(row.request);
        if (request?.proposalHash !== entry.proposalHash) return true;
        const state =
          row.terminalStatus === "expired"
            ? "expired"
            : row.terminalStatus === "cancelled"
              ? "cancelled"
              : row.decision === "deny"
                ? "denied"
                : row.decision === "allow-once"
                  ? row.applicationStatus === "applied"
                    ? "applied"
                    : row.applicationStatus === "not-applied"
                      ? "not-applied"
                      : "approved"
                  : null;
        if (
          state &&
          !["applied", "not-applied", "denied", "expired", "cancelled"].includes(entry.state)
        )
          entry.state = state;
      }
    }
    this.emit();
    return true;
  }

  async refresh(): Promise<SystemApprovalSnapshot> {
    if (!this.current()) return this.getSnapshot();
    if (!this.refreshTask) {
      const task = this.reconcile();
      this.refreshTask = task;
      void task.finally(() => {
        if (this.refreshTask === task) this.refreshTask = undefined;
      });
    }
    await this.refreshTask;
    return this.snapshot();
  }

  private async reconcile(): Promise<void> {
    const epoch = this.epoch;
    const client = this.binding!.client;
    const started = this.eventRevision;
    try {
      const raw = await client.request("openclaw.approval.list", {});
      if (!this.current(epoch)) return;
      if (!Array.isArray(raw)) throw new Error("Invalid pending approvals");
      const proposals = raw.map(proposal);
      if (proposals.some((entry) => !entry)) throw new Error("Invalid system approval");
      const ids = new Set<string>();
      for (const entry of proposals as Proposal[]) {
        ids.add(entry.id);
        if ((this.touched.get(entry.id) ?? 0) <= started) this.pending(entry);
      }
      for (const entry of this.requests.values()) {
        if (
          !["pending", "unavailable", "approved"].includes(entry.state) ||
          ids.has(entry.id) ||
          (this.touched.get(entry.id) ?? 0) > started
        )
          continue;
        const rawSnapshot = record(await client.request("approval.get", { id: entry.id }));
        if (!this.current(epoch)) return;
        if ((this.touched.get(entry.id) ?? 0) > started) continue;
        this.applySnapshot(entry, rawSnapshot?.approval);
      }
      this.unavailable = false;
    } catch {
      if (!this.current(epoch)) return;
      this.unavailable = true;
    }
    for (const entry of this.requests.values())
      if (entry.state === "pending" && entry.expiresAtMs <= this.now()) entry.state = "expired";
    if (this.current(epoch)) this.emit();
  }

  private applySnapshot(entry: SystemApproval, value: unknown): void {
    const next = proposal(value);
    // Durable presentations sanitize and truncate descriptions to 512 characters.
    // They recover outcomes by immutable operation identity, never authorize a
    // pending mutation. Decision preflight below rereads the full proposal list.
    if (!next || !sameIdentity(entry, next)) {
      entry.state = "unavailable";
      return;
    }
    const state = terminalState(value);
    if (state) entry.state = state;
    else
      entry.state =
        record(value)?.status === "pending" && next.expiresAtMs > this.now()
          ? "pending"
          : "unavailable";
  }

  async respond(input: unknown): Promise<void> {
    this.getSnapshot();
    const row = record(input);
    if (
      !row ||
      !text(row.id) ||
      !text(row.reviewToken) ||
      (row.decision !== "allow-once" && row.decision !== "deny")
    )
      throw new Error("Invalid approval decision");
    const entry = this.requests.get(row.id);
    if (
      !this.current() ||
      !entry ||
      entry.state !== "pending" ||
      entry.reviewToken !== row.reviewToken ||
      entry.expiresAtMs <= this.now()
    )
      throw new Error("This approval is no longer available");
    const epoch = this.epoch;
    const client = this.binding!.client;
    entry.state = "submitting";
    this.touch(entry.id);
    this.emit();
    let dispatched = false;
    try {
      const raw = await client.request("openclaw.approval.list", {});
      if (!this.current(epoch)) throw new Error("Gateway connection changed");
      if (entry.state !== "submitting") return;
      if (!Array.isArray(raw)) throw new Error("Invalid pending approvals");
      const candidate = raw.find((item) => record(item)?.id === entry.id);
      if (!candidate) {
        const latest = record(await client.request("approval.get", { id: entry.id }));
        if (this.current(epoch) && entry.state === "submitting") {
          this.applySnapshot(entry, latest?.approval);
          if (record(latest?.approval)?.status === "pending") entry.state = "unavailable";
        }
        return;
      }
      const current = proposal(candidate);
      if (!current || !sameProposal(entry, current)) throw new Error("Approval proposal changed");
      if (entry.expiresAtMs <= this.now()) {
        entry.state = "expired";
        return;
      }
      dispatched = true;
      const result = record(
        await client.request("approval.resolve", {
          id: entry.id,
          kind: "system-agent",
          decision: row.decision,
        }),
      );
      if (!this.current(epoch)) return;
      // The resolver's `applied` means the DECISION won, not that the change ran.
      // An application event may arrive before this response. Never regress it.
      if (entry.state === "submitting") {
        this.applySnapshot(entry, result?.approval);
        if (!terminalState(result?.approval)) entry.state = "unavailable";
      }
    } catch (error) {
      if (this.current(epoch) && entry.state === "submitting") {
        entry.state = "unavailable";
        // A lost resolve reply is ambiguous. Reconciliation may recover it, but
        // never automatically resend a decision or tell the user to recreate.
        this.unavailable = true;
      }
      throw new Error(
        dispatched
          ? "Approval result unknown; refresh its status before retrying"
          : error instanceof Error
            ? error.message
            : "Unable to verify approval",
        { cause: error },
      );
    } finally {
      if (this.current(epoch)) {
        this.touch(entry.id);
        this.emit();
      }
    }
  }

  dismiss(input: unknown): void {
    const row = record(input);
    const entry = text(row?.id) ? this.requests.get(row.id) : undefined;
    if (
      !entry ||
      entry.reviewToken !== row?.reviewToken ||
      ["pending", "submitting"].includes(entry.state)
    )
      throw new Error("This approval cannot be dismissed");
    this.requests.delete(entry.id);
    this.dismissed.add(entry.id);
    this.touch(entry.id);
    this.emit();
  }
}
