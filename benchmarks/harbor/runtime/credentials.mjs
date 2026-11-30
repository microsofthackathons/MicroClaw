import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cases } from "./cases.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const bridge = fileURLToPath(
  new URL("../support/credentials/protect-test-secrets.ps1", import.meta.url),
);
const protection = "windows-dpapi-current-user";
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
export const credentialPaths = [
  ...new Set([
    "model.apiKey",
    ...Object.values(cases).flatMap((task) => task.credentialPaths ?? []),
  ]),
];
for (const name of credentialPaths) {
  if (
    !/^[a-zA-Z][a-zA-Z0-9]*(?:\.[a-zA-Z][a-zA-Z0-9]*)+$/.test(name) ||
    name.split(".").some((part) => ["__proto__", "prototype", "constructor"].includes(part))
  )
    throw new Error("INVALID_CREDENTIAL_DECLARATION");
}
const fail = (code = "CREDENTIAL_STORE_UNAVAILABLE") => new Error(code);
const get = (value, name) =>
  name
    .split(".")
    .reduce((row, key) => (record(row) && Object.hasOwn(row, key) ? row[key] : undefined), value);
function set(value, name, next) {
  const keys = name.split(".");
  const leaf = keys.pop();
  let parent = value;
  for (const key of keys) {
    if (!record(parent[key])) throw fail("CREDENTIAL_FORMAT_INVALID");
    parent = parent[key];
  }
  parent[leaf] = next;
}

async function dpapiTransform(action, input) {
  if (process.platform !== "win32") throw fail("CREDENTIAL_PROTECTION_UNAVAILABLE");
  if (Buffer.byteLength(input) > 2 * 1024 * 1024) throw fail();
  return new Promise((resolve, reject) => {
    const executable = path.join(
      process.env.SystemRoot || "C:\\Windows",
      "System32/WindowsPowerShell/v1.0/powershell.exe",
    );
    const child = spawn(
      executable,
      ["-NoProfile", "-NonInteractive", "-File", bridge, "-Action", action],
      {
        windowsHide: true,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let output = "",
      bytes = 0,
      failed = false;
    child.stdout.setEncoding("utf8");
    const stop = () => {
      failed = true;
      child.kill();
    };
    const timer = setTimeout(stop, 15000);
    child.stdout.on("data", (chunk) => {
      bytes += Buffer.byteLength(chunk, "utf8");
      if (bytes > 2 * 1024 * 1024) stop();
      else output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > 2 * 1024 * 1024) stop();
    });
    child.stdin.on("error", () => {
      failed = true;
    });
    child.on("error", () => {
      clearTimeout(timer);
      reject(fail("CREDENTIAL_PROTECTION_UNAVAILABLE"));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (failed || code !== 0) reject(fail());
      else resolve(output);
    });
    child.stdin.end(input, "utf8");
  });
}
export const dpapi = {
  async protect(bytes) {
    const value = (await dpapiTransform("Protect", bytes.toString("utf8"))).trim();
    if (!value || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4) throw fail();
    return Buffer.from(value, "base64");
  },
  async unprotect(bytes) {
    return Buffer.from(await dpapiTransform("Unprotect", bytes.toString("base64")), "utf8");
  },
};

async function configPath(filename) {
  if (typeof filename !== "string" || !path.isAbsolute(filename))
    throw fail("CREDENTIAL_PATH_INVALID");
  const stat = await fs.lstat(filename);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024)
    throw fail("CREDENTIAL_PATH_INVALID");
  const resolved = await fs.realpath(filename);
  const relative = path.relative(root, resolved);
  if (!relative || (!relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)))
    throw fail("CREDENTIAL_PATH_INVALID");
  return resolved;
}
function fields(config) {
  return credentialPaths.flatMap((name) => {
    const value = get(config, name);
    if (value === undefined || value === null || value === "") return [];
    if (typeof value === "string" && value.length <= 16384) return [{ name, value }];
    if (record(value) && Object.keys(value).length === 1 && value.$secretRef === name)
      return [{ name, reference: true }];
    throw fail("CREDENTIAL_FORMAT_INVALID");
  });
}
async function readStore(config, filename, crypto) {
  const meta = config.credentialStore;
  if (
    !record(meta) ||
    meta.version !== 1 ||
    meta.protection !== protection ||
    !uuid.test(meta.id) ||
    meta.file !== `harbor-secrets-${meta.id}.dpapi`
  )
    throw fail();
  const file = path.join(path.dirname(filename), meta.file);
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw fail();
  const bytes = await crypto.unprotect(await fs.readFile(file));
  try {
    const payload = JSON.parse(bytes.toString("utf8"));
    if (
      !record(payload) ||
      payload.version !== 1 ||
      payload.id !== meta.id ||
      !record(payload.values) ||
      Object.keys(payload.values).length > 100 ||
      Object.entries(payload.values).some(
        ([key, value]) =>
          !credentialPaths.includes(key) || typeof value !== "string" || value.length > 16384,
      )
    )
      throw fail();
    return payload.values;
  } finally {
    bytes.fill(0);
  }
}

