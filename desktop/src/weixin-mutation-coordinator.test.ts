import { describe, expect, it, vi } from "vitest";
import { WeixinMutationCoordinator } from "./weixin-mutation-coordinator";
import { readFileSync } from "node:fs";
import path from "node:path";

describe("WeChat account mutation versus MXC activation", () => {
  it("excludes logins and MXC activation throughout a plugin hot update", async () => {
    const coordinator = new WeixinMutationCoordinator();
    let finish!: () => void;
    const change = coordinator.run(
      () => {},
      async () => {
        coordinator.beginPluginChange(false);
        try {
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
        } finally {
          coordinator.endPluginChange();
        }
      },
    );
    await expect(
      coordinator.run(
        () => {},
        async () => coordinator.beginQr(),
      ),
    ).rejects.toThrow("plugin update");
    expect(() => coordinator.assertActivationAvailable(false)).toThrow();
    finish();
    await change;
    expect(() => coordinator.assertActivationAvailable(false)).not.toThrow();
    await expect(
      coordinator.run(
        () => {},
        async () => {},
      ),
    ).resolves.toBeUndefined();
  });

  it("never uses plugin activation to discard an uncertain QR writer", () => {
    const coordinator = new WeixinMutationCoordinator();
    coordinator.beginQr();
    coordinator.qrUnconfirmed();
    expect(coordinator.loginRequiresRestart).toBe(true);
    expect(() => coordinator.beginPluginChange(false)).toThrow("may still be committing");
    coordinator.endPluginChange();
    expect(coordinator.loginRequiresRestart).toBe(true);
    coordinator.gatewayStopped();
    expect(coordinator.loginRequiresRestart).toBe(false);
  });

  it("rejects plugin changes during a CLI login", () => {
    const coordinator = new WeixinMutationCoordinator();
    expect(() => coordinator.beginPluginChange(true)).toThrow("current WeChat login");
  });

  it("does not carry a late cancellation failure into a replacement Gateway", () => {
    const coordinator = new WeixinMutationCoordinator();
    coordinator.beginQr();
    const epoch = coordinator.currentEpoch;
    coordinator.gatewayStopped();
    coordinator.qrUnconfirmed(epoch);
    expect(coordinator.loginRequiresRestart).toBe(false);
    expect(() => coordinator.assertActivationAvailable(false)).not.toThrow();
  });

  it("retains QR ownership when a plugin toggle is rejected", () => {
    const coordinator = new WeixinMutationCoordinator();
    coordinator.beginQr();
    expect(() => coordinator.beginPluginChange(false)).toThrow("may still be committing");
    expect(() => coordinator.requireQr()).not.toThrow();
  });

  it("uses the Off-mode guard and readiness-gated MXC path for account mutations", () => {
    const source = readFileSync(path.join(process.cwd(), "src", "main.ts"), "utf8");
    const accountChange = source.slice(
      source.indexOf("async function beginWindowsNodeMxcWeixinAccountChange("),
      source.indexOf("function getWeixinMutationLock("),
    );
    expect(accountChange).toContain("if (!isWindowsNodeMxcDesired())");
    expect(accountChange).toContain("assertWindowsNodeMxcConfigurationMutable()");
    expect(accountChange).toContain("requireEffectiveWindowsNodeMxc(true)");
    for (const action of ["set-enabled", "login"]) {
      const start = source.indexOf(`"plugin:weixin:${action}"`);
      const block = source.slice(start, start + 800);
      expect(block).toContain("weixinMutations.run(assertWindowsNodeMxcConfigurationMutable");
    }
    const qr = source.slice(
      source.indexOf('"plugin:weixin:login-qr-start"'),
      source.indexOf('"plugin:weixin:login-qr-wait"'),
    );
    expect(qr).toContain("assertTrustedRendererIpc(event)");
    expect(qr).toContain('await beginWindowsNodeMxcWeixinAccountChange("login")');
    expect(qr).toContain("weixinMutations.run(assertWeixinQrLoginMutable");
    const disconnect = source.slice(
      source.indexOf('"plugin:weixin:disconnect"'),
      source.indexOf("registerLocalModelHandlers", source.indexOf('"plugin:weixin:disconnect"')),
    );
    expect(disconnect).toContain("assertTrustedRendererIpc(event)");
    expect(disconnect).toContain('await beginWindowsNodeMxcWeixinAccountChange("disconnect")');
    expect(disconnect).toContain("guard ? () => guard.assertWaiting()");
    expect(disconnect.indexOf("weixinMutations.run(")).toBeLessThan(
      disconnect.indexOf('"weixin.account.disconnect"'),
    );
    const wait = source.slice(
      source.indexOf("async function waitForWeixinConnection"),
      source.indexOf("function getWeixinMutationLock"),
    );
    expect(wait).toMatch(/weixinMutations\s*\.run\(assertWeixinQrLoginMutable/);
    expect(wait).toContain("login.finish(");
    const begin = source.slice(
      source.indexOf("function beginWindowsNodeMxcLifecycleOperation"),
      source.indexOf("function endWindowsNodeMxcLifecycleOperation"),
    );
    expect(begin.indexOf("weixinMutations.assertActivationAvailable")).toBeLessThan(
      begin.indexOf("windowsNodeMxcSecurityTransitionInProgress = true"),
    );
  });

  it.each(["active", "transitioning"])(
    "rejects before writes/spawns/RPC when MXC is %s",
    async () => {
      const coordinator = new WeixinMutationCoordinator();
      const effects = vi.fn().mockResolvedValue(undefined);
      await expect(
        coordinator.run(() => {
          throw new Error("MXC locked");
        }, effects),
      ).rejects.toThrow("MXC locked");
      expect(effects).not.toHaveBeenCalled();
      expect(() => coordinator.assertActivationAvailable(false)).not.toThrow();
    },
  );

  it("acquires the account mutation fence synchronously, before its first await", async () => {
    const coordinator = new WeixinMutationCoordinator();
    let finish!: () => void;
    const operation = coordinator.run(
      () => {},
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    expect(() => coordinator.assertActivationAvailable(false)).toThrow("pending WeChat");
    finish();
    await operation;
    expect(() => coordinator.assertActivationAvailable(false)).not.toThrow();
  });

  it("holds QR ownership between polls, waits for cancellation drain, and refuses stale QR waits", async () => {
    const coordinator = new WeixinMutationCoordinator();
    coordinator.beginQr();
    expect(() => coordinator.assertActivationAvailable(false)).toThrow();
    let finish!: () => void;
    const poll = coordinator.run(
      () => {},
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const cancellation = coordinator.cancelQr();
    expect(() => coordinator.assertActivationAvailable(false)).toThrow();
    await expect(
      coordinator.run(
        () => {},
        async () => {},
      ),
    ).rejects.toThrow("cancellation");
    finish();
    await poll;
    await cancellation;
    expect(() => coordinator.requireQr()).toThrow("No current");
    expect(() => coordinator.assertActivationAvailable(false)).not.toThrow();
  });

  it("does not treat an unknown login outcome or a subsequent status as proof that a writer stopped", async () => {
    const coordinator = new WeixinMutationCoordinator();
    coordinator.beginQr();
    coordinator.qrUnconfirmed();
    coordinator.qrConnected();
    await expect(coordinator.cancelQr()).rejects.toThrow("may still be committing");
    expect(() => coordinator.assertActivationAvailable(false)).toThrow("restart the Gateway");
    expect(() => coordinator.beginQr()).toThrow("unconfirmed");
    coordinator.gatewayStopped();
    expect(() => coordinator.assertActivationAvailable(false)).not.toThrow();
  });

  it("also fences a running CLI login and releases rejected operations", async () => {
    const coordinator = new WeixinMutationCoordinator();
    expect(() => coordinator.assertActivationAvailable(true)).toThrow();
    await expect(
      coordinator.run(
        () => {},
        async () => {
          throw new Error("failed");
        },
      ),
    ).rejects.toThrow("failed");
    expect(() => coordinator.assertActivationAvailable(false)).not.toThrow();
  });

  it("releases a known negative QR start followed by known failed CLI fallback", async () => {
    const coordinator = new WeixinMutationCoordinator();
    await coordinator.run(
      () => {},
      async () => {
        coordinator.beginQr();
        coordinator.settleKnownQrStart(false);
        return { ok: false, error: "No QR login is available" };
      },
    );
    await coordinator.run(
      () => {},
      async () => {
        coordinator.prepareCliLogin();
        return { ok: false, error: "OpenClaw CLI not found" };
      },
    );
    expect(() => coordinator.requireQr()).toThrow("No current");
    expect(() => coordinator.assertActivationAvailable(false)).not.toThrow();
    await coordinator.cancelQr();
    expect(() => coordinator.assertActivationAvailable(false)).not.toThrow();
  });

  it("requires explicit cancellation before replacing a valid pending QR login with CLI", async () => {
    const coordinator = new WeixinMutationCoordinator();
    coordinator.beginQr();
    coordinator.settleKnownQrStart(true);
    await expect(
      coordinator.run(
        () => {},
        async () => {
          coordinator.prepareCliLogin();
        },
      ),
    ).rejects.toThrow("may still be committing");
    expect(() => coordinator.assertActivationAvailable(false)).toThrow();
    await coordinator.cancelQr();
    await coordinator.run(
      () => {},
      async () => {
        coordinator.prepareCliLogin();
      },
    );
    expect(() => coordinator.assertActivationAvailable(false)).not.toThrow();
  });

  it("keeps an uncertain QR start fenced through failed fallback and cancel until its Gateway stops", async () => {
    const coordinator = new WeixinMutationCoordinator();
    await coordinator.run(
      () => {},
      async () => {
        coordinator.beginQr();
        coordinator.qrUnconfirmed();
      },
    );
    await expect(
      coordinator.run(
        () => {},
        async () => {
          coordinator.prepareCliLogin();
        },
      ),
    ).rejects.toThrow("may still be committing");
    coordinator.settleKnownQrStart(false);
    await expect(coordinator.cancelQr()).rejects.toThrow("may still be committing");
    expect(() => coordinator.assertActivationAvailable(false)).toThrow();
    coordinator.gatewayStopped();
    expect(() => coordinator.assertActivationAvailable(false)).not.toThrow();
  });

  it("does not clear a known failed QR attempt until every possible writer drains", async () => {
    const coordinator = new WeixinMutationCoordinator();
    coordinator.beginQr();
    let finish!: () => void;
    const writer = coordinator.run(
      () => {},
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    await coordinator.run(
      () => {},
      async () => {
        coordinator.settleKnownQrStart(false);
        expect(() => coordinator.prepareCliLogin()).toThrow("may still be committing");
      },
    );
    expect(() => coordinator.assertActivationAvailable(false)).toThrow();
    finish();
    await writer;
    expect(() => coordinator.assertActivationAvailable(false)).not.toThrow();
  });

  it("ignores late outcomes from the stopped Gateway without clearing a new QR attempt", () => {
    const coordinator = new WeixinMutationCoordinator();
    const oldEpoch = coordinator.beginQr();
    coordinator.gatewayStopped();
    coordinator.qrUnconfirmed(oldEpoch);
    expect(() => coordinator.assertActivationAvailable(false)).not.toThrow();
    coordinator.beginQr();
    coordinator.settleKnownQrStart(false, oldEpoch);
    coordinator.qrConnected(oldEpoch);
    expect(() => coordinator.assertActivationAvailable(false)).toThrow();
  });
});
