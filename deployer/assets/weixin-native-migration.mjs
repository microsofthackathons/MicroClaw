import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const CHANNEL = "openclaw-weixin";
const CONTRACT = "microclaw.weixin-native-migration.v1";
const STORAGE_CONTRACT = "microclaw.weixin-native-state.v1";
const reviewedVersions = new Set(["2026.10.5", "2026.10.10", "2026.11.13"]);
const digest = (data) => createHash("sha256").update(data).digest("hex");
const sorted = (values) => [...new Set(values)].sort();
const equal = (left, right) => JSON.stringify(left) === JSON.stringify(right);
function parsePrivateJson(bytes, label) {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
}

async function regular(filename) {
  let cursor = path.resolve(filename);
  while (true) {
    const stat = await fs.lstat(cursor).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (stat?.isSymbolicLink()) throw new Error("Linked WeChat migration input is not supported");
    if (cursor === path.resolve(filename) && stat && !stat.isFile())
      throw new Error("WeChat migration input is not a regular file");
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return fs.readFile(filename).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
}

function safeId(value, normalize) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.includes("..") ||
    !/[a-z0-9]/i.test(value) ||
    !/^[A-Za-z0-9._@-]{1,160}$/.test(value)
  )
    throw new Error("Invalid legacy WeChat account identifier");
  const id = normalize(value);
  if (id === "default" && value.trim().toLowerCase() !== "default")
    throw new Error("Ambiguous default WeChat account");
  if (
    !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id) ||
    ["__proto__", "prototype", "constructor"].includes(id)
  )
    throw new Error("Invalid normalized WeChat account identifier");
  return id;
}

function allowEntries(value) {
  if (
    !Array.isArray(value) ||
    value.some((entry) => typeof entry !== "string" || !entry.trim() || entry.trim() === "*")
  )
    throw new Error("WeChat migration requires explicit valid sender authorizations");
  return sorted(value.map((entry) => entry.trim()));
}

async function retire(item, receipt) {
  const bytes = await regular(item.source);
  if (!bytes) return;
  if (digest(bytes) !== item.sha256)
    throw new Error("Legacy WeChat state changed before retirement");
  const directory = path.join(path.dirname(receipt), "retired-weixin-state");
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const target = path.join(directory, path.basename(item.source));
  const previous = await regular(target);
  if (previous && digest(previous) !== item.sha256)
    throw new Error("Conflicting retired WeChat state");
  if (!previous) await fs.writeFile(target, bytes, { flag: "wx", mode: 0o600 });
  await fs.unlink(item.source);
}

