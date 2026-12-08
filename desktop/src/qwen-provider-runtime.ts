import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { renameDirectoryWithRetry } from "./directory-rename";
import { includeInRestrictedPluginAllowlist } from "./plugin-allowlist";

export const QWEN_PLUGIN_ID = "qwen";
export const QWEN_PACKAGE_NAME = "@openclaw/qwen-provider";
export const QWEN_PACKAGE_VERSION = "2026.11.12";
export const QWEN_RESOURCE_DIR_NAME = "openclaw-qwen";
export const QWEN_RUNTIME_MANIFEST = "microclaw-runtime.json";
export const QWEN_RUNTIME_CONTRACT = "microclaw.qwen-runtime.v1";
export const QWEN_DIRECTORY_PATTERN = new RegExp(`^${QWEN_RESOURCE_DIR_NAME}-([a-f0-9]{64})$`);

interface RuntimeManifestFile {
  path: string;
  size: number;
  sha256: string;
}

interface RuntimeManifest {
  contract: typeof QWEN_RUNTIME_CONTRACT;
  packageName: typeof QWEN_PACKAGE_NAME;
  packageVersion: string;
  pluginId: typeof QWEN_PLUGIN_ID;
  hostVersion: string;
  treeSha256: string;
  files: RuntimeManifestFile[];
}

export interface PreparedQwenRuntime {
  runtimeRoot: string;
  fingerprint: string;
  packageVersion: string;
  hostVersion: string;
  changed: boolean;
}

type Config = {
  plugins?: {
    enabled?: boolean;
    entries?: Record<string, { enabled?: boolean }>;
    allow?: string[];
    deny?: string[];
    load?: { paths?: string[] };
  };
};

function sha256File(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function normalizeRelativePath(value: string): string {
  if (
    value.length === 0 ||
    value.includes("\\") ||
    path.posix.isAbsolute(value) ||
    value.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error(`Invalid Qwen runtime manifest path: ${value}`);
  }
  return value;
}

function parseRuntimeManifest(root: string): RuntimeManifest {
  const manifestPath = path.join(root, QWEN_RUNTIME_MANIFEST);
  const parsed: unknown = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("The bundled Qwen runtime manifest is invalid");
  }
  const value = parsed as Record<string, unknown>;
  if (
    value.contract !== QWEN_RUNTIME_CONTRACT ||
    value.packageName !== QWEN_PACKAGE_NAME ||
    value.pluginId !== QWEN_PLUGIN_ID ||
    typeof value.packageVersion !== "string" ||
    !value.packageVersion ||
    typeof value.hostVersion !== "string" ||
    !value.hostVersion ||
    typeof value.treeSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.treeSha256) ||
    !Array.isArray(value.files) ||
    value.files.length === 0
  ) {
    throw new Error("The bundled Qwen runtime manifest does not satisfy its contract");
  }
  const files = value.files.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error("The bundled Qwen runtime manifest contains an invalid file");
    }
    const file = entry as Record<string, unknown>;
    if (
      typeof file.path !== "string" ||
      typeof file.size !== "number" ||
      !Number.isSafeInteger(file.size) ||
      file.size < 0 ||
      typeof file.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(file.sha256)
    ) {
      throw new Error("The bundled Qwen runtime manifest contains invalid file metadata");
    }
    return {
      path: normalizeRelativePath(file.path),
      size: file.size,
      sha256: file.sha256,
    };
  });
  if (new Set(files.map((file) => file.path)).size !== files.length) {
    throw new Error("The bundled Qwen runtime manifest contains duplicate file paths");
  }
  const expectedTreeSha256 = createHash("sha256")
    .update(files.map((file) => `${file.path}|${file.size}|${file.sha256}`).join("\n"), "utf8")
    .digest("hex");
  if (expectedTreeSha256 !== value.treeSha256) {
    throw new Error("The Qwen runtime tree hash does not match its provenance manifest");
  }
  return {
    contract: QWEN_RUNTIME_CONTRACT,
    packageName: QWEN_PACKAGE_NAME,
    packageVersion: value.packageVersion,
    pluginId: QWEN_PLUGIN_ID,
    hostVersion: value.hostVersion,
    treeSha256: value.treeSha256,
    files,
  };
}

