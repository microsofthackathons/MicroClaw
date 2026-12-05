import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveBuildInfo, writeBuildInfo } from "./prepare-build-info.mjs";

test("resolveBuildInfo reads clean and dirty git commits without OpenClaw metadata", () => {
  const clean = resolveBuildInfo({
    repoRoot: "/repo",
    env: {},
    gitExec: (args) => (args[0] === "rev-parse" ? "C5134C3" : ""),
    now: () => new Date("2026-12-05T01:30:00.000Z"),
  });
  assert.deepEqual(clean, {
    commit: "c5134c3",
    dirty: false,
    buildDate: "2026-12-05T01:30:00.000Z",
  });

  const dirty = resolveBuildInfo({
    repoRoot: "/repo",
    env: {},
    gitExec: (args) => (args[0] === "rev-parse" ? "a1b2c3d" : " M desktop/src/main.ts"),
    now: () => new Date("2026-12-05T01:30:00.000Z"),
  });
  assert.deepEqual(dirty, {
    commit: "a1b2c3d",
    dirty: true,
    buildDate: "2026-12-05T01:30:00.000Z",
  });
});

test("resolveBuildInfo honors MICROCLAW_BUILD_COMMIT, GITHUB_SHA fallback, and SOURCE_DATE_EPOCH", () => {
  const explicit = resolveBuildInfo({
    repoRoot: "/repo",
    env: {
      MICROCLAW_BUILD_COMMIT: "02F30C4D9BEBBAAF13E1614C05C0C7C5C204FD79-dirty",
      SOURCE_DATE_EPOCH: "1796434200",
    },
    gitExec: () => {
      throw new Error("should not run git when explicit override is set");
    },
  });
  assert.deepEqual(explicit, {
    commit: "02f30c4",
    dirty: true,
    buildDate: "2026-12-05T01:30:00.000Z",
  });

  const ciFallback = resolveBuildInfo({
    repoRoot: "/repo",
    env: { GITHUB_SHA: "ABCDEF1234567890ABCDEF1234567890ABCDEF12" },
    gitExec: () => null,
    now: () => new Date("2026-12-05T01:30:00.000Z"),
  });
  assert.deepEqual(ciFallback, {
    commit: "abcdef1",
    dirty: false,
    buildDate: "2026-12-05T01:30:00.000Z",
  });

  const missing = resolveBuildInfo({
    repoRoot: "/repo",
    env: { MICROCLAW_BUILD_COMMIT: "not-a-sha" },
    gitExec: () => null,
    now: () => new Date("2026-12-05T01:30:00.000Z"),
  });
  assert.deepEqual(missing, {
    commit: null,
    dirty: false,
    buildDate: "2026-12-05T01:30:00.000Z",
  });
});

test("writeBuildInfo creates parent directory and persists valid JSON", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "microclaw-build-info-"));
  try {
    const out = path.join(dir, "dist", "build-info.json");
    writeBuildInfo(out, {
      commit: "c5134c3",
      dirty: false,
      buildDate: "2026-12-05T01:30:00.000Z",
    });
    assert.deepEqual(JSON.parse(fs.readFileSync(out, "utf8")), {
      commit: "c5134c3",
      dirty: false,
      buildDate: "2026-12-05T01:30:00.000Z",
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
