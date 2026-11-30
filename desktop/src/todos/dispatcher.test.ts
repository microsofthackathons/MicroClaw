import { expect, it, vi } from "vitest";
import { TodoDispatcher, type TodoGateway } from "./dispatcher";

function fixture(channel = "webchat") {
  const delivery = {
    id: "delivery",
    agentId: "main",
    sessionKey: "agent:main:main",
    route:
      channel === "webchat"
        ? { channel, to: "agent:main:main" }
        : { channel, accountId: "account", to: "owner" },
    message: "Todo reminder",
  };
  const request = vi.fn(
    async (method: string): Promise<unknown> =>
      method === "microclaw.todos.claim" || method === "microclaw.todos.prepare"
        ? { delivery }
        : { ok: true },
  );
  const gateway = {
    connected: true,
    connectionGeneration: 1,
    methods: ["microclaw.todos.claim"],
    request: request as TodoGateway["request"],
  };
  return { delivery, request, gateway, dispatcher: new TodoDispatcher(() => gateway) };
}
it("uses native main-session injection without a model call", async () => {
  const f = fixture();
  await f.dispatcher.tick();
  expect(f.request.mock.calls.map((c) => c[0])).toEqual([
    "microclaw.todos.claim",
    "sessions.patch",
    "microclaw.todos.prepare",
    "chat.inject",
    "microclaw.todos.settle",
  ]);
  expect(f.request).toHaveBeenCalledWith("microclaw.todos.settle", {
    id: "delivery",
    status: "sent",
  });
});
it("sends plain text to the captured phone account and recipient", async () => {
  const f = fixture("openclaw-weixin");
  await f.dispatcher.tick();
  expect(f.request).toHaveBeenCalledWith("send", {
    channel: "openclaw-weixin",
    accountId: "account",
    to: "owner",
    sessionKey: "agent:main:main",
    message: "Todo reminder",
    idempotencyKey: "microclaw-todo:delivery",
  });
});
it("does not send a completed reminder invalidated before prepare", async () => {
  const f = fixture();
  f.request.mockImplementation(async (method) =>
    method === "microclaw.todos.prepare" ? { delivery: null } : { delivery: f.delivery },
  );
  await f.dispatcher.tick();
  expect(f.request.mock.calls.map((c) => c[0])).not.toContain("chat.inject");
});
it("records uncertain transport failure without retrying or reporting delivered", async () => {
  const f = fixture();
  f.request.mockImplementation(async (method) => {
    if (method === "send") throw new Error("Connection lost");
    return {
      delivery: {
        ...f.delivery,
        route: { channel: "openclaw-weixin", accountId: "account", to: "owner" },
      },
    };
  });
  await f.dispatcher.tick();
  expect(f.request).toHaveBeenCalledWith("microclaw.todos.settle", {
    id: "delivery",
    status: "unknown",
  });
  expect(f.request.mock.calls.filter((c) => c[0] === "send")).toHaveLength(1);
});
it("does not continue across a Gateway generation change or application shutdown", async () => {
  const f = fixture();
  f.request.mockImplementation(async () => {
    f.gateway.connectionGeneration++;
    return { delivery: f.delivery };
  });
  await f.dispatcher.tick();
  expect(f.request).toHaveBeenCalledTimes(1);
  f.dispatcher.stop();
  await f.dispatcher.tick();
  expect(f.request).toHaveBeenCalledTimes(1);
});