function validatePackageIdentity(root: string, manifest: RuntimeManifest): void {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
    name?: unknown;
    version?: unknown;
    openclaw?: { extensions?: unknown; runtimeExtensions?: unknown };
  };
  const pluginManifest = JSON.parse(
    fs.readFileSync(path.join(root, "openclaw.plugin.json"), "utf8"),
  ) as { id?: unknown };
  const hasEntry =
    (Array.isArray(pkg.openclaw?.runtimeExtensions) &&
      pkg.openclaw.runtimeExtensions.includes("./dist/index.js")) ||
    (Array.isArray(pkg.openclaw?.extensions) &&
      pkg.openclaw.extensions.includes("./dist/index.js"));
  if (
    pkg.name !== manifest.packageName ||
    pkg.version !== manifest.packageVersion ||
    pluginManifest.id !== manifest.pluginId ||
    !hasEntry ||
    !fs.existsSync(path.join(root, "dist", "index.js"))
  ) {
    throw new Error("The Qwen runtime package identity does not match its provenance manifest");
  }
}

function validateRuntimeTree(
  root: string,
  manifest: RuntimeManifest,
  expectedManifestText: string,
): void {
  const rootStat = fs.lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error("Invalid Qwen runtime directory");
  }
  if (fs.readFileSync(path.join(root, QWEN_RUNTIME_MANIFEST), "utf8") !== expectedManifestText) {
    throw new Error("The installed Qwen runtime provenance manifest does not match the bundle");
  }
  const actualFiles: string[] = [];
  const visit = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(root, absolute).replaceAll("\\", "/");
      if (relative === QWEN_RUNTIME_MANIFEST) continue;
      if (entry.isSymbolicLink()) {
        throw new Error(`The Qwen runtime must not contain symbolic links: ${relative}`);
      }
      if (entry.isDirectory()) {
        visit(absolute);
      } else if (entry.isFile()) {
        actualFiles.push(relative);
      } else {
        throw new Error(`The Qwen runtime contains an unsupported entry: ${relative}`);
      }
    }
  };
  visit(root);
  const expectedFiles = manifest.files.map((file) => file.path).sort();
  actualFiles.sort();
  if (JSON.stringify(actualFiles) !== JSON.stringify(expectedFiles)) {
    throw new Error("The Qwen runtime file tree does not match its provenance manifest");
  }
  for (const file of manifest.files) {
    const absolute = path.join(root, file.path);
    const stat = fs.lstatSync(absolute);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.nlink !== 1 ||
      stat.size !== file.size ||
      sha256File(absolute) !== file.sha256
    ) {
      throw new Error(`The Qwen runtime file failed provenance validation: ${file.path}`);
    }
  }
}

export function qwenPluginAllowed(config: Config): boolean {
  return (
    config.plugins?.enabled !== false &&
    !config.plugins?.deny?.includes(QWEN_PLUGIN_ID) &&
    config.plugins?.entries?.[QWEN_PLUGIN_ID]?.enabled !== false
  );
}

export function resolveBundledQwenPluginRoot(
  packaged: boolean,
  resourcesPath: string,
  compiledDirectory = __dirname,
): string {
  return packaged
    ? path.join(resourcesPath, QWEN_RESOURCE_DIR_NAME)
    : path.resolve(compiledDirectory, "..", "resources", QWEN_RESOURCE_DIR_NAME);
}

