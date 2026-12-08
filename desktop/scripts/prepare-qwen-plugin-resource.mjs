import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readOpenClawTarget } from "./openclaw-resource.mjs";
import { npmRegistryEnvironment, resolveBuildNpmRegistry } from "./npm-registry.mjs";

export const QWEN_RUNTIME_MANIFEST_CONTRACT = "microclaw.qwen-runtime.v1";
export const QWEN_PLUGIN_ID = "qwen";
export const QWEN_PACKAGE_NAME = "@openclaw/qwen-provider";
export const QWEN_PACKAGE_VERSION = "2026.11.12";
export const QWEN_PACKAGE_INTEGRITY =
  "sha512-xltk8Pooq0JVuOGvyB2dI+Ux2NkyUW0FxvitUOQZ4C3QwsungnvzTaeWZUTGvBAdmKJgy3/Ca5P6hk3pMKkUrA==";
export const QWEN_RESOURCE_DIR_NAME = "openclaw-qwen";

const desktop = fileURLToPath(new URL("..", import.meta.url));
const repository = path.resolve(desktop, "..");
const resources = path.join(desktop, "resources");
const destination = path.join(resources, QWEN_RESOURCE_DIR_NAME);

function sha256File(filePath) {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function sha512Integrity(filePath) {
  return `sha512-${createHash("sha512").update(fs.readFileSync(filePath)).digest("base64")}`;
}

function listRegularFiles(root) {
  const files = [];
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(root, absolute).replaceAll("\\", "/");
      if (relative === "microclaw-runtime.json") continue;
      if (entry.isSymbolicLink()) {
        throw new Error(`Qwen resource must not contain symbolic links: ${relative}`);
      }
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile()) files.push(relative);
      else throw new Error(`Qwen resource contains an unsupported filesystem entry: ${relative}`);
    }
  };
  visit(root);
  return files.sort();
}

