import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const COMMIT_PATTERN = /^[0-9a-f]{7,40}$/i;
const OVERRIDE_COMMIT_PATTERN = /^([0-9a-f]{7,40})(-dirty)?$/i;

function defaultGitExec(args, cwd) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    timeout: 5000,
  });
  if (result.error || result.status !== 0) return null;
  return (result.stdout ?? "").trim();
}

export function resolveBuildInfo({
  repoRoot,
  env = process.env,
  gitExec = defaultGitExec,
  now = () => new Date(),
} = {}) {
  let commit = null;
  let dirty = false;

  const override =
    typeof env.MICROCLAW_BUILD_COMMIT === "string" ? env.MICROCLAW_BUILD_COMMIT.trim() : "";
  if (override) {
    const match = OVERRIDE_COMMIT_PATTERN.exec(override);
    if (match) {
      commit = match[1].toLowerCase().slice(0, 7);
      dirty = Boolean(match[2]);
    }
  }

  if (!commit && repoRoot) {
    const rev = gitExec(["rev-parse", "--short=7", "HEAD"], repoRoot);
    if (rev && COMMIT_PATTERN.test(rev)) {
      commit = rev.toLowerCase();
      const status = gitExec(["status", "--porcelain", "--untracked-files=no"], repoRoot);
      dirty = typeof status === "string" && status.length > 0;
    }
  }

  if (!commit && typeof env.GITHUB_SHA === "string") {
    const sha = env.GITHUB_SHA.trim();
    if (COMMIT_PATTERN.test(sha)) {
      commit = sha.toLowerCase().slice(0, 7);
    }
  }

  let buildDate;
  const epoch = typeof env.SOURCE_DATE_EPOCH === "string" ? env.SOURCE_DATE_EPOCH.trim() : "";
  if (/^\d+$/.test(epoch)) {
    buildDate = new Date(Number.parseInt(epoch, 10) * 1000).toISOString();
  } else {
    buildDate = now().toISOString();
  }

  return { commit, dirty, buildDate };
}

export function writeBuildInfo(outputPath, info) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, `${JSON.stringify(info, null, 2)}\n`, "utf8");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const desktopDir = fileURLToPath(new URL("..", import.meta.url));
  const repoRoot = path.resolve(desktopDir, "..");
  const outputPath = path.join(desktopDir, "dist", "build-info.json");
  const info = resolveBuildInfo({ repoRoot });
  writeBuildInfo(outputPath, info);
  const label = info.commit ? `${info.commit}${info.dirty ? "-dirty" : ""}` : "unknown";
  console.log(`[build-info] Wrote ${path.relative(desktopDir, outputPath)} (commit=${label})`);
}
