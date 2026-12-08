import { createHash } from "node:crypto";
import childProcess from "node:child_process";
import fs from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const BACKUP_SCOPE = "microclaw-lightweight-v1";
const SNAPSHOT_CONTRACTS = {
  "2026.10.5": "10fafe010bd0f652d6724c42336019f4523dfee2c4c758592837f66e30a76318",
  "2026.10.10": "f34479b2349d5462d1d649593d3202db9f713b5bad739b88725a6f9bf449966d",
  "2026.11.13": "a7088bd4e190766a4972989d8f798c624bcab1db40211455e9fc5f4420a66ff6",
};
const SNAPSHOT_DEPENDENCIES = {
  "2026.11.13": {
    "backup-shared-CVcoDGTC.mjs":
      "3ff759919dccbe38fb2ca1c7850b7564e21065a20c0e6aa0de25b8983e2c8c59",
    "backup-config-capture-CXz3HMQ-.mjs":
      "c05b03380ede4ae207388a325fd0fdfe7910e5ba2337c8105ef4e0fbe66b8b55",
  },
};
const STATE_PATHS = [
  "openclaw.json",
  "openclaw.json.last-good",
  ".env",
  "config-journal-fingerprint.key",
  "device-identity.json",
  "identity",
  "devices",
  "credentials",
  "openclaw-weixin",
  "microclaw-todos",
  "media",
  "skills",
  "hooks",
  "workspace",
  "cron/jobs.json",
  "skill_catalog.json",
  "managed_skill_catalog.json",
  "microclaw-search-setup.json",
  "skills_snapshot.json",
  "skills_snapshot.sig",
  "skills_signing_key.pem",
  "skills_signing_key.pub",
];
const DESKTOP_PATHS = [
  "config.json",
  "settings.json",
  "connectors",
  "windows-node/identity",
  "windows-node/policy.json",
  "windows-node/durable-approvals.json",
  "windows-node/command-consent/exec-approvals.json",
];
const AGENT_PATHS = ["auth-profiles.json", "auth.json", "models.json", "workshop-skills"];
// These exclusions are anchored at the state root. An explicitly protected
// workspace, credential file or plugin resource can still live below one.
const EXCLUDED_STATE_PATHS = [
  "models",
  "browser",
  "_internal",
  "MicroClawInstaller.exe",
  "compile-cache",
  "cache",
  "logs",
  "tmp",
  "tools",
  "npm",
  "npm-runtime",
  "plugin-runtime-deps",
];

function backupDiagnostic(event) {
  process.stderr.write(`MICROCLAW_BACKUP_DIAGNOSTIC ${JSON.stringify(event)}\n`);
}

function formatBackupError(error) {
  const lines = [];
  const seen = new Set();
  function visit(value, label) {
    if (value === null || typeof value !== "object") {
      lines.push(`${label}: ${String(value)}`);
      return;
    }
    if (seen.has(value)) {
      lines.push(`${label}: [already reported]`);
      return;
    }
    seen.add(value);
    lines.push(`${label}: ${value.stack ?? value.message ?? String(value)}`);
    const details = {};
    for (const key of ["code", "errno", "syscall", "path", "status", "signal"]) {
      if (typeof value[key] === "string" || typeof value[key] === "number")
        details[key] = value[key];
    }
    if (Object.keys(details).length) lines.push(JSON.stringify(details));
    if (value.cause !== undefined) visit(value.cause, `${label}.cause`);
    if (Array.isArray(value.errors))
      value.errors.forEach((child, index) => visit(child, `${label}.errors[${index}]`));
  }
  visit(error, "Backup error");
  return lines.join("\n");
}

