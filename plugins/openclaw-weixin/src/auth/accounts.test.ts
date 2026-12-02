import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isActiveWeixinAccount,
  listConfiguredWeixinAccountIds,
  loadWeixinAccount,
  replaceWeixinAccount,
  disconnectWeixinAccount,
  onWeixinAccountChanged,
  watchWeixinAccountState,
} from "./accounts.js";
import {
  bindWeixinNativeState,
  type WeixinAccountMap,
  type WeixinNativeState,
} from "./native-state.js";
import {
  hasWeixinAccountTransition,
  recoverWeixinAccountTransition,
  weixinAccountTransitionPath,
} from "./account-transition.js";

vi.mock("openclaw/plugin-sdk/file-lock", () => ({
  withFileLock: async (_path: string, _options: unknown, run: () => Promise<unknown>) => run(),
}));

describe("native WeChat account transactions", () => {
  let stateDir: string;
  let accounts: WeixinAccountMap;
  let grants: Record<string, string[]>;
  let native: WeixinNativeState;
  const previousState = process.env.OPENCLAW_STATE_DIR;
  const filename = (id: string, suffix = ".json") =>
    path.join(stateDir, "openclaw-weixin/accounts", id + suffix);
  function seed(id: string, owner: string, token = "old-token") {
    fs.mkdirSync(path.dirname(filename(id)), { recursive: true });
    fs.writeFileSync(filename(id), JSON.stringify({ token, userId: owner }));
    accounts[id] = {};
    grants[id] = [owner];
  }
  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "weixin-native-account-"));
    process.env.OPENCLAW_STATE_DIR = stateDir;
    accounts = {};
    grants = {};
    native = {
      accounts: () => structuredClone(accounts),
      snapshotAccounts: async () => structuredClone(accounts),
      async replaceAccounts(before, after) {
        expect(accounts).toEqual(before);
        accounts = structuredClone(after);
      },
      readAllowFrom: async (id) => [...(grants[id] ?? [])],
      async grant(id, user) {
        grants[id] = [...new Set([...(grants[id] ?? []), user])].sort();
      },
      async revoke(id, user) {
        grants[id] = (grants[id] ?? []).filter((entry) => entry !== user);
      },
    };
    bindWeixinNativeState(native);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (previousState === undefined) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = previousState;
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  it("keeps same-owner native grants and protocol state without recreating legacy files", async () => {
    seed("same-im-bot", "owner");
    grants["same-im-bot"].push("paired");
    fs.writeFileSync(filename("same-im-bot", ".sync.json"), "sync");
    await replaceWeixinAccount({ accountId: "same@im.bot", token: "new-token", userId: "owner" });
    expect(listConfiguredWeixinAccountIds()).toEqual(["same-im-bot"]);
    expect(grants["same-im-bot"].sort()).toEqual(["owner", "paired"]);
    expect(loadWeixinAccount("same-im-bot")?.token).toBe("new-token");
    expect(fs.readFileSync(filename("same-im-bot", ".sync.json"), "utf8")).toBe("sync");
    expect(fs.existsSync(path.join(stateDir, "openclaw-weixin/accounts.json"))).toBe(false);
    expect(fs.existsSync(path.join(stateDir, "credentials"))).toBe(false);
  });
  it("revokes the old account and blocks delivery throughout replacement", async () => {
    seed("old-im-bot", "old-owner");
    const observed: boolean[] = [];
    const unsubscribe = onWeixinAccountChanged(() => {
      if (hasWeixinAccountTransition()) observed.push(isActiveWeixinAccount("old-im-bot"));
    });
    try {
      const result = await replaceWeixinAccount({
        accountId: "new@im.bot",
        token: "new-token",
        userId: "new-owner",
      });
      expect(result.replacedAccounts).toEqual([{ accountId: "old-im-bot", userId: "old-owner" }]);
      expect(observed).toEqual([false]);
      expect(accounts).toEqual({ "new-im-bot": {} });
      expect(grants["old-im-bot"]).toEqual([]);
      expect(grants["new-im-bot"]).toEqual(["new-owner"]);
      expect(fs.existsSync(filename("old-im-bot"))).toBe(false);
      expect(isActiveWeixinAccount("new-im-bot", "new-token")).toBe(true);
      expect(isActiveWeixinAccount("new-im-bot", "old-token")).toBe(false);
    } finally {
      unsubscribe();
    }
  });
  it("does not carry a previous owner's grants across the same bot identity", async () => {
    seed("same-im-bot", "old-owner");
    grants["same-im-bot"].push("old-friend");
    await replaceWeixinAccount({
      accountId: "same-im-bot",
      token: "new-token",
      userId: "new-owner",
    });
    expect(grants["same-im-bot"]).toEqual(["new-owner"]);
  });
  it("restores native grants and credentials when file cleanup fails", async () => {
    seed("old-im-bot", "old-owner");
    const sync = filename("old-im-bot", ".sync.json");
    fs.writeFileSync(sync, "sync");
    const unlink = fs.unlinkSync;
    vi.spyOn(fs, "unlinkSync").mockImplementation((target) => {
      if (target === sync) throw new Error("cleanup denied");
      return unlink(target);
    });
    await expect(
      replaceWeixinAccount({ accountId: "new-im-bot", token: "new-token", userId: "new-owner" }),
    ).rejects.toThrow("cleanup denied");
    expect(accounts).toEqual({ "old-im-bot": {} });
    expect(grants["old-im-bot"]).toEqual(["old-owner"]);
    expect(grants["new-im-bot"]).toEqual([]);
    expect(loadWeixinAccount("old-im-bot")?.token).toBe("old-token");
    expect(fs.existsSync(filename("new-im-bot"))).toBe(false);
    expect(hasWeixinAccountTransition()).toBe(false);
  });
  it("retains a recovery journal instead of overwriting unrelated authorization changes", async () => {
    seed("old-im-bot", "old-owner");
    const grant = native.grant;
    vi.spyOn(native, "grant").mockImplementation(async (id, user) => {
      await grant(id, user);
      grants[id].push("external-approval");
    });
    await expect(
      replaceWeixinAccount({ accountId: "new-im-bot", token: "new-token", userId: "new-owner" }),
    ).rejects.toThrow("recovery is pending");
    expect(hasWeixinAccountTransition()).toBe(true);
    expect(isActiveWeixinAccount("old-im-bot")).toBe(false);
    expect(grants["new-im-bot"]).toContain("external-approval");
  });
  it("recovers a config commit interrupted before its journal could be finalized", async () => {
    seed("old-im-bot", "old-owner");
    const old = fs.readFileSync(filename("old-im-bot")).toString("base64");
    accounts = { "new-im-bot": {} };
    grants = { "old-im-bot": [], "new-im-bot": ["new-owner"] };
    fs.unlinkSync(filename("old-im-bot"));
    fs.writeFileSync(
      filename("new-im-bot"),
      JSON.stringify({ token: "new-token", userId: "new-owner" }),
    );
    fs.writeFileSync(
      weixinAccountTransitionPath(),
      JSON.stringify({
        schema: 1,
        id: "interrupted",
        phase: "config-intent",
        beforeAccounts: { "old-im-bot": {} },
        afterAccounts: { "new-im-bot": {} },
        beforeAllowFrom: { "old-im-bot": ["old-owner"], "new-im-bot": [] },
        expectedAllowFrom: grants,
        files: [
          { relative: "accounts/old-im-bot.json", contents: old },
          { relative: "accounts/new-im-bot.json", contents: null },
        ],
      }),
    );
    await recoverWeixinAccountTransition();
    expect(accounts).toEqual({ "old-im-bot": {} });
    expect(grants).toEqual({ "old-im-bot": ["old-owner"], "new-im-bot": [] });
    expect(loadWeixinAccount("old-im-bot")?.token).toBe("old-token");
    expect(hasWeixinAccountTransition()).toBe(false);
  });
  it("disconnects through native revocation without touching another channel", async () => {
    seed("owner-im-bot", "owner");
    grants.other = ["other-owner"];
    await disconnectWeixinAccount("owner-im-bot");
    expect(accounts).toEqual({});
    expect(grants["owner-im-bot"]).toEqual([]);
    expect(grants.other).toEqual(["other-owner"]);
    expect(fs.existsSync(filename("owner-im-bot"))).toBe(false);
  });
  it("requires installer migration instead of deleting a legacy account index", async () => {
    seed("owner-im-bot", "owner");
    const index = path.join(stateDir, "openclaw-weixin/accounts.json");
    fs.writeFileSync(index, '["owner-im-bot"]');
    await expect(
      replaceWeixinAccount({ accountId: "new-im-bot", token: "new-token", userId: "new-owner" }),
    ).rejects.toThrow("migrated by the installer");
    expect(fs.readFileSync(index, "utf8")).toBe('["owner-im-bot"]');
    expect(grants["owner-im-bot"]).toEqual(["owner"]);
  });
});
