import { isDeepStrictEqual } from "node:util";
import type { OpenClawConfig, PluginRuntime } from "openclaw/plugin-sdk/core";
import { approveWeixinPairingWithOwner } from "./native-pairing-owner.js";

export const WEIXIN_CHANNEL_ID = "openclaw-weixin";
export type WeixinAccountMap = Record<string, Record<string, unknown>>;

export function safeWeixinAccountId(value: unknown): string {
  if (
    typeof value !== "string" ||
    value !== value.trim().toLowerCase() ||
    !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value) ||
    value.includes("..") ||
    ["__proto__", "constructor", "prototype"].includes(value)
  )
    throw new Error("A canonical WeChat account ID is required");
  return value;
}

export function nativeWeixinAccounts(config: unknown): WeixinAccountMap {
  const channel = (config as OpenClawConfig | undefined)?.channels?.[WEIXIN_CHANNEL_ID];
  const accounts = (channel as { accounts?: unknown } | undefined)?.accounts;
  if (accounts === undefined) return {};
  if (!accounts || typeof accounts !== "object" || Array.isArray(accounts))
    throw new Error("Native WeChat account configuration is invalid");
  for (const [id, value] of Object.entries(accounts)) {
    safeWeixinAccountId(id);
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("Native WeChat account configuration is invalid");
  }
  return structuredClone(accounts) as WeixinAccountMap;
}

export interface WeixinNativeState {
  assertAccountMutationAllowed?(): Promise<void>;
  channelConfig?(): Record<string, unknown>;
  delegateAccountChange?(
    action: "replace" | "disconnect" | "recover",
    params: Record<string, unknown>,
  ): Promise<unknown | null>;
  requestActivation?(accountId: string): Promise<void>;
  accounts(): WeixinAccountMap;
  snapshotAccounts(): Promise<WeixinAccountMap>;
  snapshotRegistration?(): Promise<{ accounts: WeixinAccountMap; hash: string | null }>;
  replaceAccounts(
    before: WeixinAccountMap,
    after: WeixinAccountMap,
    expectedHash?: string | null,
  ): Promise<void>;
  readAllowFrom(accountId: string): Promise<string[]>;
  grant(accountId: string, userId: string): Promise<void>;
  revoke(accountId: string, userId: string): Promise<void>;
}

let nativeState: WeixinNativeState | undefined;

/** Bound by native plugin registration, never by a message or RPC payload. */
export function bindWeixinNativeState(state: WeixinNativeState): void {
  nativeState = state;
}

export function getWeixinNativeState(): WeixinNativeState {
  if (!nativeState) throw new Error("The native WeChat state service is unavailable");
  return nativeState;
}