async function withSqliteHeaderProbeDiagnostics(packageDir, callback) {
  // Observe only the reviewed runtime's header worker, within this helper's
  // snapshot call. Preserve its arguments, timeout, result and error behavior.
  const originalSpawnSync = childProcess.spawnSync;
  const runtimeDist = path.resolve(packageDir, "dist");
  let batch = 0;
  childProcess.spawnSync = function (command, args, options) {
    const headerProbe =
      command === process.execPath &&
      Array.isArray(args) &&
      args.some(
        (argument) =>
          typeof argument === "string" &&
          /^sqlite-header-probe\.worker\.[cm]?js$/.test(path.basename(argument)) &&
          inside(runtimeDist, path.resolve(argument)),
      );
    if (!headerProbe) return Reflect.apply(originalSpawnSync, this, arguments);
    let pathCount = null;
    try {
      const input = JSON.parse(options?.input);
      if (Array.isArray(input)) pathCount = input.length;
    } catch {
      // Logging must not replace the worker's own input validation.
    }
    const context = {
      stage: "sqlite-header-probe",
      batch: ++batch,
      pathCount,
      timeoutMs: options?.timeout ?? null,
    };
    backupDiagnostic({ ...context, status: "started" });
    const started = performance.now();
    let result;
    try {
      result = Reflect.apply(originalSpawnSync, this, arguments);
    } catch (error) {
      backupDiagnostic({
        ...context,
        status: "failed",
        elapsedMs: Math.round(performance.now() - started),
        errorCode: error.code ?? null,
      });
      throw error;
    }
    backupDiagnostic({
      ...context,
      status: result.error || result.status !== 0 ? "failed" : "completed",
      elapsedMs: Math.round(performance.now() - started),
      exitCode: result.status,
      signal: result.signal,
      errorCode: result.error?.code ?? null,
      timedOut: result.error?.code === "ETIMEDOUT",
    });
    if (result.stderr?.length)
      process.stderr.write(`SQLite header probe batch ${batch} stderr:\n${result.stderr}\n`);
    return result;
  };
  try {
    return await callback();
  } finally {
    childProcess.spawnSync = originalSpawnSync;
  }
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
  );
}

