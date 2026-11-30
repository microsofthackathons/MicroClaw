import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { renameDirectoryWithRetry } from "../directory-rename";

export const TODO_PLUGIN_ID = "microclaw-todos";
export const TODO_TOOLS = ["todo_list", "todo_add", "todo_update", "todo_delete"];
const assets = ["package.json", "openclaw.plugin.json", "index.mjs", "store.mjs"];
type Config = {
  plugins?: {
    enabled?: boolean;
    entries?: Record<string, { enabled?: boolean }>;
    allow?: string[];
    deny?: string[];
    load?: { paths?: string[] };
  };
  tools?: { allow?: string[]; alsoAllow?: string[] };
};
export function todoPluginEnabled(config: Config): boolean {
  return (
    config.plugins?.enabled !== false &&
    config.plugins?.entries?.[TODO_PLUGIN_ID]?.enabled !== false &&
    !config.plugins?.deny?.includes(TODO_PLUGIN_ID)
  );
}
export function resolveTodoPluginRoot(packaged: boolean, resourcesPath: string): string {
  return packaged
    ? path.join(resourcesPath, TODO_PLUGIN_ID)
    : path.resolve(__dirname, "../../..", "plugins", TODO_PLUGIN_ID);
}
/** Publish immutable, content-addressed bundles; never overwrite user plugin files. */
export function prepareTodoRuntime(source: string, stateDir: string, hostRoot: string): string {
  if (!fs.lstatSync(source).isDirectory() || fs.lstatSync(source).isSymbolicLink())
    throw new Error("Invalid Todo plugin bundle");
  const files = assets.map((name) => {
    const file = path.join(source, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 1024 * 1024)
      throw new Error("Invalid Todo bundle file");
    return { name, bytes: fs.readFileSync(file) };
  });
  const pkg = JSON.parse(files[0].bytes.toString());
  const manifest = JSON.parse(files[1].bytes.toString());
  const host = JSON.parse(fs.readFileSync(path.join(hostRoot, "package.json"), "utf8"));
  if (
    pkg.name !== "@microclaw/todos" ||
    pkg.peerDependencies?.openclaw !== host.version ||
    manifest.id !== TODO_PLUGIN_ID ||
    pkg.openclaw?.extensions?.[0] !== "./index.mjs"
  )
    throw new Error("Todo bundle requires its pinned OpenClaw host");
  const hash = createHash("sha256");
  for (const file of files) hash.update(file.name).update(file.bytes);
  const fingerprint = hash.digest("hex");
  const parent = path.resolve(stateDir, "bundled-plugins");
  fs.mkdirSync(parent, { recursive: true });
  if (fs.lstatSync(parent).isSymbolicLink())
    throw new Error("Bundled plugins directory must not be linked");
  const destination = path.join(parent, `${TODO_PLUGIN_ID}-${fingerprint}`);
  const verify = (root: string) => {
    if (!fs.lstatSync(root).isDirectory() || fs.lstatSync(root).isSymbolicLink())
      throw new Error("Invalid Todo runtime directory");
    if (JSON.stringify(fs.readdirSync(root).sort()) !== JSON.stringify([...assets].sort()))
      throw new Error("Todo runtime contains unexpected files");
    for (const file of files) {
      const location = path.join(root, file.name);
      const stat = fs.lstatSync(location);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.nlink !== 1 ||
        stat.size !== file.bytes.length ||
        !fs.readFileSync(location).equals(file.bytes)
      )
        throw new Error("Todo runtime integrity check failed");
    }
  };
  if (fs.existsSync(destination)) {
    verify(destination);
    return destination;
  }
  const staging = path.join(parent, `${TODO_PLUGIN_ID}.staging-${randomUUID()}`);
  const cleanup = () => {
    const resolved = path.resolve(staging);
    if (
      path.dirname(resolved) !== parent ||
      !path.basename(resolved).startsWith(`${TODO_PLUGIN_ID}.staging-`)
    )
      throw new Error("Invalid Todo staging cleanup");
    fs.rmSync(resolved, { recursive: true, force: true });
  };
  fs.mkdirSync(staging);
  try {
    for (const file of files)
      fs.writeFileSync(path.join(staging, file.name), file.bytes, { flag: "wx" });
    verify(staging);
    renameDirectoryWithRetry(staging, destination);
  } finally {
    cleanup();
  }
  return destination;
}
export function ensureTodoPlugin(config: Config, runtime: string): boolean {
  if (!todoPluginEnabled(config)) return false;
  const before = JSON.stringify(config);
  config.plugins ??= {};
  config.plugins.entries ??= {};
  config.plugins.entries[TODO_PLUGIN_ID] = {
    ...config.plugins.entries[TODO_PLUGIN_ID],
    enabled: true,
  };
  if (config.plugins.allow && !config.plugins.allow.includes(TODO_PLUGIN_ID))
    config.plugins.allow.push(TODO_PLUGIN_ID);
  config.plugins.load ??= {};
  const parent = path.dirname(runtime);
  config.plugins.load.paths = (config.plugins.load.paths ?? []).filter(
    (p) =>
      !(
        path.dirname(p) === parent &&
        new RegExp(`^${TODO_PLUGIN_ID}-[a-f0-9]{64}$`).test(path.basename(p))
      ),
  );
  if (!config.plugins.load.paths.includes(runtime)) config.plugins.load.paths.push(runtime);
  config.tools ??= {};
  if (!Array.isArray(config.tools.allow))
    config.tools.alsoAllow = [...new Set([...(config.tools.alsoAllow ?? []), ...TODO_TOOLS])];
  return before !== JSON.stringify(config);
}
