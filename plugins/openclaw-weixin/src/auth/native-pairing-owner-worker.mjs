import { runWithLocalStateOwner } from "openclaw/plugin-sdk/cli-state-owner";
import { withCommandProcessScope } from "openclaw/plugin-sdk/process-runtime";

// The parent supplies one pairing code over IPC; credentials never appear in argv.
if (typeof process.send !== "function")
  throw new Error("A native WeChat pairing parent is required");
const controller = new AbortController();
process.once("disconnect", () => controller.abort());
process.once("message", async (params) => {
  try {
    if (
      !params ||
      params.channel !== "openclaw-weixin" ||
      typeof params.accountId !== "string" ||
      !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(params.accountId) ||
      typeof params.code !== "string" ||
      !params.code.trim() ||
      Object.keys(params).some((key) => !["channel", "accountId", "code"].includes(key))
    )
      throw new Error("Invalid native WeChat pairing request");
    await withCommandProcessScope(() =>
      runWithLocalStateOwner({
        method: "channels.pairing.approve",
        params,
        target: "verified WeChat pairing request",
        scopes: ["operator.admin"],
        timeoutMs: 30_000,
        signal: controller.signal,
        assertTargetCurrent: () => {
          controller.signal.throwIfAborted();
          if (!process.connected) throw new Error("The pairing parent is no longer current");
        },
        runLocal: async () => {
          throw new Error("Native WeChat approval requires its running Gateway owner");
        },
      }),
    );
    process.send?.({ approved: true });
  } catch {
    process.exitCode = 1;
    process.send?.({ approved: false });
  } finally {
    if (process.connected) process.disconnect();
  }
});