async function exists(filename) {
  try {
    return await fs.lstat(filename);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

export async function loadSnapshotAdapter(packageDir) {
  const metadata = JSON.parse(await fs.readFile(path.join(packageDir, "package.json"), "utf8"));
  const expected = SNAPSHOT_CONTRACTS[metadata.version];
  if (metadata.name !== "openclaw" || !expected)
    throw new Error(
      "Unreviewed OpenClaw snapshot version; use a reviewed installer or a manual full backup.",
    );
  const directory = path.join(packageDir, "dist");
  for (const [module, digest] of Object.entries(SNAPSHOT_DEPENDENCIES[metadata.version] ?? {})) {
    if (
      createHash("sha256")
        .update(await fs.readFile(path.join(directory, module)))
        .digest("hex") !== digest
    )
      throw new Error(
        "OpenClaw snapshot dependency checksum changed; no runtime replacement is allowed.",
      );
  }
  for (const name of (await fs.readdir(directory)).filter((name) =>
    /^backup-create-[\w-]+\.mjs$/.test(name),
  )) {
    const filename = path.join(directory, name);
    const source = await fs.readFile(filename, "utf8");
    if (createHash("sha256").update(source).digest("hex") !== expected) continue;
    const url = pathToFileURL(filename).href;
    const hook = registerHooks({
      load(candidate, context, nextLoad) {
        const loaded = nextLoad(candidate, context);
        if (candidate !== url) return loaded;
        return {
          ...loaded,
          source: `${source}\nexport { resolveBackupPlanFromDisk as microclawPlan, createConsistentStateSnapshotPlan as microclawSnapshot, stageBackupConfigCapture as microclawConfig };\nexport const microclawRun = typeof withCommandProcessScope === "function" ? withCommandProcessScope : callback => callback();`,
        };
      },
    });
    try {
      return await import(url);
    } finally {
      hook.deregister();
    }
  }
  throw new Error("OpenClaw snapshot source checksum changed; no runtime replacement is allowed.");
}

function referencedPaths(value, roots, trail = []) {
  if (!value || typeof value !== "object") return;
  const resolve = (filename) => {
    const expanded = filename.replace(/\$\{([^}]+)\}/g, (_match, variable) => {
      if (!process.env[variable]) throw new Error(`Unresolved backup path variable: ${variable}`);
      return process.env[variable];
    });
    if (expanded.startsWith("~/") || expanded.startsWith("~\\"))
      return path.resolve(process.env.OPENCLAW_HOME, expanded.slice(2));
    if (!path.isAbsolute(expanded))
      throw new Error(`Relative custom backup path requires manual review: ${expanded}`);
    return expanded;
  };
  if (value.source === "file" && typeof value.path === "string")
    roots.push({ sourcePath: resolve(value.path), kind: "secret" });
  if (
    Array.isArray(value.extraDirs) &&
    (trail.join(".") === "skills.load" || trail.join(".") === "hooks.internal.load")
  ) {
    for (const filename of value.extraDirs)
      roots.push({ sourcePath: resolve(filename), kind: "custom-user-content" });
  }
  for (const [key, child] of Object.entries(value)) referencedPaths(child, roots, [...trail, key]);
}

export async function createLightweightPlan(
  { packageDir, output, desktopDir },
  loadAdapter = loadSnapshotAdapter,
) {
  const adapter = await loadAdapter(packageDir);
  return adapter.microclawRun(async () => {
    const scratch = path.dirname(output);
    const plan = await adapter.microclawPlan({ includeWorkspace: true, onlyConfig: false });
    const stateDir = path.resolve(plan.stateDir);
    if (stateDir !== path.resolve(process.env.OPENCLAW_STATE_DIR))
      throw new Error("Unexpected state root in backup plan");
    const roots = STATE_PATHS.map((relative) => ({
      sourcePath: path.join(stateDir, relative),
      kind: "state",
    }));
    roots.push(
      ...DESKTOP_PATHS.map((relative) => ({
        sourcePath: path.join(desktopDir, relative),
        kind: "desktop",
      })),
    );
    roots.push(...plan.workspaceDirs.map((sourcePath) => ({ sourcePath, kind: "workspace" })));
    roots.push({ sourcePath: plan.oauthDir, kind: "credentials" });
    roots.push(
      ...plan.resources.pluginResourceRoots.map((sourcePath) => ({
        sourcePath,
        kind: "plugin-data",
      })),
    );
    roots.push(
      ...plan.included
        .filter((asset) => asset.kind === "managed skill")
        .map((asset) => ({ sourcePath: asset.sourcePath, kind: "managed-skill" })),
    );
    if (roots.some((root) => inside(root.sourcePath, scratch)))
      throw new Error("Backup output overlaps a protected user directory");
    const configRemaps = await adapter.microclawConfig(plan.configCapture, scratch);
    const require = createRequire(path.join(packageDir, "package.json"));
    const json5 = require("json5");
    const configValues = [];
    for (const [staged] of configRemaps) {
      const value = json5.parse(await fs.readFile(staged, "utf8"));
      configValues.push(value);
      referencedPaths(value, roots);
    }
    // Managed connector credentials live in the Desktop's connectors directory;
    // Copilot authentication is included by OpenClaw's credential/auth snapshots.
    // Browser is materialized as a bundled plugin by 11.13 Doctor. Its settings
    // are in config/SQLite; browser profiles stay excluded and untouched, as
    // before externalization. Parallel also persists settings/credentials via
    // the already captured config and native stores, not private file roots.
    const knownPlugins = new Set([
      "openclaw-weixin",
      "llama-cpp",
      "connector-catalog",
      "microclaw-todos",
      "github-copilot",
      "qwen",
      "minimax",
      "browser",
      "parallel",
    ]);
    const declaredPlugins = new Set(
      plan.resources.regenerableRoots
        .filter((resource) => resource.kind === "plugin dependencies")
        .map((resource) => path.dirname(resource.sourcePath)),
    );
    const agentPluginResources = [];
    const declaredPluginIds = new Set();
    const unclassifiedPlugins = new Set();
    for (const directory of declaredPlugins) {
      let manifest;
      try {
        manifest = JSON.parse(
          await fs.readFile(path.join(directory, "openclaw.plugin.json"), "utf8"),
        );
      } catch {
        unclassifiedPlugins.add(path.basename(directory));
        continue;
      }
      const pluginId =
        typeof manifest?.id === "string" && manifest.id.trim()
          ? manifest.id.trim()
          : path.basename(directory);
      if (manifest?.backupResources !== undefined) {
        if (!Array.isArray(manifest.backupResources))
          throw new Error(`Plugin ${pluginId} has an invalid backup resource declaration.`);
        declaredPluginIds.add(pluginId);
        for (const resource of manifest.backupResources) {
          const relative = resource?.relativePath;
          if (
            typeof relative !== "string" ||
            relative.includes("\\") ||
            path.posix.isAbsolute(relative) ||
            path.posix.normalize(relative) !== relative ||
            relative === "." ||
            relative === ".." ||
            relative.startsWith("../") ||
            !["include", "exclude", "regenerable"].includes(resource?.disposition) ||
            !["state", "agent"].includes(resource?.scope)
          )
            throw new Error(`Plugin ${pluginId} has an invalid backup resource declaration.`);
          if (resource.disposition !== "include") continue;
          if (resource.scope === "state")
            roots.push({
              sourcePath: path.join(stateDir, ...relative.split("/")),
              kind: "plugin-data",
            });
          else agentPluginResources.push(relative);
        }
      } else if (knownPlugins.has(pluginId)) {
        declaredPluginIds.add(pluginId);
      } else {
        unclassifiedPlugins.add(pluginId);
      }
    }
    for (const value of configValues) {
      for (const [id, entry] of Object.entries(value.plugins?.entries ?? {})) {
        if (entry?.enabled === true && !knownPlugins.has(id) && !declaredPluginIds.has(id))
          unclassifiedPlugins.add(id);
      }
    }
    const skippedUnclassifiedPlugins = [...unclassifiedPlugins].sort();
    if (skippedUnclassifiedPlugins.length > 0) {
      backupDiagnostic({
        stage: "unclassified-plugins",
        plugins: skippedUnclassifiedPlugins,
      });
      process.stderr.write(
        `Warning: Skipping private data backup for user-managed plugins without declared backupResources (${skippedUnclassifiedPlugins.join(", ")}); their files on disk are left untouched.\n`,
      );
    }
    process.stderr.write(
      "Creating verified OpenClaw SQLite snapshots (configuration, tasks, sessions and credentials).\n",
    );
    const pluginRoots = roots
      .filter((root) => root.kind === "plugin-data")
      .map((root) => root.sourcePath);
    for (const agent of plan.resources.agentRoots ?? []) {
      pluginRoots.push(
        ...agentPluginResources.map((relative) =>
          path.join(agent.sourcePath, ...relative.split("/")),
        ),
      );
    }
    const protectedPaths = [
      ...new Set(
        [
          ...(plan.resources.protectedPaths ?? []),
          ...roots.map((root) => root.sourcePath),
          ...configRemaps.values(),
          ...pluginRoots,
        ].map((sourcePath) => path.resolve(sourcePath)),
      ),
    ];
    const excludedStatePaths = EXCLUDED_STATE_PATHS.map((relative) =>
      path.join(stateDir, relative),
    ).filter((excluded) => !protectedPaths.some((root) => inside(root, excluded)));
    // The native snapshot code reseals its inventory from these data fields.
    // Use its exclusion/protection policy instead of replacing its traversal,
    // database ownership, hardlink/WAL checks or integrity checks. Protected
    // descendants remain reachable; registered core database owners are added
    // by OpenClaw when it seals each inventory.
    const resources = {
      ...plan.resources,
      protectedPaths,
      excludedPaths: [
        ...new Set([...(plan.resources.excludedPaths ?? []), ...excludedStatePaths]),
      ].sort((left, right) => right.length - left.length || left.localeCompare(right)),
      regenerableRoots: [
        ...plan.resources.regenerableRoots,
        ...excludedStatePaths.map((sourcePath) => ({
          kind: "lightweight backup exclusion",
          sourcePath,
        })),
      ],
      pluginResourceRoots: [...new Set([...plan.resources.pluginResourceRoots, ...pluginRoots])],
    };
    backupDiagnostic({
      stage: "sqlite-discovery-scope",
      protectedPathCount: protectedPaths.length,
      excludedStatePaths: excludedStatePaths.map((sourcePath) =>
        path.relative(stateDir, sourcePath),
      ),
    });
    const captured = await withSqliteHeaderProbeDiagnostics(packageDir, () =>
      adapter.microclawSnapshot({
        resources,
        stateDir,
        tempDir: scratch,
        onlyConfig: false,
      }),
    );
    const { inventory, snapshots } = captured.stateSqliteBackup;
    for (const owner of inventory.coreDatabases) {
      if (owner.role !== "agent") continue;
      const agentRoot = path.dirname(owner.sourcePath);
      if (path.basename(agentRoot) === "agent")
        roots.push({
          sourcePath: path.join(path.dirname(agentRoot), "sessions"),
          kind: "sessions",
        });
      roots.push(
        ...AGENT_PATHS.map((relative) => ({
          sourcePath: path.join(agentRoot, relative),
          kind: "agent",
        })),
      );
      roots.push(
        ...agentPluginResources.map((relative) => ({
          sourcePath: path.join(agentRoot, ...relative.split("/")),
          kind: "plugin-data",
        })),
      );
    }
    const agentsDir = path.join(stateDir, "agents");
    if (await exists(agentsDir)) {
      for (const entry of await fs.readdir(agentsDir, { withFileTypes: true })) {
        if (!entry.isDirectory())
          throw new Error(`Unexpected agent directory entry: ${entry.name}`);
        const directory = path.join(agentsDir, entry.name);
        roots.push({ sourcePath: path.join(directory, "sessions"), kind: "sessions" });
        roots.push(
          ...AGENT_PATHS.map((relative) => ({
            sourcePath: path.join(directory, "agent", relative),
            kind: "agent",
          })),
        );
      }
    }
    if (roots.some((root) => inside(root.sourcePath, scratch)))
      throw new Error("Backup output overlaps a protected user directory");
    const replacements = new Map(
      configRemaps
        .entries()
        .map(([staged, original]) => [path.resolve(original), { staged, kind: "config" }]),
    );
    const skipped = new Set();
    for (const snapshot of [...snapshots, ...captured.legacyAuditSnapshots]) {
      replacements.set(path.resolve(snapshot.archiveSourcePath), {
        staged: snapshot.sourcePath,
        kind: "verified-sqlite-or-audit",
      });
      for (const sourcePath of snapshot.skippedSourcePaths ?? [])
        skipped.add(path.resolve(sourcePath));
    }
    for (const sourcePath of replacements.keys()) roots.push({ sourcePath, kind: "snapshot" });
    const selected = new Map();
    const directories = new Set();
    async function visit(sourcePath, kind, ancestors = new Set()) {
      sourcePath = path.resolve(sourcePath);
      if (selected.has(sourcePath) || directories.has(sourcePath)) return;
      const replacement = replacements.get(sourcePath);
      if (replacement) {
        selected.set(sourcePath, {
          sourcePath,
          stagedPath: replacement.staged,
          kind: replacement.kind,
        });
        return;
      }
      if (skipped.has(sourcePath)) return;
      const stat = await exists(sourcePath);
      if (!stat) return;
      if (stat.isSymbolicLink() || (await fs.realpath(sourcePath)) !== sourcePath)
        throw new Error(`Linked backup path requires manual review: ${sourcePath}`);
      if (ancestors.has(sourcePath)) throw new Error(`Backup directory cycle: ${sourcePath}`);
      if (stat.isDirectory()) {
        directories.add(sourcePath);
        const next = new Set([...ancestors, sourcePath]);
        for (const name of (await fs.readdir(sourcePath)).sort())
          await visit(path.join(sourcePath, name), kind, next);
      } else if (stat.isFile()) {
        if (/\.sqlite(?:[.-].*)?$/.test(sourcePath) && inside(stateDir, sourcePath)) {
          if (
            /\.(?:bak|seal)$/.test(sourcePath) ||
            /\.pre-[^/\\]+\.bak$/.test(sourcePath) ||
            /(?:-wal|-shm|-journal|\.lock)$/.test(sourcePath)
          )
            return;
          throw new Error(`SQLite source was not captured by OpenClaw: ${sourcePath}`);
        }
        selected.set(sourcePath, { sourcePath, stagedPath: sourcePath, kind });
      } else throw new Error(`Unsupported backup entry: ${sourcePath}`);
    }
    for (const root of roots) await visit(root.sourcePath, root.kind);
    await plan.configCapture?.revalidate();
    const report = {
      scope: BACKUP_SCOPE,
      sourceVersion: JSON.parse(await fs.readFile(path.join(packageDir, "package.json"), "utf8"))
        .version,
      stateDir,
      desktopDir: path.resolve(desktopDir),
      workspaceDirs: plan.workspaceDirs,
      sqliteSnapshots: snapshots.length,
      verifiedSqlite: true,
      entries: [...selected.values()],
      directories: [...directories].sort(),
      protectedRoots: [...new Set(roots.map((root) => path.resolve(root.sourcePath)))],
      skippedPaths: [...skipped],
      unclassifiedPlugins: skippedUnclassifiedPlugins,
      excluded: [...EXCLUDED_STATE_PATHS, "runtime and plugin dependencies"],
      recoveryNotes: [
        "Lightweight upgrade recovery point, not an official full backup archive.",
        "Do not overwrite live databases or restore approvals/leases without owner validation.",
        ...(skippedUnclassifiedPlugins.length > 0
          ? [
              `User-managed plugins without declared backupResources were left untouched on disk and excluded from this lightweight recovery point: ${skippedUnclassifiedPlugins.join(", ")}.`,
            ]
          : []),
      ],
    };
    await fs.writeFile(output, JSON.stringify(report), { flag: "wx", mode: 0o600 });
    process.stderr.write(
      `Selected ${report.entries.length} files; ${snapshots.length} verified database snapshot artifacts. Models, browser profiles and installer/runtime caches are excluded.\n`,
    );
    return { scope: BACKUP_SCOPE, planPath: output, stateDir, verifiedSqlite: true };
  });
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const args = process.argv.slice(2);
    const option = (name) => {
      const index = args.indexOf(name);
      if (index < 0 || !args[index + 1]) throw new Error(`Missing ${name}`);
      return path.resolve(args[index + 1]);
    };
    const result = await createLightweightPlan({
      packageDir: option("--package"),
      output: option("--output"),
      desktopDir: option("--desktop"),
    });
    process.stdout.write(JSON.stringify(result));
  } catch (error) {
    process.stderr.write(`${formatBackupError(error)}\n`);
    process.exitCode = 1;
  }
}