/** Publish immutable, content-addressed Qwen provider plugin bundles under bundled-plugins. */
export function prepareQwenProviderRuntime(
  source: string,
  stateDir: string,
  hostPackageDir: string,
): PreparedQwenRuntime {
  const sourceStat = fs.lstatSync(source);
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) {
    throw new Error("Invalid Qwen provider plugin bundle");
  }
  const host = JSON.parse(fs.readFileSync(path.join(hostPackageDir, "package.json"), "utf8")) as {
    version?: unknown;
  };
  const manifest = parseRuntimeManifest(source);
  if (manifest.hostVersion !== host.version) {
    throw new Error(
      `Qwen provider bundle requires its pinned OpenClaw host ${manifest.hostVersion}; found ${String(host.version)}`,
    );
  }
  const expectedManifestText = fs.readFileSync(path.join(source, QWEN_RUNTIME_MANIFEST), "utf8");
  validatePackageIdentity(source, manifest);

  const parent = path.resolve(stateDir, "bundled-plugins");
  fs.mkdirSync(parent, { recursive: true });
  if (fs.lstatSync(parent).isSymbolicLink()) {
    throw new Error("Bundled plugins directory must not be linked");
  }
  const destination = path.join(parent, `${QWEN_RESOURCE_DIR_NAME}-${manifest.treeSha256}`);
  if (fs.existsSync(destination)) {
    validatePackageIdentity(destination, manifest);
    validateRuntimeTree(destination, manifest, expectedManifestText);
    return {
      runtimeRoot: destination,
      fingerprint: manifest.treeSha256,
      packageVersion: manifest.packageVersion,
      hostVersion: manifest.hostVersion,
      changed: false,
    };
  }

  validateRuntimeTree(source, manifest, expectedManifestText);
  const staging = path.join(parent, `${QWEN_RESOURCE_DIR_NAME}.staging-${randomUUID()}`);
  const cleanup = () => {
    const resolved = path.resolve(staging);
    if (
      path.dirname(resolved) !== parent ||
      !path.basename(resolved).startsWith(`${QWEN_RESOURCE_DIR_NAME}.staging-`)
    ) {
      throw new Error("Invalid Qwen staging cleanup");
    }
    fs.rmSync(resolved, { recursive: true, force: true });
  };
  fs.mkdirSync(staging);
  try {
    for (const file of manifest.files) {
      const dst = path.join(staging, ...file.path.split("/"));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, fs.readFileSync(path.join(source, ...file.path.split("/"))), {
        flag: "wx",
      });
    }
    fs.writeFileSync(path.join(staging, QWEN_RUNTIME_MANIFEST), expectedManifestText, {
      flag: "wx",
    });
    validatePackageIdentity(staging, manifest);
    validateRuntimeTree(staging, manifest, expectedManifestText);
    renameDirectoryWithRetry(staging, destination);
  } finally {
    cleanup();
  }
  return {
    runtimeRoot: destination,
    fingerprint: manifest.treeSha256,
    packageVersion: manifest.packageVersion,
    hostVersion: manifest.hostVersion,
    changed: true,
  };
}

export function ensureDefaultQwenPlugin(config: Config, runtimeRoot: string): boolean {
  if (!qwenPluginAllowed(config)) return false;
  const before = JSON.stringify(config);
  config.plugins ??= {};
  config.plugins.entries ??= {};
  config.plugins.entries[QWEN_PLUGIN_ID] = {
    ...config.plugins.entries[QWEN_PLUGIN_ID],
    enabled: true,
  };
  includeInRestrictedPluginAllowlist(config.plugins, QWEN_PLUGIN_ID);
  config.plugins.load ??= {};
  const parent = path.dirname(runtimeRoot);
  config.plugins.load.paths = (config.plugins.load.paths ?? []).filter(
    (entry) =>
      !(path.dirname(entry) === parent && QWEN_DIRECTORY_PATTERN.test(path.basename(entry))),
  );
  if (!config.plugins.load.paths.includes(runtimeRoot)) {
    config.plugins.load.paths.push(runtimeRoot);
  }
  return before !== JSON.stringify(config);
}
