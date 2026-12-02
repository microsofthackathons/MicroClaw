import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { stageWeixinRuntime } from "./stage-weixin-runtime.mjs";

export const WEIXIN_RUNTIME_MANIFEST_CONTRACT = "microclaw.weixin-runtime.v1";
export const WEIXIN_VENDOR_ARCHIVE_NAME = "tencent-weixin-openclaw-weixin-2.4.10.repacked.tgz";
export const WEIXIN_VENDOR_ARCHIVE_SHA256 =
  "8453fa81e09fb66e86536c03a6da3f2a6a2ebf12962f6d72f5acb9733c8941e0";
export const WEIXIN_DEPENDENCY_ARCHIVES = [
  {
    name: "qrcode-terminal",
    version: "0.12.0",
    declaredVersion: "0.12.0",
    archiveName: "qrcode-terminal-0.12.0.tgz",
    sha256: "3a6260c4e0d80bd527a3f930e90ea2348c03646621f25aa0bd960ee205a0a706",
  },
  {
    name: "zod",
    version: "4.4.3",
    declaredVersion: "^4.3.6",
    archiveName: "zod-4.4.3.tgz",
    sha256: "ee38f17f533fd500610685a483ae2f413c26f4eb33a51684314563c8d60f279c",
  },
];

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(scriptDir, "..");
const repositoryDir = path.resolve(desktopDir, "..");
const sourceDir = path.join(repositoryDir, "plugins", "openclaw-weixin");
const vendorArchive = path.join(sourceDir, "vendor", WEIXIN_VENDOR_ARCHIVE_NAME);
const resourcesDir = path.join(desktopDir, "resources");
const resourceDir = path.join(resourcesDir, "openclaw-weixin");

function sha256File(filePath) {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function extractArchive(archive, destination) {
  fs.mkdirSync(destination, { recursive: true });
  const extraction = spawnSync(
    "tar",
    ["-xzf", archive, "-C", destination, "--strip-components=1"],
    { encoding: "utf8" },
  );
  if (extraction.error) throw extraction.error;
  if (extraction.status !== 0) {
    throw new Error(
      `Could not extract ${path.basename(archive)}: ${extraction.stderr || extraction.stdout}`,
    );
  }
}

function listRegularFiles(root) {
  const files = [];
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(root, absolute).replaceAll("\\", "/");
      if (relative === "microclaw-runtime.json") continue;
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile()) files.push(relative);
      else throw new Error(`Weixin resource contains an unsupported filesystem entry: ${relative}`);
    }
  };
  visit(root);
  return files.sort();
}

function prepareZodRuntime(root, packageJson) {
  const sourceDir = path.join(root, "src");
  if (
    !fs.statSync(sourceDir, { throwIfNoEntry: false })?.isDirectory() ||
    !packageJson.exports ||
    typeof packageJson.exports !== "object" ||
    Array.isArray(packageJson.exports)
  ) {
    throw new Error("The vendored Zod package does not have the expected runtime layout");
  }
  fs.rmSync(sourceDir, { recursive: true });
  for (const relative of listRegularFiles(root)) {
    if (/\.d\.(?:cts|ts)$/.test(relative)) fs.unlinkSync(path.join(root, relative));
  }
  delete packageJson.types;
  for (const conditions of Object.values(packageJson.exports)) {
    if (conditions && typeof conditions === "object" && !Array.isArray(conditions)) {
      delete conditions.types;
      delete conditions["@zod/source"];
    }
  }
  fs.writeFileSync(path.join(root, "package.json"), `${JSON.stringify(packageJson, null, 2)}\n`);
}

function readRequiredOpenClawExports(root) {
  const imports = new Set();
  const distRoot = path.join(root, "dist");
  for (const relative of listRegularFiles(distRoot)) {
    if (!/\.(?:js|mjs)$/.test(relative)) continue;
    const source = fs.readFileSync(path.join(distRoot, relative), "utf8");
    for (const match of source.matchAll(/["']openclaw\/([^"']+)["']/g)) {
      imports.add(`./${match[1]}`);
    }
  }
  return [...imports].sort();
}

export function writeWeixinRuntimeManifest(root) {
  const packageJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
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
    contract: WEIXIN_RUNTIME_MANIFEST_CONTRACT,
    packageName: packageJson.name,
    packageVersion: packageJson.version,
    sdkCompatibility: packageJson.microclaw?.sdkCompatibility,
    requiredOpenClawExports: readRequiredOpenClawExports(root),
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

export function prepareWeixinPluginResource({
  source = sourceDir,
  archive = vendorArchive,
  destination = resourceDir,
} = {}) {
  if (sha256File(archive) !== WEIXIN_VENDOR_ARCHIVE_SHA256) {
    throw new Error("The vendored Weixin archive hash does not match the pinned artifact");
  }
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const staging = path.join(
    path.dirname(destination),
    `.openclaw-weixin-stage-${process.pid}-${randomUUID()}`,
  );
  fs.mkdirSync(staging);
  try {
    extractArchive(archive, staging);
    stageWeixinRuntime(source, staging);
    fs.rmSync(path.join(staging, "node_modules", "openclaw"), {
      recursive: true,
      force: true,
    });
    const sourcePackage = JSON.parse(fs.readFileSync(path.join(source, "package.json"), "utf8"));
    if (sourcePackage.microclaw?.nativeAccountStorageVersion !== 1)
      throw new Error(
        "The Weixin source must declare its reviewed native account storage contract",
      );
    for (const dependency of WEIXIN_DEPENDENCY_ARCHIVES) {
      if (sourcePackage.dependencies?.[dependency.name] !== dependency.declaredVersion) {
        throw new Error(
          `The Weixin ${dependency.name} dependency no longer matches its pinned archive`,
        );
      }
      const dependencyArchive = path.join(source, "vendor", dependency.archiveName);
      if (sha256File(dependencyArchive) !== dependency.sha256) {
        throw new Error(`The vendored ${dependency.name} archive hash does not match`);
      }
      const dependencyRoot = path.join(staging, "node_modules", dependency.name);
      fs.rmSync(dependencyRoot, { recursive: true, force: true });
      extractArchive(dependencyArchive, dependencyRoot);
      const dependencyPackage = JSON.parse(
        fs.readFileSync(path.join(dependencyRoot, "package.json"), "utf8"),
      );
      if (
        dependencyPackage.name !== dependency.name ||
        dependencyPackage.version !== dependency.version
      ) {
        throw new Error(`The vendored ${dependency.name} package identity does not match`);
      }
      if (dependency.name === "zod") prepareZodRuntime(dependencyRoot, dependencyPackage);
    }
    const manifest = writeWeixinRuntimeManifest(staging);
    if (
      manifest.sdkCompatibility !== "2026.11.13" ||
      !fs.existsSync(path.join(staging, "dist", "index.js"))
    ) {
      throw new Error("The staged Weixin runtime is not compatible with OpenClaw 2026.11.13");
    }
    fs.rmSync(destination, { recursive: true, force: true });
    fs.renameSync(staging, destination);
    return manifest;
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const manifest = prepareWeixinPluginResource();
  console.log(
    `Prepared Weixin ${manifest.packageVersion} for OpenClaw ${manifest.sdkCompatibility} (${manifest.treeSha256}).`,
  );
}
