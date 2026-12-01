import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SystemApprovalService } from "./service";
import { registerSystemApprovalIpc } from "./ipc";

const pending = (id = "system-agent:one", description = "Create agent zhangfang") => ({
  id,
  createdAtMs: 1_000,
  expiresAtMs: 601_000,
  request: {
    title: "OpenClaw change",
    description,
    proposalHash: "a".repeat(64),
    agentId: "main",
    sessionKey: "agent:main:main",
    allowedDecisions: ["allow-once", "deny"],
  },
});
const durable = (row = pending(), status = "pending") => ({
  id: row.id,
  createdAtMs: row.createdAtMs,
  expiresAtMs: row.expiresAtMs,
  status,
  presentation: { ...row.request, kind: "system-agent" },
  ...(status === "allowed"
    ? { decision: "allow-once" }
    : status === "denied"
      ? { decision: "deny" }
      : {}),
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
function fixture() {
  const active = new Map<string, ReturnType<typeof pending>>();
  const request = vi.fn(
    async (method: string, _params: Record<string, unknown>): Promise<unknown> => {
      if (method === "openclaw.approval.list") return [...active.values()];
      if (method === "approval.get") return { approval: durable() };
      if (method === "approval.resolve")
        return { applied: true, approval: durable(pending(), "allowed") };
      throw new Error(method);
    },
  );
  const client = {
    connected: true,
    connectionGeneration: 1,
    methods: ["openclaw.approval.list", "approval.get", "approval.resolve"],
    request,
  };
  const publish = vi.fn();
  const service = new SystemApprovalService(() => client, publish);
  const requested = (row = pending()) => {
    active.set(row.id, row);
    return service.handleEvent({ event: "openclaw.approval.requested", payload: row });
  };
  const resolved = (extra: Record<string, unknown> = {}) =>
    service.handleEvent({
      event: "openclaw.approval.resolved",
      payload: { id: pending().id, request: pending().request, decision: "allow-once", ...extra },
    });
  const respond = () => {
    const entry = service.snapshot().requests[0];
    return service.respond({
      id: entry.id,
      reviewToken: entry.reviewToken,
      decision: "allow-once",
    });
  };
  service.connect();
  return { service, client, request, publish, requested, resolved, respond, active };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("SystemApprovalService", () => {
  it("recovers pending proposals after connection and renderer reload", async () => {
    const f = fixture();
    await f.service.refresh();
    f.request.mockResolvedValueOnce([pending()]);
    await f.service.refresh();
    expect(f.service.snapshot().requests[0]).toMatchObject({
      description: "Create agent zhangfang",
      state: "pending",
    });
    const token = f.service.snapshot().requests[0].reviewToken;
    f.request.mockResolvedValueOnce([pending()]);
    await f.service.refresh();
    expect(f.service.snapshot().requests[0].reviewToken).toBe(token);
  });

  it("binds decisions to the reviewed proposal and distinguishes decision from execution", async () => {
    const f = fixture();
    await f.service.refresh();
    f.requested();
    await f.respond();
    expect(f.request).toHaveBeenLastCalledWith("approval.resolve", {
      id: pending().id,
      kind: "system-agent",
      decision: "allow-once",
    });
    expect(f.service.snapshot().requests[0].state).toBe("approved");
    f.resolved({ applicationStatus: "applied" });
    expect(f.service.snapshot().requests[0].state).toBe("applied");
    f.resolved();
    expect(f.service.snapshot().requests[0].state).toBe("applied");
  });

  it("retains execution completion arriving before the resolve response", async () => {
    const f = fixture();
    await f.service.refresh();
    f.requested();
    f.request
      .mockImplementationOnce(async () => [pending()])
      .mockImplementationOnce(async () => {
        f.resolved({ applicationStatus: "applied" });
        return { applied: true, approval: durable(pending(), "allowed") };
      });
    await f.respond();
    expect(f.service.snapshot().requests[0].state).toBe("applied");
  });

  it("reviews the full proposal even when durable result descriptions are truncated", async () => {
    const f = fixture();
    await f.service.refresh();
    const full = pending(pending().id, "Detailed purpose: " + "账目规则".repeat(200));
    f.requested(full);
    const result = durable(full, "allowed");
    result.presentation.description = full.request.description.slice(0, 512);
    f.request
      .mockResolvedValueOnce([full])
      .mockResolvedValueOnce({ applied: true, approval: result });
    await f.respond();
    expect(f.service.snapshot().requests[0]).toMatchObject({
      description: full.request.description,
      state: "approved",
    });
  });

  it("does not re-enable a decision after a malformed resolve response", async () => {
    const f = fixture();
    await f.service.refresh();
    f.requested();
    f.request
      .mockResolvedValueOnce([pending()])
      .mockResolvedValueOnce({ applied: true, approval: durable() });
    await f.respond();
    expect(f.service.snapshot().requests[0].state).toBe("unavailable");
  });

  it("rejects concurrent clicks and never sends two decisions", async () => {
    const f = fixture();
    await f.service.refresh();
    f.requested();
    const read = deferred<unknown>();
    f.request.mockReturnValueOnce(read.promise);
    const first = f.respond();
    await expect(f.respond()).rejects.toThrow("no longer available");
    read.resolve([pending()]);
    await first;
    expect(f.request.mock.calls.filter(([method]) => method === "approval.resolve")).toHaveLength(
      1,
    );
  });

  it.each(["description", "proposalHash", "expiresAtMs"])(
    "does not resolve a changed %s",
    async (field) => {
      const f = fixture();
      await f.service.refresh();
      f.requested();
      const changed = pending();
      if (field === "description") changed.request.description = "Delete main agent";
      if (field === "proposalHash") changed.request.proposalHash = "b".repeat(64);
      if (field === "expiresAtMs") changed.expiresAtMs++;
      f.request.mockResolvedValueOnce([changed]);
      await expect(f.respond()).rejects.toThrow("changed");
      expect(f.request.mock.calls.some(([method]) => method === "approval.resolve")).toBe(false);
      expect(f.service.snapshot().requests[0].state).toBe("unavailable");
    },
  );

  it("requires a fresh review after a proposal is replaced", async () => {
    const f = fixture();
    await f.service.refresh();
    f.requested();
    const old = f.service.snapshot().requests[0];
    f.requested(pending(old.id, "A changed proposal"));
    await expect(
      f.service.respond({ id: old.id, reviewToken: old.reviewToken, decision: "allow-once" }),
    ).rejects.toThrow("no longer available");
  });

  it("binds the displayed facts to preflight and keeps snapshots immutable", async () => {
    const f = fixture();
    await f.service.refresh();
    const display = {
      contract: "microclaw.system-approval-display.v1",
      proposalHash: pending().request.proposalHash,
      operation: "create-agent",
      target: "Original",
      facts: [{ label: "workspace", value: "C:\\Work" }],
    };
    const row = { ...pending(), request: { ...pending().request, microclawDisplay: display } };
    f.requested(row);
    const snapshot = f.service.snapshot();
    snapshot.requests[0].display!.facts[0].value = "Changed outside service";
    expect(f.service.snapshot().requests[0].display?.facts[0].value).toBe("C:\\Work");
    f.request.mockResolvedValueOnce([
      {
        ...row,
        request: { ...row.request, microclawDisplay: { ...display, target: "Another agent" } },
      },
    ]);
    await expect(f.respond()).rejects.toThrow("changed");
    expect(f.request.mock.calls.some(([method]) => method === "approval.resolve")).toBe(false);
  });

  it("retains an approvable original proposal when summary metadata is absent or incompatible", async () => {
    const f = fixture();
    await f.service.refresh();
    const row = {
      ...pending(),
      request: {
        ...pending().request,
        microclawDisplay: {
          contract: "future-display.v2",
          operation: "unknown-operation",
          proposalHash: "b".repeat(64),
        },
      },
    };
    f.requested(row);
    expect(f.service.snapshot().requests[0]).toMatchObject({
      description: pending().request.description,
      state: "pending",
    });
    expect(f.service.snapshot().requests[0].display).toBeUndefined();
    await f.respond();
    expect(f.request).toHaveBeenLastCalledWith("approval.resolve", {
      id: pending().id,
      kind: "system-agent",
      decision: "allow-once",
    });
  });

  it.each(["denied", "expired", "cancelled"])(
    "respects a concurrent %s decision",
    async (status) => {
      const f = fixture();
      await f.service.refresh();
      f.requested();
      f.request
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce({ approval: durable(pending(), status) });
      await f.respond();
      expect(f.service.snapshot().requests[0].state).toBe(status);
      expect(f.request.mock.calls.some(([method]) => method === "approval.resolve")).toBe(false);
    },
  );

  it("checks the deadline again after async verification", async () => {
    const f = fixture();
    await f.service.refresh();
    f.requested();
    f.request.mockImplementationOnce(async () => {
      vi.setSystemTime(602_000);
      return [pending()];
    });
    await f.respond();
    expect(f.service.snapshot().requests[0].state).toBe("expired");
    expect(f.request.mock.calls.some(([method]) => method === "approval.resolve")).toBe(false);
  });

  it("never replays a decision after a lost response and recovers its recorded status", async () => {
    const f = fixture();
    await f.service.refresh();
    f.requested();
    f.request.mockResolvedValueOnce([pending()]).mockRejectedValueOnce(new Error("timeout"));
    await expect(f.respond()).rejects.toThrow("result unknown");
    expect(f.service.snapshot().requests[0].state).toBe("unavailable");
    f.request
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce({ approval: durable(pending(), "allowed") });
    await f.service.refresh();
    expect(f.service.snapshot().requests[0].state).toBe("approved");
    expect(f.request.mock.calls.filter(([method]) => method === "approval.resolve")).toHaveLength(
      1,
    );
  });

  it("discards verification from an old connection", async () => {
    const f = fixture();
    await f.service.refresh();
    f.requested();
    const read = deferred<unknown>();
    f.request.mockReturnValueOnce(read.promise);
    const result = f.respond().catch(() => undefined);
    f.service.disconnect();
    f.active.clear();
    f.client.connectionGeneration++;
    f.service.connect();
    await f.service.refresh();
    f.requested(pending("system-agent:new"));
    read.resolve([pending()]);
    await result;
    expect(f.service.snapshot().requests.map(({ id }) => id)).toEqual(["system-agent:new"]);
    expect(f.request.mock.calls.some(([method]) => method === "approval.resolve")).toBe(false);
  });

  it("invalidates an explicitly stopped client even without a disconnect callback", async () => {
    const f = fixture();
    await f.service.refresh();
    f.requested();
    const previous = f.service.snapshot();
    f.client.connected = false;
    expect(f.service.getSnapshot()).toMatchObject({ connected: false, requests: [] });
    expect(f.service.snapshot().revision).toBeGreaterThan(previous.revision);
    expect(f.request.mock.calls.some(([method]) => method === "approval.resolve")).toBe(false);
  });

  it("does not resurrect a resolved or dismissed approval from a stale list", async () => {
    const f = fixture();
    await f.service.refresh();
    const list = deferred<unknown>();
    f.request.mockReturnValueOnce(list.promise);
    const refresh = f.service.refresh();
    f.resolved({ decision: "deny" });
    list.resolve([pending()]);
    await refresh;
    expect(f.service.snapshot().requests).toEqual([]);
    f.requested();
    expect(f.service.snapshot().requests).toEqual([]);
  });

  it("does not overwrite a newer proposal with an older list", async () => {
    const f = fixture();
    await f.service.refresh();
    const list = deferred<unknown>();
    f.request.mockReturnValueOnce(list.promise);
    const refresh = f.service.refresh();
    f.requested(pending(pending().id, "Latest"));
    list.resolve([pending()]);
    await refresh;
    expect(f.service.snapshot().requests[0].description).toBe("Latest");
  });

  it("fails closed for malformed requests without changing exec approvals", async () => {
    const f = fixture();
    await f.service.refresh();
    for (const payload of [
      { ...pending(), id: "exec-id" },
      { ...pending(), request: { ...pending().request, proposalHash: "bad" } },
      {
        ...pending(),
        request: { ...pending().request, allowedDecisions: ["allow-always", "deny"] },
      },
    ])
      f.service.handleEvent({ event: "openclaw.approval.requested", payload });
    expect(f.service.snapshot().requests).toEqual([]);
    expect(f.service.handleEvent({ event: "exec.approval.requested", payload: pending() })).toBe(
      false,
    );
    await expect(
      f.service.respond({ id: "x", reviewToken: "x", decision: "allow-always" }),
    ).rejects.toThrow("Invalid");
  });

  it("keeps independent approvals queued and dismisses only a reviewed terminal item", async () => {
    const f = fixture();
    await f.service.refresh();
    f.requested();
    f.requested(pending("system-agent:two"));
    const entry = f.service.snapshot().requests[0];
    expect(() => f.service.dismiss(entry)).toThrow("cannot be dismissed");
    f.resolved({ decision: "deny" });
    f.service.dismiss(entry);
    expect(f.service.snapshot().requests.map(({ id }) => id)).toEqual(["system-agent:two"]);
  });
});

it("gates every IPC operation on the trusted main renderer", async () => {
  const f = fixture();
  await f.service.refresh();
  const handlers = new Map<string, (event: unknown, input: unknown) => unknown>();
  const trust = vi.fn(() => {
    throw new Error("untrusted");
  });
  registerSystemApprovalIpc(
    {
      handle: (name, handler) => {
        handlers.set(name, handler);
      },
    },
    f.service,
    trust,
  );
  for (const handler of handlers.values()) expect(() => handler({}, {})).toThrow("untrusted");
  expect(trust).toHaveBeenCalledTimes(4);
});
