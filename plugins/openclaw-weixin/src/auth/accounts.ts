import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import type { OpenClawConfig } from "openclaw/plugin-sdk/core";

import { resolveStateDir } from "../storage/state-dir.js";
import { deleteQuoteCacheForAccount } from "../messaging/quote-store.js";
import { getWeixinNativeState, nativeWeixinAccounts, safeWeixinAccountId } from "./native-state.js";
import { hasWeixinAccountTransition, transitionWeixinAccount } from "./account-transition.js";
import { logger } from "../util/logger.js";

export const DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
export const CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";

// ---------------------------------------------------------------------------
// Account ID compatibility (legacy raw ID → normalized ID)
// ---------------------------------------------------------------------------

/**
 * Pattern-based reverse of normalizeWeixinAccountId for known weixin ID suffixes.
 * Used only as a compatibility fallback when loading accounts / sync bufs stored
 * under the old raw ID.
 * e.g. "b0f5860fdecb-im-bot" → "b0f5860fdecb@im.bot"
 */
export function deriveRawAccountId(normalizedId: string): string | undefined {
  if (normalizedId.endsWith("-im-bot")) {
    return `${normalizedId.slice(0, -7)}@im.bot`;
  }
  if (normalizedId.endsWith("-im-wechat")) {
    return `${normalizedId.slice(0, -10)}@im.wechat`;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Account index (persistent list of registered account IDs)
// ---------------------------------------------------------------------------

function resolveWeixinStateDir(): string {
  return path.join(resolveStateDir(), "openclaw-weixin");
}

/** Account registration is owned by OpenClaw's channel configuration. */
export function listConfiguredWeixinAccountIds(): string[] {
  try {
    return Object.keys(getWeixinNativeState().accounts());
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Account store (per-account credential files)
// ---------------------------------------------------------------------------

/** Unified per-account data: token + baseUrl in one file. */
export type WeixinAccountData = {
  token?: string;
  savedAt?: string;
  baseUrl?: string;
  /** Last linked Weixin user id from QR login (optional). */
  userId?: string;
};

function resolveAccountsDir(): string {
  return path.join(resolveWeixinStateDir(), "accounts");
}

function resolveAccountPath(accountId: string): string {
  if (!/^[A-Za-z0-9._@-]{1,160}$/.test(accountId) || accountId.includes(".."))
    throw new Error("An unsafe WeChat credential path was refused");
  return path.join(resolveAccountsDir(), `${accountId}.json`);
}

function atomicWriteFile(filePath: string, data: string | Buffer): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = path.join(dir, `.${path.basename(filePath)}.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tempPath, data);
    fs.renameSync(tempPath, filePath);
  } finally {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Already promoted or never created.
    }
  }
}

function readAccountFile(filePath: string): WeixinAccountData | null {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, "utf-8")) as WeixinAccountData;
    }
  } catch {
    // ignore
  }
  return null;
}

function loadStoredWeixinAccountFile(accountId: string): WeixinAccountData | null {
  const primary = readAccountFile(resolveAccountPath(accountId));
  if (primary) return primary;
  const rawId = deriveRawAccountId(accountId);
  return rawId ? readAccountFile(resolveAccountPath(rawId)) : null;
}

/** Load account data by ID, with compatibility fallbacks. */
export function loadWeixinAccount(accountId: string): WeixinAccountData | null {
  return loadStoredWeixinAccountFile(accountId);
}

/**
 * Persist account data after QR login (merges into existing file).
 * - token: overwritten when provided.
 * - baseUrl: stored when non-empty; resolveWeixinAccount falls back to DEFAULT_BASE_URL.
 * - userId: set when `update.userId` is provided; omitted from file when cleared to empty.
 */
export function saveWeixinAccount(
  accountId: string,
  update: { token?: string; baseUrl?: string; userId?: string },
): void {
  const dir = resolveAccountsDir();
  fs.mkdirSync(dir, { recursive: true });

  const existing = loadWeixinAccount(accountId) ?? {};

  const token = update.token?.trim() || existing.token;
  const baseUrl = update.baseUrl?.trim() || existing.baseUrl;
  const userId =
    update.userId !== undefined
      ? update.userId.trim() || undefined
      : existing.userId?.trim() || undefined;

  const data: WeixinAccountData = {
    ...(token ? { token, savedAt: new Date().toISOString() } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(userId ? { userId } : {}),
  };

  const filePath = resolveAccountPath(accountId);
  atomicWriteFile(filePath, JSON.stringify(data, null, 2));
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // best-effort
  }
}

export interface ReplaceWeixinAccountResult {
  accountId: string;
  userId: string;
  replacedAccounts: Array<{ accountId: string; userId?: string }>;
  activationRequested?: boolean;
}

const accountChangeListeners = new Set<() => void>();

export function onWeixinAccountChanged(listener: () => void): () => void {
  accountChangeListeners.add(listener);
  return () => accountChangeListeners.delete(listener);
}

export function watchWeixinAccountState(listener: () => void): () => void {
  const watchers: Array<ReturnType<typeof fs.watch>> = [];
  for (const directory of [resolveStateDir(), resolveWeixinStateDir(), resolveAccountsDir()]) {
    try {
      fs.mkdirSync(directory, { recursive: true });
      watchers.push(
        fs.watch(directory, { persistent: false }, () => {
          listener();
        }),
      );
    } catch (error) {
      logger.warn(`watchWeixinAccountState: failed to watch ${directory}: ${String(error)}`);
    }
  }
  return () => {
    for (const watcher of watchers) watcher.close();
  };
}

function accountArtifactPaths(accountId: string): string[] {
  safeWeixinAccountId(accountId);
  const ids = [accountId, deriveRawAccountId(accountId)].filter((id): id is string => Boolean(id));
  return ids.flatMap((id) =>
    [".json", ".sync.json", ".context-tokens.json"].map((suffix) =>
      path.join(resolveAccountsDir(), `${id}${suffix}`),
    ),
  );
}

function notifyAccountChanged(): void {
  for (const listener of [...accountChangeListeners]) {
    try {
      listener();
    } catch (error) {
      logger.warn(`WeChat account-change listener failed: ${String(error)}`);
    }
  }
}

/** Fail closed when a running provider no longer owns the sole authenticated account. */
export function isActiveWeixinAccount(
  accountId: string,
  expectedToken?: string,
  expectedWirePeer?: string,
): boolean {
  try {
    const normalizedId = normalizeAccountId(accountId);
    if (hasWeixinAccountTransition()) return false;
    const accounts = getWeixinNativeState().accounts();
    const indexedIds = Object.keys(accounts);
    if (accounts[normalizedId]?.enabled === false) return false;
    if (indexedIds.length !== 1 || normalizeAccountId(indexedIds[0]) !== normalizedId) {
      return false;
    }
    if (
      expectedWirePeer !== undefined &&
      (accountId !== normalizedId || indexedIds[0] !== normalizedId)
    )
      return false;
    const account =
      expectedWirePeer === undefined
        ? loadStoredWeixinAccountFile(indexedIds[0])
        : readAccountFile(resolveAccountPath(normalizedId));
    const token = account?.token?.trim();
    return Boolean(
      account &&
      token &&
      account.userId?.trim() &&
      (expectedToken === undefined || token === expectedToken.trim()) &&
      (expectedWirePeer === undefined || account.userId === expectedWirePeer),
    );
  } catch {
    return false;
  }
}

/** Commit credentials, native account registration and native grants together. */
export async function replaceWeixinAccount(
  input: {
    accountId: string;
    token: string;
    baseUrl?: string;
    userId: string;
    expectedConfigHash?: string | null;
  },
  onClearContextTokens?: (accountId: string) => void,
): Promise<ReplaceWeixinAccountResult> {
  const native = getWeixinNativeState();
  const delegated = await native.delegateAccountChange?.("replace", input);
  if (delegated != null) return delegated as ReplaceWeixinAccountResult;
  if (fs.existsSync(path.join(resolveWeixinStateDir(), "accounts.json")))
    throw new Error("Legacy WeChat accounts must be migrated by the installer before signing in");
  if (!/[a-z0-9]/i.test(input.accountId) || input.accountId.includes(".."))
    throw new Error("A valid WeChat account ID is required");
  const accountId = safeWeixinAccountId(normalizeAccountId(input.accountId));
  if (accountId === "default" && input.accountId.trim().toLowerCase() !== "default")
    throw new Error("An invalid WeChat account cannot fall back to the default account");
  const token = input.token.trim();
  const userId = input.userId.trim();
  if (!token || !userId || userId === "*")
    throw new Error("A complete authenticated WeChat identity is required");
  const registration = await native.snapshotRegistration?.();
  if (input.expectedConfigHash !== undefined && registration?.hash !== input.expectedConfigHash)
    throw new Error("Configuration changed during WeChat login; start a new login");
  const before = registration?.accounts ?? (await native.snapshotAccounts());
  const existingIds = Object.keys(before);
  const removedIds = existingIds.filter((id) => id !== accountId);
  const priorOwner = loadStoredWeixinAccountFile(accountId)?.userId?.trim();
  const replacedAccounts = removedIds.map((id) => ({
    accountId: id,
    ...(loadStoredWeixinAccountFile(id)?.userId?.trim()
      ? { userId: loadStoredWeixinAccountFile(id)!.userId!.trim() }
      : {}),
  }));
  const affected = [...new Set([...existingIds, accountId])];
  await transitionWeixinAccount({
    configurationHash: registration?.hash,
    native,
    before,
    after: { [accountId]: before[accountId] ?? {} },
    accountIds: affected,
    desiredAllowFrom: (current) =>
      Object.fromEntries(
        affected.map((id) => [
          id,
          id === accountId
            ? [...new Set([...(priorOwner === userId ? current[id] : []), userId])]
            : [],
        ]),
      ),
    files: affected.flatMap(accountArtifactPaths),
    onPrepared: notifyAccountChanged,
    changeFiles() {
      saveWeixinAccount(accountId, { token, baseUrl: input.baseUrl, userId });
      const rawId = deriveRawAccountId(accountId);
      if (rawId) {
        for (const suffix of [".sync.json", ".context-tokens.json"]) {
          const alias = path.join(resolveAccountsDir(), `${rawId}${suffix}`);
          const canonical = path.join(resolveAccountsDir(), `${accountId}${suffix}`);
          if (fs.existsSync(alias) && !fs.existsSync(canonical))
            atomicWriteFile(canonical, fs.readFileSync(alias));
        }
        for (const suffix of [".json", ".sync.json", ".context-tokens.json"])
          fs.rmSync(path.join(resolveAccountsDir(), `${rawId}${suffix}`), { force: true });
      }
      for (const id of removedIds) clearWeixinAccount(id, { strict: true });
    },
  });
  for (const id of removedIds) {
    try {
      deleteQuoteCacheForAccount(id);
    } catch (error) {
      logger.warn(`WeChat quote cleanup failed: ${String(error)}`);
    }
    try {
      onClearContextTokens?.(id);
    } catch (error) {
      logger.warn(`WeChat context cleanup failed: ${String(error)}`);
    }
  }
  notifyAccountChanged();
  let activationRequested: boolean | undefined;
  if (native.requestActivation) {
    try {
      await native.requestActivation(accountId);
      activationRequested = true;
    } catch (error) {
      activationRequested = false;
      logger.warn(`WeChat account committed; activation is pending: ${String(error)}`);
    }
  }
  return {
    accountId,
    userId,
    replacedAccounts,
    ...(activationRequested !== undefined ? { activationRequested } : {}),
  };
}

/** Credential/protocol file cleanup, called only inside the account transaction. */
function clearWeixinAccount(accountId: string, options: { strict?: boolean } = {}): void {
  for (const filename of accountArtifactPaths(accountId)) {
    try {
      fs.unlinkSync(filename);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      if (options.strict) throw error;
      logger.warn(`WeChat credential cleanup failed: ${String(error)}`);
    }
  }
}

export async function disconnectWeixinAccount(
  accountId: string,
  onClearContextTokens?: (accountId: string) => void,
): Promise<{ cleared: boolean; loggedOut: boolean }> {
  const native = getWeixinNativeState();
  const delegated = await native.delegateAccountChange?.("disconnect", { accountId });
  if (delegated != null) return delegated as { cleared: boolean; loggedOut: boolean };
  if (fs.existsSync(path.join(resolveWeixinStateDir(), "accounts.json")))
    throw new Error("Legacy WeChat accounts must be migrated before disconnecting");
  if (!/[a-z0-9]/i.test(accountId) || accountId.includes(".."))
    throw new Error("A valid WeChat account ID is required");
  const id = safeWeixinAccountId(normalizeAccountId(accountId));
  if (id === "default" && accountId.trim().toLowerCase() !== "default")
    throw new Error("An invalid WeChat account cannot fall back to the default account");
  const registration = await native.snapshotRegistration?.();
  const before = registration?.accounts ?? (await native.snapshotAccounts());
  const after = { ...before };
  delete after[id];
  await transitionWeixinAccount({
    native,
    configurationHash: registration?.hash,
    before,
    after,
    accountIds: [id],
    desiredAllowFrom: () => ({ [id]: [] }),
    files: accountArtifactPaths(id),
    onPrepared: notifyAccountChanged,
    changeFiles: () => clearWeixinAccount(id, { strict: true }),
  });
  try {
    deleteQuoteCacheForAccount(id);
  } catch (error) {
    logger.warn(`WeChat quote cleanup failed: ${String(error)}`);
  }
  try {
    onClearContextTokens?.(id);
  } catch (error) {
    logger.warn(`WeChat context cleanup failed: ${String(error)}`);
  }
  notifyAccountChanged();
  return { cleared: true, loggedOut: true };
}

/** Resolve transport settings through the native runtime config snapshot. */
function loadRouteTagSection(): Record<string, unknown> | null {
  try {
    return getWeixinNativeState().channelConfig?.() ?? null;
  } catch {
    return null;
  }
}

export function loadConfigRouteTag(accountId?: string): string | undefined {
  const section = loadRouteTagSection();
  if (!section) return undefined;
  if (accountId) {
    const accounts = section.accounts as Record<string, Record<string, unknown>> | undefined;
    const tag = accounts?.[accountId]?.routeTag;
    if (typeof tag === "number") return String(tag);
    if (typeof tag === "string" && tag.trim()) return tag.trim();
  }
  if (typeof section.routeTag === "number") return String(section.routeTag);
  return typeof section.routeTag === "string" && section.routeTag.trim()
    ? section.routeTag.trim()
    : undefined;
}

/**
 * Read `botAgent` from `channels.openclaw-weixin.botAgent` in openclaw.json.
 * Returns the raw configured string (caller is responsible for sanitization)
 * or undefined when not set. Reads the current native channel configuration.
 */
export function loadConfigBotAgent(): string | undefined {
  const section = loadRouteTagSection();
  if (!section) return undefined;
  const value = section.botAgent;
  return typeof value === "string" && value.trim() ? value : undefined;
}

// ---------------------------------------------------------------------------
// Account resolution (merge config + stored credentials)
// ---------------------------------------------------------------------------

export type ResolvedWeixinAccount = {
  accountId: string;
  baseUrl: string;
  cdnBaseUrl: string;
  token?: string;
  enabled: boolean;
  /** true when a token has been obtained via QR login. */
  configured: boolean;
  name?: string;
};

type WeixinAccountConfig = {
  name?: string;
  enabled?: boolean;
  cdnBaseUrl?: string;
  /** Optional SKRouteTag source; read from openclaw.json when `accountId` is passed to `loadConfigRouteTag`. */
  routeTag?: number | string;
};

type WeixinSectionConfig = WeixinAccountConfig & {
  accounts?: Record<string, WeixinAccountConfig>;
  /** Updated with the native account registration transaction. */
  channelConfigUpdatedAt?: string;
};

/** OpenClaw channel configuration is the only account registration source. */
export function listWeixinAccountIds(cfg: OpenClawConfig): string[] {
  return Object.keys(nativeWeixinAccounts(cfg));
}

/** Resolve a weixin account by ID, merging config and stored credentials. */
export function resolveWeixinAccount(
  cfg: OpenClawConfig,
  accountId?: string | null,
): ResolvedWeixinAccount {
  const raw = accountId?.trim();
  if (!raw) {
    throw new Error("weixin: accountId is required (no default account)");
  }
  const id = normalizeAccountId(raw);
  const section = cfg.channels?.["openclaw-weixin"] as WeixinSectionConfig | undefined;
  const accountCfg: WeixinAccountConfig = section?.accounts?.[id] ?? section ?? {};

  const accountData = loadWeixinAccount(id);
  const token = accountData?.token?.trim() || undefined;
  const stateBaseUrl = accountData?.baseUrl?.trim() || "";

  return {
    accountId: id,
    baseUrl: stateBaseUrl || DEFAULT_BASE_URL,
    cdnBaseUrl: accountCfg.cdnBaseUrl?.trim() || CDN_BASE_URL,
    token,
    enabled: accountCfg.enabled !== false,
    configured: Boolean(token) && !hasWeixinAccountTransition(),
    name: accountCfg.name?.trim() || undefined,
  };
}
