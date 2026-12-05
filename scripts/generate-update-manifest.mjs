import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const VERSION_PATTERN = /^v?(\d+(?:\.\d+){0,3})$/;

export function normalizeReleaseVersion(value) {
  if (typeof value !== "string") {
    throw new Error("Release version is required");
  }
  const match = VERSION_PATTERN.exec(value.trim());
  if (!match) {
    throw new Error(`Release version must be numeric, received: ${value}`);
  }
  return match[1];
}

export function sha256File(filePath) {
  const hash = createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function cleanChangelogBullet(line) {
  return line
    .replace(/^\s*[-*]\s+/, "")
    .replace(/\s*\(\[?[0-9a-f]{7,40}\]?\([^)]+\)\)\s*$/i, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .trim();
}

/**
 * Extracts bullet items for a specific version section from a release-please
 * formatted CHANGELOG.md (e.g. `## [1.0.3](...) (2026-12-05)` or `## 1.0.3`).
 */
export function extractChangelogNotes(changelogText, version, maxNotes = 20) {
  const normalized = normalizeReleaseVersion(version);
  const escaped = normalized.replaceAll(".", "\\.");
  const headingPattern = new RegExp(`^##\\s+\\[?v?${escaped}\\]?(?:\\([^)]*\\))?(?:\\s|$)`);
  const lines = String(changelogText ?? "").split(/\r?\n/);

  let inSection = false;
  const notes = [];
  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      if (inSection) break;
      if (headingPattern.test(line)) inSection = true;
      continue;
    }
    if (!inSection) continue;
    if (/^\s*[-*]\s+/.test(line)) {
      const cleaned = cleanChangelogBullet(line);
      if (cleaned) notes.push(cleaned);
      if (notes.length >= maxNotes) break;
    }
  }
  return notes;
}

export function buildUpdateManifest({
  version,
  installerPath,
  downloadUrl,
  changelogPath,
  releasedAt = new Date().toISOString(),
}) {
  const normalizedVersion = normalizeReleaseVersion(version);
  if (typeof downloadUrl !== "string" || !/^https:\/\//i.test(downloadUrl.trim())) {
    throw new Error("downloadUrl must be an https URL");
  }
  if (!installerPath || !fs.existsSync(installerPath)) {
    throw new Error(`Installer file not found: ${installerPath}`);
  }
  const sha256 = sha256File(installerPath);
  const releaseNotes =
    changelogPath && fs.existsSync(changelogPath)
      ? extractChangelogNotes(fs.readFileSync(changelogPath, "utf8"), normalizedVersion)
      : [];

  return {
    version: normalizedVersion,
    downloadUrl: downloadUrl.trim(),
    releasedAt,
    sha256,
    releaseNotes,
  };
}

function parseCliArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) {
      throw new Error(`Unexpected argument: ${arg}`);
    }
    const key = arg.slice(2);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`Missing value for --${key}`);
    }
    options[key] = value;
    index += 1;
  }
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseCliArgs(process.argv.slice(2));
  const manifest = buildUpdateManifest({
    version: args.version,
    installerPath: args.installer,
    downloadUrl: args["download-url"],
    changelogPath: args.changelog,
    releasedAt: args["released-at"] || new Date().toISOString(),
  });
  const outputPath = args.output;
  if (!outputPath) {
    throw new Error("Missing required --output path");
  }
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  console.log(
    `[update-manifest] Wrote ${outputPath} (version=${manifest.version}, sha256=${manifest.sha256.slice(0, 12)}..., notes=${manifest.releaseNotes.length})`,
  );
}
