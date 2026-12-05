import * as fs from "fs";
import * as path from "path";

export interface AppBuildInfo {
  version: string;
  commit: string | null;
  dirty: boolean;
  buildDate: string | null;
}

const COMMIT_PATTERN = /^[0-9a-f]{7,40}$/i;

export function readAppBuildInfo(version: string, baseDir = __dirname): AppBuildInfo {
  const normalizedVersion = version.trim() || "0.0.0";
  const filePath = path.join(baseDir, "build-info.json");
  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const rawCommit = typeof parsed.commit === "string" ? parsed.commit.trim() : "";
    const commit = COMMIT_PATTERN.test(rawCommit) ? rawCommit.toLowerCase().slice(0, 7) : null;
    const dirty = commit !== null && parsed.dirty === true;
    const rawDate = typeof parsed.buildDate === "string" ? parsed.buildDate.trim() : "";
    const buildDate = rawDate && Number.isFinite(Date.parse(rawDate)) ? rawDate : null;
    return {
      version: normalizedVersion,
      commit,
      dirty,
      buildDate,
    };
  } catch {
    return {
      version: normalizedVersion,
      commit: null,
      dirty: false,
      buildDate: null,
    };
  }
}

export function formatAppVersion(info: Pick<AppBuildInfo, "version" | "commit" | "dirty">): string {
  if (!info.commit) return info.version;
  return `${info.version} (${info.commit}${info.dirty ? "-dirty" : ""})`;
}