/** Return a private in-memory view. Never serialize this resolved object back into configuration. */
export async function resolveCredentials(config, filename, crypto = dpapi) {
  const selected = fields(config);
  if (!selected.some((field) => field.reference)) return config;
  const resolved = await configPath(filename);
  const values = await readStore(config, resolved, crypto);
  const result = structuredClone(config);
  for (const field of selected)
    if (field.reference) {
      if (!Object.hasOwn(values, field.name)) throw fail();
      set(result, field.name, values[field.name]);
    }
  return result;
}

/** Replace temporary plaintext input only after saved ciphertext passes a decrypt/compare check. */
export async function protectConfig(filename, crypto = dpapi) {
  const resolved = await configPath(filename);
  const before = await fs.readFile(resolved, "utf8");
  let config;
  try {
    config = JSON.parse(before.replace(/^\uFEFF/u, ""));
  } catch {
    throw fail("CREDENTIAL_FORMAT_INVALID");
  }
  if (!record(config) || config.schema !== 1) throw fail("CREDENTIAL_FORMAT_INVALID");
  const selected = fields(config);
  const plaintext = selected.filter((field) => !field.reference);
  if (!plaintext.length) {
    if (selected.length) {
      const values = await readStore(config, resolved, crypto);
      if (selected.some((field) => !Object.hasOwn(values, field.name))) throw fail();
    }
    return { changed: false, protectedFields: selected.map((field) => field.name) };
  }
  const values = config.credentialStore ? { ...(await readStore(config, resolved, crypto)) } : {};
  if (selected.some((field) => field.reference && !Object.hasOwn(values, field.name))) throw fail();
  for (const field of plaintext) values[field.name] = field.value;
  const id = randomUUID();
  const storeName = `harbor-secrets-${id}.dpapi`;
  const storeFile = path.join(path.dirname(resolved), storeName);
  const staged = path.join(path.dirname(resolved), `.protected-config-${id}.tmp`);
  const plainBytes = Buffer.from(JSON.stringify({ version: 1, id, values }), "utf8");
  let committed = false;
  try {
    const ciphertext = await crypto.protect(plainBytes);
    if (!Buffer.isBuffer(ciphertext) || !ciphertext.length || ciphertext.length > 1024 * 1024)
      throw fail();
    await fs.writeFile(storeFile, ciphertext, { flag: "wx", mode: 0o600 });
    const verified = await crypto.unprotect(await fs.readFile(storeFile));
    try {
      if (!verified.equals(plainBytes)) throw fail("CREDENTIAL_VERIFICATION_FAILED");
    } finally {
      verified.fill(0);
    }
    const next = structuredClone(config);
    for (const field of selected) set(next, field.name, { $secretRef: field.name });
    next.credentialStore = { version: 1, protection, id, file: storeName };
    const serialized = JSON.stringify(next, null, 2) + "\n";
    await fs.writeFile(staged, serialized, { flag: "wx", mode: 0o600 });
    if ((await fs.readFile(resolved, "utf8")) !== before) throw fail("CREDENTIAL_CONFIG_CHANGED");
    await fs.rename(staged, resolved);
    committed = true;
    return { changed: true, protectedFields: selected.map((field) => field.name) };
  } finally {
    plainBytes.fill(0);
    await fs.unlink(staged).catch(() => {});
    if (!committed) await fs.unlink(storeFile).catch(() => {});
  }
}
