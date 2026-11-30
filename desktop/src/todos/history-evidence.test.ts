import { expect, it, vi } from "vitest";
import { GatewayClient } from "../gateway-client";
vi.mock("../device-identity", () => ({
  loadOrCreateDeviceIdentity: () => ({
    deviceId: "fixture",
    publicKey: "fixture",
    privateKey: "fixture",
  }),
  signDevicePayload: vi.fn(),
}));

it("bounds optional Goal tool evidence reads while keeping ordinary history requests unchanged", async () => {
  const client = new GatewayClient({
    port: 1,
    token: "fixture",
    onDisconnected() {},
    onAuthError() {},
  });
  const request = vi.spyOn(client, "request").mockResolvedValue({ messages: [] });
  await client.loadHistory("agent:main:main");
  expect(request).toHaveBeenCalledWith("chat.history", {
    sessionKey: "agent:main:main",
    limit: 200,
  });
  request.mockClear();
  await expect(
    client.loadHistory("agent:main:main", { toolResultMaxChars: 131073 }),
  ).rejects.toThrow(/limit/);
  expect(request).not.toHaveBeenCalled();
  request
    .mockResolvedValueOnce({ messages: [], hasMore: true, nextOffset: 1 })
    .mockResolvedValueOnce({ messages: [] });
  await client.loadHistory("agent:main:main", { toolResultMaxChars: 32768 });
  for (const [, params] of request.mock.calls)
    expect(params).toMatchObject({ maxChars: 32768, toolResultMaxChars: 32768 });
});
