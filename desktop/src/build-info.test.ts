import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { formatAppVersion, readAppBuildInfo } from "./build-info";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "microclaw-build-info-ts-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("readAppBuildInfo", () => {
  it("reads commit, dirty flag, and buildDate from build-info.json", () => {
    const dir = createTempDir();
    fs.writeFileSync(
      path.join(dir, "build-info.json"),
      JSON.stringify({
        commit: "C5134C3ABCDEF",
        dirty: true,
        buildDate: "2026-12-05T01:30:00.000Z",
      }),
      "utf-8",
    );

    const info = readAppBuildInfo("1.0.2", dir);
    expect(info).toEqual({
      version: "1.0.2",
      commit: "c5134c3",
      dirty: true,
      buildDate: "2026-12-05T01:30:00.000Z",
    });
    expect(formatAppVersion(info)).toBe("1.0.2 (c5134c3-dirty)");
  });

  it("falls back gracefully when build-info.json is missing or invalid", () => {
    const missingDir = createTempDir();
    expect(readAppBuildInfo("1.0.2", missingDir)).toEqual({
      version: "1.0.2",
      commit: null,
      dirty: false,
      buildDate: null,
    });
    expect(formatAppVersion({ version: "1.0.2", commit: null, dirty: false })).toBe("1.0.2");

    const invalidDir = createTempDir();
    fs.writeFileSync(
      path.join(invalidDir, "build-info.json"),
      JSON.stringify({ commit: "not-hex!", dirty: true, buildDate: "invalid-date" }),
      "utf-8",
    );
    expect(readAppBuildInfo("1.0.2", invalidDir)).toEqual({
      version: "1.0.2",
      commit: null,
      dirty: false,
      buildDate: null,
    });

    const brokenDir = createTempDir();
    fs.writeFileSync(path.join(brokenDir, "build-info.json"), "{broken json", "utf-8");
    expect(readAppBuildInfo("1.0.2", brokenDir)).toEqual({
      version: "1.0.2",
      commit: null,
      dirty: false,
      buildDate: null,
    });
  });
});