export function createWeixinNativeState(runtime: PluginRuntime): WeixinNativeState {
  const snapshotRegistration = async () => {
    const { readConfigFileSnapshotForWrite } = await import("openclaw/plugin-sdk/config-mutation");
    const { snapshot } = await readConfigFileSnapshotForWrite({ observe: false });
    if (!snapshot.valid) throw new Error("Native configuration is not valid for an account change");
    return { accounts: nativeWeixinAccounts(snapshot.sourceConfig), hash: snapshot.hash ?? null };
  };
  const assertAccountMutationAllowed = async () => {
    const { getPluginRuntimeGatewayRequestScope } =
      await import("openclaw/plugin-sdk/plugin-runtime");
    const scope = getPluginRuntimeGatewayRequestScope();
    scope?.signal?.throwIfAborted();
    scope?.assertSystemOwnerCurrent?.();
    if (
      !scope?.client?.connect.scopes?.includes("operator.admin") ||
      scope.hasCurrentClientAuthority?.() === false
    )
      throw new Error("WeChat account changes require a current administrator request");
  };
  const readAllowFrom = (accountId: string) =>
    runtime.channel.pairing.readAllowFromStore({
      channel: WEIXIN_CHANNEL_ID,
      accountId: safeWeixinAccountId(accountId),
    });
  return {
    assertAccountMutationAllowed,
    channelConfig: () =>
      structuredClone(runtime.config.current().channels?.[WEIXIN_CHANNEL_ID] ?? {}) as Record<
        string,
        unknown
      >,
    async delegateAccountChange(action, params) {
      const { getPluginRuntimeGatewayRequestScope } =
        await import("openclaw/plugin-sdk/plugin-runtime");
      const scope = getPluginRuntimeGatewayRequestScope();
      if ((await runtime.gateway.isAvailable()) && scope?.context?.localEmbedded !== true) {
        await assertAccountMutationAllowed();
        return null;
      }
      const { runWithLocalStateOwner } = await import("openclaw/plugin-sdk/cli-state-owner");
      const method = `weixin.account.${action}`;
      return runWithLocalStateOwner({
        method,
        params,
        target: "native WeChat account change",
        scopes: ["operator.admin"],
        timeoutMs: 120_000,
        onForeignOwner: ({ requestOwner }) => requestOwner(method, params),
        runLocal: async () => {
          throw new Error("Native WeChat account changes require a running local Gateway");
        },
      });
    },
    accounts: () => nativeWeixinAccounts(runtime.config.current()),
    snapshotRegistration,
    snapshotAccounts: async () => (await snapshotRegistration()).accounts,
    async replaceAccounts(before, after, expectedHash) {
      await assertAccountMutationAllowed();
      await runtime.config.mutateConfigFile({
        base: "source",
        ...(typeof expectedHash === "string" ? { baseHash: expectedHash } : {}),
        afterWrite: { mode: "auto" },
        mutate(config, context) {
          if (expectedHash !== undefined && context.previousHash !== expectedHash)
            throw new Error("Configuration changed during WeChat login; start a new login");
          if (!isDeepStrictEqual(nativeWeixinAccounts(config), before))
            throw new Error("WeChat account configuration changed during the operation");
          config.channels ??= {};
          const current = config.channels[WEIXIN_CHANNEL_ID] ?? {};
          config.channels[WEIXIN_CHANNEL_ID] = {
            ...current,
            accounts: structuredClone(after),
            channelConfigUpdatedAt: new Date().toISOString(),
          };
        },
      });
    },
    readAllowFrom,
    async requestActivation(accountId) {
      await assertAccountMutationAllowed();
      const params = { channel: WEIXIN_CHANNEL_ID, accountId: safeWeixinAccountId(accountId) };
      const result = await runtime.gateway.request<{
        started?: boolean;
        outcome?: { status?: string };
      }>("channels.start", params, { timeoutMs: 30_000 });
      if (result.started !== true && result.outcome?.status !== "handed-off")
        throw new Error("WeChat channel did not accept the activation request");
    },
    async grant(accountId, userId) {
      await assertAccountMutationAllowed();
      safeWeixinAccountId(accountId);
      if (!userId.trim() || userId !== userId.trim() || userId === "*")
        throw new Error("An explicit verified WeChat sender is required");
      if ((await readAllowFrom(accountId)).includes(userId)) return;
      const request = await runtime.channel.pairing.upsertPairingRequest({
        channel: WEIXIN_CHANNEL_ID,
        accountId,
        id: userId,
      });
      const params = { channel: WEIXIN_CHANNEL_ID, accountId, code: request.code };
      const { runWithLocalStateOwner } = await import("openclaw/plugin-sdk/cli-state-owner");
      const { getPluginRuntimeGatewayRequestScope } =
        await import("openclaw/plugin-sdk/plugin-runtime");
      const scope = getPluginRuntimeGatewayRequestScope();
      const assertCurrent = () => {
        scope?.signal?.throwIfAborted();
        scope?.assertSystemOwnerCurrent?.();
        if (scope?.hasCurrentClientAuthority?.() === false)
          throw new Error("WeChat account caller is no longer current");
      };
      // In the Gateway process the owner router invokes runLocal. The bounded
      // helper has no local database owner and routes approval back via RPC,
      // letting the public SDK supply expectedOwnerId without a private import.
      await runWithLocalStateOwner({
        method: "channels.pairing.approve",
        params,
        target: "verified WeChat pairing request",
        scopes: ["operator.admin"],
        timeoutMs: 30_000,
        signal: scope?.signal,
        assertTargetCurrent: assertCurrent,
        runLocal: async () =>
          approveWeixinPairingWithOwner(params, { signal: scope?.signal, assertCurrent }),
      });
      if (!(await readAllowFrom(accountId)).includes(userId))
        throw new Error("Native WeChat authorization was not confirmed");
    },
    async revoke(accountId, userId) {
      await assertAccountMutationAllowed();
      await runtime.channel.pairing.removeAllowFromStoreEntry({
        channel: WEIXIN_CHANNEL_ID,
        accountId: safeWeixinAccountId(accountId),
        entry: userId,
      });
    },
  };
}
