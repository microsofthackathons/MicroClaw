import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cases, getCase, defaultTask } from "./cases.mjs";
import { protectConfig, resolveCredentials } from "./credentials.mjs";
import { isReviewedCredentialRuntime } from "../support/credentials/reviewed-runtimes.mjs";

export const benchRoot = fileURLToPath(new URL("../", import.meta.url));
export const repoRoot = path.resolve(benchRoot, "../..");
export const defaultConfigPath = path.join(
  process.env.LOCALAPPDATA || os.homedir(),
  "MicroClawBench",
  "goals.json",
);
export function configTemplate() {
  return {
    schema: 1,
    instructions:
      "Configure a packaged MicroClaw build with Goals and a test model (plus qwen.apiKey / minimax.apiKey for cloud-model tasks and brave.apiKey / tavily.apiKey for keyed web-search tasks). Run check after entering credentials to protect them with Windows DPAPI. Keep this file outside the repository.",
    appPath: path.join(repoRoot, "desktop/release/win-unpacked/MicroClawDesktop.exe"),
    ...Object.assign({}, ...Object.values(cases).map((task) => task.configDefaults ?? {})),
    model: { provider: "openai-compatible", baseUrl: "", id: "", apiKey: "" },
    evidence: { privacy: "local-details" },
  };
}
function selected(selection = defaultTask) {
  const value = typeof selection === "string" ? { task: selection } : selection;
  const task = getCase(value.task ?? defaultTask);
  return { task, scenario: value.scenario };
}
export function validateConfig(config, selection = defaultTask) {
  const { task, scenario } = selected(selection);
  if (config?.schema !== 1) return ["schema"];
  const missing = [...task.configuration(config)];
  if (scenario) missing.push("scenario.unsupported");
  const uiOnly = config.uiOnly === true && task.uiOnlySupported === true;
  if (config.uiOnly === true && !uiOnly) missing.push("model.inference-required");
  if (
    config.evidence?.privacy !== undefined &&
    !["redacted", "local-details"].includes(config.evidence.privacy)
  )
    missing.push("evidence.privacy");
  const provider = config.model?.provider ?? "openai-compatible";
  if (!uiOnly && !["openai-compatible", "github-copilot"].includes(provider))
    missing.push("model.provider");
  for (const [name, value] of [
    ["appPath", config.appPath],
    ...(uiOnly
      ? []
      : [
          ["model.id", config.model?.id],
          ...(provider === "github-copilot"
            ? [
                ["model.credentialCache", config.model?.credentialCache],
                ["model.runtimeDir", config.model?.runtimeDir],
              ]
            : [
                ["model.baseUrl", config.model?.baseUrl],
                ["model.apiKey", config.model?.apiKey],
              ]),
        ]),
  ]) {
    if (typeof value !== "string" || !value.trim()) missing.push(name);
  }
  if (typeof config.appPath === "string" && config.appPath && !path.isAbsolute(config.appPath))
    missing.push("appPath.absolute");
  if (!uiOnly && provider === "github-copilot") {
    if (
      typeof config.model?.id === "string" &&
      !/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(config.model.id)
    )
      missing.push("model.id.valid");
    for (const key of ["credentialCache", "runtimeDir"])
      if (config.model?.[key] && !path.isAbsolute(config.model[key]))
        missing.push(`model.${key}.absolute`);
  } else if (!uiOnly && config.model?.baseUrl) {
    try {
      const url = new URL(config.model.baseUrl);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
        missing.push("model.baseUrl.valid");
    } catch {
      missing.push("model.baseUrl.valid");
    }
  }
  return missing;
}
export async function readConfig(filename = defaultConfigPath, selection = defaultTask) {
  selected(selection);
  if (!path.isAbsolute(filename)) return { missing: ["config.absolute-path"] };
  const resolved = await fs.realpath(filename).catch(() => null);
  if (!resolved) return { missing: ["config.file"] };
  const relative = path.relative(repoRoot, resolved);
  if (!relative || (!relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)))
    return { missing: ["config.must-be-outside-repository"] };
  let config;
  try {
    config = JSON.parse(await fs.readFile(resolved, "utf8"));
  } catch {
    return { missing: ["config.valid-json"] };
  }
  if (!config || typeof config !== "object" || Array.isArray(config))
    return { missing: ["schema"] };
  try {
    config = await resolveCredentials(config, resolved);
  } catch {
    return { missing: ["credentialStore.unavailable"] };
  }
  const missing = validateConfig(config, selection);
  if (config.model?.provider === "github-copilot") {
    if (
      config.model.credentialCache &&
      !(await fs
        .stat(config.model.credentialCache)
        .then((s) => s.isFile())
        .catch(() => false))
    )
      missing.push("model.credentialCache.exists");
    if (config.model.runtimeDir) {
      const meta = await fs
        .readFile(path.join(config.model.runtimeDir, "package.json"), "utf8")
        .then(JSON.parse)
        .catch(() => null);
      if (!isReviewedCredentialRuntime(meta)) missing.push("model.runtimeDir.compatible");
    }
  }
  if (
    config.appPath &&
    !(await fs
      .stat(config.appPath)
      .then((s) => s.isFile())
      .catch(() => false))
  )
    missing.push("appPath.exists");
  if (config.appPath && !missing.some((name) => name.startsWith("appPath"))) {
    const resources = path.join(path.dirname(config.appPath), "resources");
    const archive = await fs.readFile(path.join(resources, "app.asar")).catch(() => null);
    if (!archive?.includes(Buffer.from("microclaw.test-profile.v1")))
      missing.push("appPath.test-profile-support");
    const manifest = await fs
      .readFile(path.join(resources, "microclaw-todos/openclaw.plugin.json"), "utf8")
      .then(JSON.parse)
      .catch(() => null);
    if (
      !archive?.includes(Buffer.from("todos:list")) ||
      !archive?.includes(Buffer.from("microclaw.todos.")) ||
      manifest?.id !== "microclaw-todos" ||
      !["todo_list", "todo_add", "todo_update", "todo_delete"].every((name) =>
        manifest.contracts?.tools?.includes(name),
      )
    )
      missing.push("appPath.goals-support");
  }
  return { config, missing };
}
export async function initializeConfig(filename = defaultConfigPath, taskId = defaultTask) {
  const task = getCase(taskId);
  const relative = path.relative(repoRoot, path.resolve(filename));
  if (!relative || (!relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)))
    throw new Error("Credential file must be outside the repository");
  await fs.mkdir(path.dirname(filename), { recursive: true });
  try {
    await fs.writeFile(filename, JSON.stringify(configTemplate(), null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    if (task?.configDefaults) {
      const before = await fs.readFile(filename, "utf8");
      const config = JSON.parse(before);
      if (config?.schema !== 1) throw new Error("Unsupported configuration schema");
      const additions = Object.fromEntries(
        Object.entries(task.configDefaults).filter(([key]) => config[key] === undefined),
      );
      if (Object.keys(additions).length) {
        const staged = path.join(path.dirname(filename), `.harbor-config-${randomUUID()}.tmp`);
        try {
          await fs.writeFile(staged, JSON.stringify({ ...config, ...additions }, null, 2) + "\n", {
            flag: "wx",
            mode: 0o600,
          });
          if ((await fs.readFile(filename, "utf8")) !== before)
            throw new Error("Configuration changed; retry");
          await fs.rename(staged, filename);
        } finally {
          await fs.unlink(staged).catch(() => {});
        }
      }
    }
  }
  return filename;
}
async function cli() {
  const filename = process.argv[3] || defaultConfigPath;
  const task = process.argv[4] || defaultTask;
  if (process.argv[2] === "init")
    process.stdout.write((await initializeConfig(filename, task)) + "\n");
  else if (process.argv[2] === "protect")
    process.stdout.write(JSON.stringify(await protectConfig(filename)) + "\n");
  else if (process.argv[2] === "check") {
    if (process.platform === "win32") await protectConfig(filename);
    const { missing } = await readConfig(filename, task);
    process.stdout.write(
      JSON.stringify({ task, status: missing.length ? "BLOCKED" : "READY", missing }) + "\n",
    );
    process.exitCode = missing.length ? 2 : 0;
  } else throw new Error("Use init, protect or check");
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  cli().catch(() => {
    process.stderr.write(
      "Goals test configuration failed; check the external configuration file.\n",
    );
    process.exitCode = 1;
  });
}
