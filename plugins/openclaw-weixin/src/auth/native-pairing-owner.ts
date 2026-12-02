import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

/** Use a separate process so the public CLI router selects the Gateway's RPC path. */
export async function approveWeixinPairingWithOwner(
  params: { channel: string; accountId: string; code: string },
  authority: { signal?: AbortSignal; assertCurrent(): void },
): Promise<void> {
  authority.assertCurrent();
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_COMPILE_CACHE;
  delete env.ELECTRON_RUN_AS_NODE;
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("./native-pairing-owner-worker.mjs", import.meta.url))],
      {
        env,
        windowsHide: true,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      },
    );
    let confirmed = false;
    let failure: Error | undefined;
    const stop = (error: unknown) => {
      failure ??= error instanceof Error ? error : new Error("WeChat pairing authority expired");
      child.kill();
    };
    const check = () => {
      try {
        authority.signal?.throwIfAborted();
        authority.assertCurrent();
      } catch (error) {
        stop(error);
      }
    };
    const onAbort = () => stop(new Error("WeChat pairing request was cancelled"));
    authority.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(
      () => stop(new Error("WeChat pairing owner did not settle in time")),
      35_000,
    );
    const monitor = setInterval(check, 100);
    child.once("spawn", () => {
      check();
      if (!failure)
        child.send(params, (error) => {
          if (error) stop(error);
        });
    });
    child.once("message", (message) => {
      if (
        message &&
        typeof message === "object" &&
        "approved" in message &&
        message.approved === true
      )
        confirmed = true;
      else failure ??= new Error("The Gateway did not confirm native WeChat pairing approval");
    });
    child.once("error", (error) => {
      failure ??= error;
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      clearInterval(monitor);
      authority.signal?.removeEventListener("abort", onAbort);
      if (failure) {
        reject(failure);
        return;
      }
      if (code !== 0 || !confirmed) {
        reject(new Error("The native WeChat pairing helper did not complete"));
        return;
      }
      try {
        authority.assertCurrent();
        resolve();
      } catch (error) {
        reject(error);
      }
    });
  });
}
