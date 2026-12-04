import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerAgentDeletionIpc } from "./agent-deletion";

describe("desktop agent deletion", () => {
  const request = vi.fn();
  const release = vi.fn();
  const beginChange = vi.fn();
  const trusted = { mainFrame: true };
  const gateway = { connected: true, methods: ["agents.delete"], request };
  let handler: (event: unknown, input: unknown) => Promise<unknown>;

  beforeEach(() => {
    request.mockReset().mockResolvedValue({ ok: true, agentId: "bookkeeper", failed: [] });
    release.mockReset();
    beginChange.mockReset().mockReturnValue(release);
    gateway.connected = true;
    gateway.methods = ["agents.delete"];
    registerAgentDeletionIpc(
      {
        handle: (channel, callback) => {
          expect(channel).toBe("agents:delete");
          handler = callback;
        },
      },
      {
        assertTrusted: (event) => {
          if (event !== trusted) throw new Error("Untrusted renderer");
        },
        getGateway: () => gateway,
        beginChange,
      },
    );
  });

  it("uses native deletion for custom agents and explicitly preserves their files", async () => {
    await expect(handler(trusted, "bookkeeper")).resolves.toEqual({ agentId: "bookkeeper" });
    expect(request).toHaveBeenCalledExactlyOnceWith(
      "agents.delete",
      { agentId: "bookkeeper", deleteFiles: false },
      120_000,
    );
    expect(beginChange).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });

  it("rejects requests from a foreign renderer before accessing the Gateway", async () => {
    await expect(handler({}, "bookkeeper")).rejects.toThrow("Untrusted");
    expect(request).not.toHaveBeenCalled();
    expect(beginChange).not.toHaveBeenCalled();
  });

  it.each([
    "main",
    "MAIN",
    "",
    " bookkeeper",
    "../main",
    null,
    { agentId: "bookkeeper", deleteFiles: true },
  ])("rejects protected or invalid input %j", async (input) => {
    await expect(handler(trusted, input)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects disconnected, unsupported and conflicting changes without a write", async () => {
    gateway.connected = false;
    await expect(handler(trusted, "bookkeeper")).rejects.toThrow("not connected");
    gateway.connected = true;
    gateway.methods = [];
    await expect(handler(trusted, "bookkeeper")).rejects.toThrow("does not support");
    gateway.methods = ["agents.delete"];
    beginChange.mockImplementationOnce(() => {
      throw new Error("Another agent roster change is already in progress");
    });
    await expect(handler(trusted, "bookkeeper")).rejects.toThrow("already in progress");
    expect(request).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { ok: true, agentId: "different-agent" },
    { ok: true, agentId: "bookkeeper", purgeFailed: true },
    { ok: true, agentId: "bookkeeper", failed: [{ reason: "busy" }] },
  ])("does not report incomplete deletion as success: %j", async (result) => {
    request.mockResolvedValueOnce(result);
    await expect(handler(trusted, "bookkeeper")).rejects.toThrow("not confirmed complete");
    expect(release).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
  });

  it("preserves native safety errors and never retries a lost reply", async () => {
    request.mockRejectedValueOnce(new Error("Agent owns inherited credentials"));
    await expect(handler(trusted, "bookkeeper")).rejects.toThrow("inherited credentials");
    request.mockRejectedValueOnce(new Error("Request timed out"));
    await expect(handler(trusted, "bookkeeper")).rejects.toThrow("timed out");
    expect(request).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledTimes(2);
  });

  it("also deletes synthesized legacy aliases present in agents.list to prevent resurrection", async () => {
    gateway.methods = ["agents.delete", "agents.list"];
    request
      .mockResolvedValueOnce({ ok: true, agentId: "office-artisan", failed: [] })
      .mockResolvedValueOnce({ agents: [{ id: "main" }, { id: "painter" }] })
      .mockResolvedValueOnce({ ok: true, agentId: "painter", failed: [] });

    await expect(handler(trusted, "office-artisan")).resolves.toEqual({
      agentId: "office-artisan",
    });

    expect(request).toHaveBeenNthCalledWith(
      1,
      "agents.delete",
      { agentId: "office-artisan", deleteFiles: false },
      120_000,
    );
    expect(request).toHaveBeenNthCalledWith(2, "agents.list", undefined, 30_000);
    expect(request).toHaveBeenNthCalledWith(
      3,
      "agents.delete",
      { agentId: "painter", deleteFiles: false },
      120_000,
    );
    expect(release).toHaveBeenCalledOnce();
  });

  it("skips legacy alias deletion when no alias remains or when canonical deletion fails", async () => {
    gateway.methods = ["agents.delete", "agents.list"];
    request
      .mockResolvedValueOnce({ ok: true, agentId: "office-artisan", failed: [] })
      .mockResolvedValueOnce({ agents: [{ id: "main" }] });

    await expect(handler(trusted, "office-artisan")).resolves.toEqual({
      agentId: "office-artisan",
    });
    expect(request).toHaveBeenCalledTimes(2);

    request.mockReset().mockRejectedValueOnce(new Error("Agent owns inherited credentials"));
    await expect(handler(trusted, "office-artisan")).rejects.toThrow("inherited credentials");
    expect(request).toHaveBeenCalledOnce();
  });

  it("surfaces failure when companion legacy alias deletion is not confirmed", async () => {
    gateway.methods = ["agents.delete", "agents.list"];
    request
      .mockResolvedValueOnce({ ok: true, agentId: "office-artisan", failed: [] })
      .mockResolvedValueOnce({ agents: [{ id: "main" }, { id: "painter" }] })
      .mockResolvedValueOnce({ ok: true, agentId: "painter", purgeFailed: true });

    await expect(handler(trusted, "office-artisan")).rejects.toThrow("not confirmed complete");
    expect(release).toHaveBeenCalledOnce();
  });
});