function extractArchive(archive, target) {
  fs.mkdirSync(target, { recursive: true });
  const extraction = spawnSync("tar", ["-xzf", archive, "-C", target, "--strip-components=1"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (extraction.error) throw extraction.error;
  if (extraction.status !== 0) {
    throw new Error(
      `Could not extract ${path.basename(archive)}: ${extraction.stderr || extraction.stdout}`,
    );
  }
}

function hasRuntimeEntrypoint(packageJson) {
  const runtimeExtensions = packageJson.openclaw?.runtimeExtensions;
  const extensions = packageJson.openclaw?.extensions;
  return (
    (Array.isArray(runtimeExtensions) && runtimeExtensions.includes("./dist/index.js")) ||
    (Array.isArray(extensions) && extensions.includes("./dist/index.js"))
  );
}

export function verifyQwenPluginResource(root, hostVersion = readOpenClawTarget(repository)) {
  const manifestPath = path.join(root, "microclaw-runtime.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error("Qwen runtime manifest is missing");
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (
    !manifest ||
    manifest.contract !== QWEN_RUNTIME_MANIFEST_CONTRACT ||
    manifest.packageName !== QWEN_PACKAGE_NAME ||
    manifest.packageVersion !== QWEN_PACKAGE_VERSION ||
    manifest.pluginId !== QWEN_PLUGIN_ID ||
    manifest.hostVersion !== hostVersion ||
    typeof manifest.treeSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(manifest.treeSha256) ||
    !Array.isArray(manifest.files) ||
    manifest.files.length === 0
  ) {
    throw new Error("Qwen runtime manifest does not match pinned target");
  }
  const packageJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const pluginManifest = JSON.parse(
    fs.readFileSync(path.join(root, "openclaw.plugin.json"), "utf8"),
  );
  if (
    packageJson.name !== QWEN_PACKAGE_NAME ||
    packageJson.version !== QWEN_PACKAGE_VERSION ||
    pluginManifest.id !== QWEN_PLUGIN_ID ||
    !hasRuntimeEntrypoint(packageJson) ||
    !fs.existsSync(path.join(root, "dist", "index.js"))
  ) {
    throw new Error("Qwen runtime package identity is invalid");
  }
  const actualFiles = listRegularFiles(root);
  const expectedFiles = manifest.files.map((file) => file.path).sort();
  if (JSON.stringify(actualFiles) !== JSON.stringify(expectedFiles)) {
    throw new Error("Qwen runtime file tree does not match manifest");
  }
  for (const file of manifest.files) {
    const absolute = path.join(root, ...file.path.split("/"));
    const stat = fs.lstatSync(absolute);
    if (!stat.isFile() || stat.size !== file.size || sha256File(absolute) !== file.sha256) {
      throw new Error(`Qwen runtime file failed integrity verification: ${file.path}`);
    }
  }
  const expectedTreeSha256 = createHash("sha256")
    .update(manifest.files.map((file) => `${file.path}|${file.size}|${file.sha256}`).join("\n"))
    .digest("hex");
  if (expectedTreeSha256 !== manifest.treeSha256) {
    throw new Error("Qwen runtime tree hash mismatch");
  }
  return manifest;
}

export function writeQwenRuntimeManifest(root, hostVersion) {
  const packageJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const pluginManifest = JSON.parse(
    fs.readFileSync(path.join(root, "openclaw.plugin.json"), "utf8"),
  );
  if (
    packageJson.name !== QWEN_PACKAGE_NAME ||
    packageJson.version !== QWEN_PACKAGE_VERSION ||
    pluginManifest.id !== QWEN_PLUGIN_ID ||
    !hasRuntimeEntrypoint(packageJson) ||
    !fs.existsSync(path.join(root, "dist", "index.js"))
  ) {
    throw new Error("The staged Qwen runtime does not satisfy its package contract");
  }
  const files = listRegularFiles(root).map((relativePath) => {
    const absolute = path.join(root, relativePath);
    return {
      path: relativePath,
      size: fs.statSync(absolute).size,
      sha256: sha256File(absolute),
    };
  });
  const treeSha256 = createHash("sha256")
    .update(files.map((file) => `${file.path}|${file.size}|${file.sha256}`).join("\n"), "utf8")
    .digest("hex");
  const manifest = {
    contract: QWEN_RUNTIME_MANIFEST_CONTRACT,
    packageName: packageJson.name,
    packageVersion: packageJson.version,
    pluginId: QWEN_PLUGIN_ID,
    hostVersion,
    treeSha256,
    files,
  };
  fs.writeFileSync(
    path.join(root, "microclaw-runtime.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  return manifest;
}

export function prepareQwenPluginResource({
  resourcesDir = resources,
  targetDir = destination,
  hostVersion = readOpenClawTarget(repository),
  registry = resolveBuildNpmRegistry(),
} = {}) {
  try {
    return verifyQwenPluginResource(targetDir, hostVersion);
  } catch {
    // Prepare or refresh resource below.
  }

  const npmCli =
    process.env.npm_execpath ||
    path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  if (!fs.existsSync(npmCli)) {
    throw new Error("Run using npm run prepare-qwen-plugin-resource");
  }
  const registryEnv = npmRegistryEnvironment(process.env, registry);
  fs.mkdirSync(resourcesDir, { recursive: true });
  const workDir = path.join(
    path.dirname(targetDir),
    `.openclaw-qwen-stage-${process.pid}-${randomUUID()}`,
  );
  const packDir = path.join(workDir, "pack");
  const stagedDir = path.join(workDir, "runtime");
  fs.mkdirSync(packDir, { recursive: true });
  try {
    const packResult = spawnSync(
      process.execPath,
      [
        npmCli,
        "pack",
        `${QWEN_PACKAGE_NAME}@${QWEN_PACKAGE_VERSION}`,
        "--registry",
        registry,
        "--json",
        "--pack-destination",
        packDir,
      ],
      {
        cwd: workDir,
        encoding: "utf8",
        windowsHide: true,
        env: registryEnv,
      },
    );
    if (packResult.error) throw packResult.error;
    if (packResult.status !== 0) {
      throw new Error(
        `Qwen provider package download failed: ${(packResult.stderr || packResult.stdout || "").trim()}`,
      );
    }
    const packed = JSON.parse(packResult.stdout);
    const tarball = path.join(packDir, packed[0].filename);
    const integrity = sha512Integrity(tarball);
    if (integrity !== QWEN_PACKAGE_INTEGRITY) {
      throw new Error(
        `Qwen provider tarball integrity mismatch: expected ${QWEN_PACKAGE_INTEGRITY}, got ${integrity}`,
      );
    }
    extractArchive(tarball, stagedDir);
    const manifest = writeQwenRuntimeManifest(stagedDir, hostVersion);
    verifyQwenPluginResource(stagedDir, hostVersion);
    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.renameSync(stagedDir, targetDir);
    return manifest;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const manifest = prepareQwenPluginResource();
  console.log(
    `Prepared Qwen provider ${manifest.packageVersion} for OpenClaw ${manifest.hostVersion} (${manifest.treeSha256}).`,
  );
}
