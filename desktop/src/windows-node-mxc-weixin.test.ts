import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  clearInheritedWindowsNodeMxcWeixinEnvironment,
  getWindowsNodeMxcWeixinEnvironment,
  preflightWindowsNodeMxcWeixinAuthorization,
  prepareWindowsNodeMxcWeixinContext,
  readWindowsNodeMxcWeixinAllowedSenders,
  releaseWindowsNodeMxcWeixinIngress,
  resolveStoredWindowsNodeMxcWeixinAccountPath,
  revokeWindowsNodeMxcWeixinIngress,
  WINDOWS_NODE_MXC_INGRESS_RELEASE_CONTRACT,
  WINDOWS_NODE_MXC_WEIXIN_ENVIRONMENT_KEYS,
  WINDOWS_NODE_MXC_WEIXIN_MEDIA_POLICY_CONTRACT,
} from "./windows-node-mxc-weixin";

describe("Windows Node MXC WeChat lifecycle", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  it("binds ingress release and media roots to one Gateway generation and policy", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "microclaw-weixin-"));
    roots.push(root);
    const selected = path.join(root, "selected");
    fs.mkdirSync(selected);
    const context = prepareWindowsNodeMxcWeixinContext(
      root,
      "generation-1",
      "a".repeat(64),
      [{ path: selected, access: "rw" }],
      true,
    );

    expect(fs.existsSync(context.releasePath)).toBe(false);
    const environment = getWindowsNodeMxcWeixinEnvironment(context);
    expect(environment.MICROCLAW_MXC_INGRESS_RELEASE_TOKEN).toBe(context.releaseToken);
    expect(environment.MICROCLAW_MXC_WEIXIN_REMOTE_APPROVAL_PIPE).toBe(context.remoteApprovalPipe);
    expect(environment.MICROCLAW_MXC_WEIXIN_REMOTE_APPROVAL_TOKEN).toBe(
      context.remoteApprovalToken,
    );
    expect(Object.keys(environment).sort()).toEqual(
      [...WINDOWS_NODE_MXC_WEIXIN_ENVIRONMENT_KEYS].sort(),
    );
    const policy = JSON.parse(
      Buffer.from(environment.MICROCLAW_MXC_WEIXIN_MEDIA_POLICY, "base64").toString("utf8"),
    );
    expect(policy).toMatchObject({
      contract: WINDOWS_NODE_MXC_WEIXIN_MEDIA_POLICY_CONTRACT,
      gatewayGeneration: "generation-1",
      policyFingerprint: "a".repeat(64),
      strictNoHostFallback: true,
      inboundRoot: context.inboundRoot,
      outboundTempRoot: context.outboundTempRoot,
    });
    expect(policy.approvedRoots).toEqual([
      { path: selected, access: "rw", purpose: "selected-folder" },
      { path: context.inboundRoot, access: "ro", purpose: "weixin-inbound" },
    ]);

    releaseWindowsNodeMxcWeixinIngress(context);
    expect(JSON.parse(fs.readFileSync(context.releasePath, "utf8"))).toMatchObject({
      contract: WINDOWS_NODE_MXC_INGRESS_RELEASE_CONTRACT,
      gatewayGeneration: "generation-1",
      policyFingerprint: "a".repeat(64),
      token: context.releaseToken,
    });
    revokeWindowsNodeMxcWeixinIngress(context);
    expect(fs.existsSync(context.releasePath)).toBe(false);
  });

  it("scrubs inherited app-owned WeChat transport variables before fresh injection", () => {
    const environment = Object.fromEntries(
      WINDOWS_NODE_MXC_WEIXIN_ENVIRONMENT_KEYS.map((key) => [key, "attacker-controlled"]),
    );
    environment.UNRELATED = "preserved";
    clearInheritedWindowsNodeMxcWeixinEnvironment(environment);
    expect(environment).toEqual({ UNRELATED: "preserved" });
  });

  it("uses native grants and never repairs them from a stored owner or legacy file", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "microclaw-weixin-native-auth-"));
    roots.push(root);
    const accountsDir = path.join(root, "openclaw-weixin/accounts");
    fs.mkdirSync(accountsDir, { recursive: true });
    const credentialsDir = path.join(root, "credentials");
    fs.mkdirSync(credentialsDir);
    fs.writeFileSync(
      path.join(accountsDir, "owner-im-bot.json"),
      JSON.stringify({ token: "token", userId: "owner@im.wechat" }),
    );
    const legacy = path.join(credentialsDir, "openclaw-weixin-owner-im-bot-allowFrom.json");
    const original = JSON.stringify({ version: 1, allowFrom: ["owner@im.wechat"] });
    fs.writeFileSync(legacy, original);
    const config = {
      plugins: { entries: { "openclaw-weixin": { enabled: true } } },
      channels: { "openclaw-weixin": { accounts: { "owner-im-bot": {} } } },
    };
    await expect(
      preflightWindowsNodeMxcWeixinAuthorization({
        stateDir: root,
        config,
        readAllowFromStore: async () => [],
      }),
    ).rejects.toThrow("Native WeChat owner authorization is missing");
    expect(fs.readFileSync(legacy, "utf8")).toBe(original);
    await expect(
      preflightWindowsNodeMxcWeixinAuthorization({
        stateDir: root,
        config,
        readAllowFromStore: async () => ["owner@im.wechat"],
      }),
    ).resolves.toEqual({ migratedAccountIds: [] });
    expect(fs.readFileSync(legacy, "utf8")).toBe(original);
  });

  it("resolves legacy credential aliases without treating them as authorization", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "microclaw-weixin-legacy-"));
    roots.push(root);
    const directory = path.join(root, "openclaw-weixin/accounts");
    fs.mkdirSync(directory, { recursive: true });
    const legacy = path.join(directory, "owner@im.wechat.json");
    fs.writeFileSync(legacy, JSON.stringify({ userId: "owner@im.wechat" }));
    expect(resolveStoredWindowsNodeMxcWeixinAccountPath(root, "owner-im-wechat")).toBe(legacy);
    await expect(
      readWindowsNodeMxcWeixinAllowedSenders({
        accountId: "owner-im-wechat",
        readAllowFromStore: async () => [],
      }),
    ).resolves.toEqual([]);
  });

  it("accepts an empty native account map after disconnect", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "microclaw-weixin-disconnected-"));
    roots.push(root);
    const config = {
      plugins: { entries: { "openclaw-weixin": { enabled: true } } },
      channels: { "openclaw-weixin": { accounts: {} } },
    };
    await expect(
      preflightWindowsNodeMxcWeixinAuthorization({
        stateDir: root,
        config,
        readAllowFromStore: async () => {
          throw new Error("No account should be read");
        },
      }),
    ).resolves.toEqual({ migratedAccountIds: [] });
  });
});
