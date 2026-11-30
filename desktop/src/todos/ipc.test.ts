import { expect, it, vi } from "vitest";
import { registerTodoIpc } from "./ipc";
it("forwards only named Todo methods and rejects disconnected requests", async () => {
  const handlers = new Map<string, (event: unknown, params: unknown) => Promise<unknown>>();
  const gateway = { connected: true, request: vi.fn().mockResolvedValue({ items: [] }) };
  registerTodoIpc(
    {
      handle: (name, handler) => {
        handlers.set(name, handler);
      },
    },
    () => gateway,
  );
  await handlers.get("todos:list")!(null, "specialist");
  expect(gateway.request).toHaveBeenCalledWith("microclaw.todos.list", { agentId: "specialist" });
  gateway.connected = false;
  await expect(handlers.get("todos:add")!(null, {})).rejects.toThrow(/not connected/);
  expect(handlers.size).toBe(4);
});