export async function migrateWeixinNativeState({ mode, packageDir, stateDir, receipt }) {
  stateDir = path.resolve(stateDir);
  if (path.resolve(process.env.OPENCLAW_STATE_DIR ?? "") !== stateDir)
    throw new Error("Unexpected WeChat state directory");
  const metadata = JSON.parse(await fs.readFile(path.join(packageDir, "package.json"), "utf8"));
  if (metadata.name !== "openclaw" || !reviewedVersions.has(metadata.version))
    throw new Error("Unreviewed OpenClaw migration host");
  const require = createRequire(path.join(packageDir, "package.json"));
  const sdk = async (name) =>
    import(pathToFileURL(require.resolve(`openclaw/plugin-sdk/${name}`)).href);
  const { readConfigFileSnapshotForWrite, mutateConfigFile } = await sdk("config-mutation");
  const { normalizeAccountId } = await sdk("account-id");
  const { readChannelAllowFromStore } = await sdk("channel-pairing");
  const indexPath = path.join(stateDir, "openclaw-weixin", "accounts.json");
  const markerPath = path.join(stateDir, "openclaw-weixin", "native-state.json");
  const marker = await regular(markerPath);
  if (marker && parsePrivateJson(marker, "WeChat storage marker")?.contract !== STORAGE_CONTRACT)
    throw new Error("Unrecognized WeChat storage version");
  const pending = await regular(path.join(stateDir, "openclaw-weixin", "account-transition.json"));
  if (pending) throw new Error("A native WeChat account change needs recovery before upgrading");

  if (mode === "prepare") {
    const { snapshot } = await readConfigFileSnapshotForWrite({ observe: false });
    if (!snapshot.valid) throw new Error("Source configuration is invalid before WeChat migration");
    const channel = snapshot.sourceConfig.channels?.[CHANNEL] ?? {};
    if (marker && channel.accounts === undefined)
      throw new Error(
        "Native WeChat storage is missing its account registration; recovery review is required",
      );
    const configured = channel.accounts ?? {};
    if (!configured || typeof configured !== "object" || Array.isArray(configured))
      throw new Error("Invalid configured WeChat accounts");
    const indexBytes = await regular(indexPath);
    const index =
      indexBytes && !marker ? parsePrivateJson(indexBytes, "Legacy WeChat account index") : [];
    if (!Array.isArray(index)) throw new Error("Legacy WeChat account index is invalid");
    const aliases = new Map();
    for (const raw of [...index, ...Object.keys(configured)]) {
      const id = safeId(raw, normalizeAccountId);
      const previous = aliases.get(id);
      if (previous && previous !== raw) throw new Error("Ambiguous legacy WeChat account aliases");
      aliases.set(id, raw);
    }
    const accounts = {};
    const expected = {};
    const copies = [];
    for (const [id, raw] of aliases) {
      accounts[id] = configured[raw] ?? {};
      if (!accounts[id] || typeof accounts[id] !== "object" || Array.isArray(accounts[id]))
        throw new Error("Invalid legacy WeChat account configuration");
      const directory = path.join(stateDir, "openclaw-weixin", "accounts");
      const rawCandidates = sorted([
        raw,
        id,
        id.replace(/-im-bot$/, "@im.bot").replace(/-im-wechat$/, "@im.wechat"),
      ]);
      const credentials = [];
      for (const candidate of rawCandidates) {
        const bytes = await regular(path.join(directory, `${candidate}.json`));
        if (bytes)
          credentials.push({
            candidate,
            bytes,
            value: parsePrivateJson(bytes, "WeChat credentials"),
          });
      }
      if (
        !credentials.length ||
        credentials.some(
          ({ value }) => !value || typeof value.token !== "string" || !value.token.trim(),
        )
      )
        throw new Error("A registered WeChat account has no readable credential file");
      if (
        credentials.some(
          ({ value }) =>
            value.token !== credentials[0].value.token ||
            value.userId !== credentials[0].value.userId,
        )
      )
        throw new Error("Conflicting WeChat credential aliases require review");
      for (const suffix of [".json", ".sync.json", ".context-tokens.json"]) {
        const target = path.join(directory, `${id}${suffix}`);
        if (await regular(target)) continue;
        const source = path.join(directory, `${credentials[0].candidate}${suffix}`);
        const bytes = await regular(source);
        if (bytes) copies.push({ source, target, sha256: digest(bytes) });
      }
      expected[id] = allowEntries(await readChannelAllowFromStore(CHANNEL, process.env, id));
    }
    const credentialsDir = path.resolve(
      process.env.OPENCLAW_OAUTH_DIR?.trim() || path.join(stateDir, "credentials"),
    );
    const legacy = [];
    const stale = [];
    for (const name of await fs.readdir(credentialsDir).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return [];
    })) {
      if (!name.startsWith(`${CHANNEL}-`) || !name.endsWith("-allowFrom.json")) continue;
      const source = path.join(credentialsDir, name);
      const bytes = await regular(source);
      if (!bytes) throw new Error("A WeChat authorization file disappeared during migration");
      if (marker) {
        stale.push({ source, sha256: digest(bytes) });
        continue;
      }
      const raw = name.slice(CHANNEL.length + 1, -"-allowFrom.json".length);
      const id = safeId(raw, normalizeAccountId);
      if (!aliases.has(id))
        throw new Error("Legacy WeChat authorization has no registered account; migration refused");
      const value = parsePrivateJson(bytes, "Legacy WeChat authorization");
      if (value?.version !== 1) throw new Error("Unsupported legacy WeChat authorization format");
      expected[id] = sorted([...expected[id], ...allowEntries(value.allowFrom)]);
      const target = path.join(credentialsDir, `${CHANNEL}-${id}-allowFrom.json`);
      if (source !== target && (await regular(target)))
        throw new Error("Ambiguous legacy WeChat authorization filenames");
      legacy.push({ source, target, sha256: digest(bytes) });
    }
    const plan = {
      contract: CONTRACT,
      stateDir,
      sourceVersion: metadata.version,
      accounts,
      expected,
      legacy,
      copies,
      stale,
      nativeAuthoritative: Boolean(marker),
      index: indexBytes ? { source: indexPath, sha256: digest(indexBytes) } : null,
      requiresDoctor: legacy.length > 0,
    };
    await fs.writeFile(receipt, JSON.stringify(plan), { flag: "wx", mode: 0o600 });
    if (aliases.size || indexBytes) {
      await mutateConfigFile({
        base: "source",
        baseHash: snapshot.hash,
        afterWrite: { mode: "none", reason: "MicroClaw offline WeChat account migration" },
        mutate(config) {
          config.channels ??= {};
          const current = config.channels[CHANNEL] ?? {};
          config.channels[CHANNEL] = {
            ...current,
            accounts: Object.fromEntries(
              [...aliases].map(([id, raw]) => [
                id,
                current.accounts?.[raw] ?? current.accounts?.[id] ?? {},
              ]),
            ),
          };
        },
      });
    }
    if (marker) {
      for (const item of [...stale, ...(plan.index ? [plan.index] : [])])
        await retire(item, receipt);
    }
    for (const copy of copies) {
      const bytes = await regular(copy.source);
      if (!bytes || digest(bytes) !== copy.sha256)
        throw new Error("WeChat credentials changed during migration");
      await fs.writeFile(copy.target, bytes, { flag: "wx", mode: 0o600 });
    }
    for (const item of legacy) {
      if (item.source === item.target) continue;
      const bytes = await regular(item.source);
      if (!bytes || digest(bytes) !== item.sha256)
        throw new Error("WeChat authorizations changed during migration");
      await fs.writeFile(item.target, bytes, { flag: "wx", mode: 0o600 });
      await fs.unlink(item.source);
    }
    return { contract: CONTRACT, accountCount: aliases.size, requiresDoctor: plan.requiresDoctor };
  }
  if (mode !== "verify") throw new Error("Unknown WeChat migration phase");
  const plan = parsePrivateJson(await fs.readFile(receipt), "WeChat migration receipt");
  if (!plan || plan.contract !== CONTRACT || plan.stateDir !== stateDir)
    throw new Error("WeChat migration receipt does not match this state");
  const credentialsDir = path.resolve(
    process.env.OPENCLAW_OAUTH_DIR?.trim() || path.join(stateDir, "credentials"),
  );
  if (plan.index && plan.index.source !== indexPath)
    throw new Error("Unexpected legacy WeChat index path");
  for (const item of plan.legacy) {
    const name = path.basename(item.target);
    const id = safeId(
      name.slice(CHANNEL.length + 1, -"-allowFrom.json".length),
      normalizeAccountId,
    );
    if (
      path.dirname(item.target) !== credentialsDir ||
      name !== `${CHANNEL}-${id}-allowFrom.json` ||
      !Object.hasOwn(plan.expected, id)
    )
      throw new Error("Unexpected legacy WeChat authorization path");
  }
  const { snapshot } = await readConfigFileSnapshotForWrite({ observe: false });
  if (!snapshot.valid) throw new Error("Migrated WeChat configuration is invalid");
  for (const [id, expected] of Object.entries(plan.expected)) {
    safeId(id, normalizeAccountId);
    if (!Object.hasOwn(snapshot.sourceConfig.channels?.[CHANNEL]?.accounts ?? {}, id))
      throw new Error("Migrated WeChat registration is missing");
    if (!equal(allowEntries(await readChannelAllowFromStore(CHANNEL, process.env, id)), expected))
      throw new Error("Migrated WeChat authorizations do not match the recovery point");
  }
  for (const item of [
    ...plan.legacy.map((entry) => ({ source: entry.target, sha256: entry.sha256 })),
    ...(plan.index ? [plan.index] : []),
  ]) {
    await retire(item, receipt);
  }
  if (!marker && Object.hasOwn(snapshot.sourceConfig.channels?.[CHANNEL] ?? {}, "accounts")) {
    await fs.mkdir(path.dirname(markerPath), { recursive: true, mode: 0o700 });
    await fs.writeFile(markerPath, JSON.stringify({ contract: STORAGE_CONTRACT }), {
      flag: "wx",
      mode: 0o600,
    });
  }
  return { contract: CONTRACT, accountCount: Object.keys(plan.expected).length, verified: true };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const args = process.argv.slice(2);
    const option = (name) => {
      const index = args.indexOf(name);
      if (index < 0 || !args[index + 1]) throw new Error(`Missing ${name}`);
      return path.resolve(args[index + 1]);
    };
    const options = {
      mode: args[0],
      packageDir: option("--package"),
      stateDir: option("--state"),
      receipt: option("--receipt"),
    };
    const metadata = JSON.parse(
      await fs.readFile(path.join(options.packageDir, "package.json"), "utf8"),
    );
    if (metadata.name !== "openclaw" || !reviewedVersions.has(metadata.version))
      throw new Error("Unreviewed OpenClaw migration host");
    const require = createRequire(path.join(options.packageDir, "package.json"));
    const { withCommandProcessScope } = await import(
      pathToFileURL(require.resolve("openclaw/plugin-sdk/process-runtime")).href
    );
    if (typeof withCommandProcessScope !== "function")
      throw new Error("OpenClaw command lifecycle support is unavailable");
    const result = await withCommandProcessScope(() => migrateWeixinNativeState(options));
    process.stdout.write(JSON.stringify(result));
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
