import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { resolveStateDir } from "../storage/state-dir.js";
import {
  getWeixinNativeState,
  nativeWeixinAccounts,
  safeWeixinAccountId,
  type WeixinAccountMap,
  type WeixinNativeState,
} from "./native-state.js";

type SavedFile = { relative: string; contents: string | null };
type Journal = {
  schema: 1;
  id: string;
  phase: "prepared" | "config-intent" | "committed";
  beforeAccounts: WeixinAccountMap;
  afterAccounts: WeixinAccountMap;
  beforeAllowFrom: Record<string, string[]>;
  expectedAllowFrom: Record<string, string[]>;
  intent?: { accountId: string; before: string[]; after: string[] };
  files: SavedFile[];
};

function stateRoot(): string {
  return path.join(resolveStateDir(), "openclaw-weixin");
}
export function weixinAccountTransitionPath(): string {
  return path.join(stateRoot(), "account-transition.json");
}
export function hasWeixinAccountTransition(): boolean {
  return fs.existsSync(weixinAccountTransitionPath());
}

function plainFile(filename: string): void {
  let cursor = filename;
  while (true) {
    if (fs.existsSync(cursor) && fs.lstatSync(cursor).isSymbolicLink())
      throw new Error("Linked WeChat account state requires recovery review");
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
}

function writeFile(filename: string, value: string | Buffer): void {
  plainFile(filename);
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = `${filename}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    fs.writeFileSync(fd, value);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(temporary, filename);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function save(journal: Journal): void {
  writeFile(weixinAccountTransitionPath(), JSON.stringify(journal));
}
function readPrivateRecord(filename: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(filename, "utf8"));
  } catch {
    throw new Error("WeChat recovery metadata is unreadable; preserve it for recovery");
  }
}
function markNativeStorage(): void {
  const filename = path.join(stateRoot(), "native-state.json");
  plainFile(filename);
  if (fs.existsSync(filename)) {
    const marker = readPrivateRecord(filename) as { contract?: string };
    if (!marker || marker.contract !== "microclaw.weixin-native-state.v1")
      throw new Error("Unrecognized WeChat storage version");
    return;
  }
  writeFile(filename, JSON.stringify({ contract: "microclaw.weixin-native-state.v1" }));
}
function entries(values: unknown): string[] {
  if (
    !Array.isArray(values) ||
    values.length > 10_000 ||
    values.some(
      (value) =>
        typeof value !== "string" || !value.trim() || value !== value.trim() || value === "*",
    )
  )
    throw new Error("Invalid native WeChat authorization set");
  return [...new Set(values)].sort();
}

function accountFile(relative: string): string {
  if (!/^accounts\/[A-Za-z0-9._@-]{1,190}\.json$/.test(relative) || relative.includes(".."))
    throw new Error("Invalid WeChat recovery file path");
  const filename = path.join(stateRoot(), ...relative.split("/"));
  plainFile(filename);
  return filename;
}

function load(): Journal | null {
  const filename = weixinAccountTransitionPath();
  if (!fs.existsSync(filename)) return null;
  plainFile(filename);
  if (fs.statSync(filename).size > 32 * 1024 * 1024)
    throw new Error("WeChat recovery record is too large");
  const value = readPrivateRecord(filename) as Journal;
  if (
    !value ||
    value.schema !== 1 ||
    typeof value.id !== "string" ||
    !["prepared", "config-intent", "committed"].includes(value.phase) ||
    !Array.isArray(value.files)
  )
    throw new Error("Invalid WeChat account recovery record");
  for (const map of [value.beforeAccounts, value.afterAccounts])
    nativeWeixinAccounts({ channels: { "openclaw-weixin": { accounts: map } } });
  for (const map of [value.beforeAllowFrom, value.expectedAllowFrom]) {
    if (!map || typeof map !== "object" || Array.isArray(map))
      throw new Error("Invalid WeChat recovery grants");
    for (const [id, values] of Object.entries(map)) {
      safeWeixinAccountId(id);
      entries(values);
    }
  }
  for (const file of value.files) {
    accountFile(file.relative);
    if (file.contents !== null && typeof file.contents !== "string")
      throw new Error("Invalid WeChat recovery payload");
  }
  if (value.intent) {
    safeWeixinAccountId(value.intent.accountId);
    entries(value.intent.before);
    entries(value.intent.after);
  }
  return value;
}

async function changeGrant(
  journal: Journal,
  accountId: string,
  userId: string,
  grant: boolean,
  native: WeixinNativeState,
): Promise<void> {
  const before = entries(await native.readAllowFrom(accountId));
  if (!isDeepStrictEqual(before, journal.expectedAllowFrom[accountId]))
    throw new Error("WeChat authorizations changed outside the account transaction");
  const after = entries(grant ? [...before, userId] : before.filter((entry) => entry !== userId));
  if (isDeepStrictEqual(before, after)) return;
  journal.intent = { accountId, before, after };
  save(journal);
  if (grant) await native.grant(accountId, userId);
  else await native.revoke(accountId, userId);
  if (!isDeepStrictEqual(entries(await native.readAllowFrom(accountId)), after))
    throw new Error("The native WeChat authorization change was not confirmed");
  journal.expectedAllowFrom[accountId] = after;
  delete journal.intent;
  save(journal);
}

async function syncGrants(
  journal: Journal,
  desired: Record<string, string[]>,
  native: WeixinNativeState,
): Promise<void> {
  // Delivery stays fenced by the journal. Admit required grants before revoking
  // previous ones so an unavailable approval route cannot erase the old owner.
  for (const [accountId, values] of Object.entries(desired)) {
    const wanted = entries(values);
    for (const value of wanted)
      if (!journal.expectedAllowFrom[accountId].includes(value))
        await changeGrant(journal, accountId, value, true, native);
  }
  for (const [accountId, values] of Object.entries(desired)) {
    const wanted = entries(values);
    for (const value of [...journal.expectedAllowFrom[accountId]])
      if (!wanted.includes(value)) await changeGrant(journal, accountId, value, false, native);
  }
}

async function recoverLocked(native: WeixinNativeState): Promise<void> {
  const journal = load();
  if (!journal) return;
  const accounts = await native.snapshotAccounts();
  if (
    !isDeepStrictEqual(accounts, journal.beforeAccounts) &&
    !isDeepStrictEqual(accounts, journal.afterAccounts)
  )
    throw new Error("WeChat configuration changed after interruption; automatic recovery refused");
  if (journal.phase === "committed") {
    if (!isDeepStrictEqual(accounts, journal.afterAccounts))
      throw new Error("Committed WeChat account configuration changed");
    markNativeStorage();
    fs.unlinkSync(weixinAccountTransitionPath());
    return;
  }
  for (const [id, expected] of Object.entries(journal.expectedAllowFrom)) {
    const current = entries(await native.readAllowFrom(id));
    if (isDeepStrictEqual(current, expected)) continue;
    if (journal.intent?.accountId === id && isDeepStrictEqual(current, journal.intent.after)) {
      journal.expectedAllowFrom[id] = current;
    } else throw new Error("WeChat grants changed after interruption; automatic recovery refused");
  }
  delete journal.intent;
  save(journal);
  await syncGrants(journal, journal.beforeAllowFrom, native);
  for (const file of journal.files) {
    const filename = accountFile(file.relative);
    if (file.contents === null) fs.rmSync(filename, { force: true });
    else writeFile(filename, Buffer.from(file.contents, "base64"));
  }
  if (!isDeepStrictEqual(accounts, journal.beforeAccounts))
    await native.replaceAccounts(journal.afterAccounts, journal.beforeAccounts);
  fs.unlinkSync(weixinAccountTransitionPath());
}

async function locked<T>(run: () => Promise<T>): Promise<T> {
  const { withFileLock } = await import("openclaw/plugin-sdk/file-lock");
  fs.mkdirSync(stateRoot(), { recursive: true, mode: 0o700 });
  const guard = path.join(stateRoot(), "account-transition.guard");
  plainFile(guard);
  const fd = fs.openSync(guard, "a", 0o600);
  fs.closeSync(fd);
  return withFileLock(
    guard,
    { retries: { retries: 20, factor: 1, minTimeout: 250, maxTimeout: 250 }, stale: 300_000 },
    run,
  );
}

export async function recoverWeixinAccountTransition(): Promise<void> {
  const native = getWeixinNativeState();
  const delegated = await native.delegateAccountChange?.("recover", {});
  if (delegated != null) return;
  await native.assertAccountMutationAllowed?.();
  await locked(() => recoverLocked(native));
}

export async function transitionWeixinAccount(params: {
  native: WeixinNativeState;
  configurationHash?: string | null;
  before: WeixinAccountMap;
  after: WeixinAccountMap;
  accountIds: string[];
  desiredAllowFrom(before: Record<string, string[]>): Record<string, string[]>;
  files: string[];
  changeFiles(): void;
  onPrepared(): void;
}): Promise<void> {
  const native = params.native;
  await locked(async () => {
    await recoverLocked(native);
    if (!isDeepStrictEqual(await native.snapshotAccounts(), params.before))
      throw new Error("WeChat account changed before the operation");
    const beforeAllowFrom: Record<string, string[]> = {};
    for (const id of params.accountIds) {
      safeWeixinAccountId(id);
      beforeAllowFrom[id] = entries(await native.readAllowFrom(id));
    }
    const files = [...new Set(params.files)].map((filename) => {
      const relative = path.relative(stateRoot(), filename).replaceAll("\\", "/");
      accountFile(relative);
      if (
        fs.existsSync(filename) &&
        (!fs.lstatSync(filename).isFile() || fs.statSync(filename).size > 8 * 1024 * 1024)
      )
        throw new Error("Unsupported WeChat credential recovery file");
      return {
        relative,
        contents: fs.existsSync(filename) ? fs.readFileSync(filename).toString("base64") : null,
      };
    });
    const journal: Journal = {
      schema: 1,
      id: randomUUID(),
      phase: "prepared",
      beforeAccounts: params.before,
      afterAccounts: params.after,
      beforeAllowFrom,
      expectedAllowFrom: structuredClone(beforeAllowFrom),
      files,
    };
    save(journal);
    try {
      params.onPrepared();
      await syncGrants(journal, params.desiredAllowFrom(structuredClone(beforeAllowFrom)), native);
      await native.assertAccountMutationAllowed?.();
      params.changeFiles();
      journal.phase = "config-intent";
      save(journal);
      await native.replaceAccounts(params.before, params.after, params.configurationHash);
      journal.phase = "committed";
      save(journal);
      markNativeStorage();
      fs.unlinkSync(weixinAccountTransitionPath());
    } catch (error) {
      try {
        await recoverLocked(native);
      } catch (recoveryError) {
        throw new AggregateError(
          [error, recoveryError],
          "WeChat account recovery is pending; delivery remains blocked",
          { cause: recoveryError },
        );
      }
      throw error;
    }
  });
}
