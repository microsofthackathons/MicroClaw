import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configureIsolatedTestProfile } from "../../../desktop/src/isolated-test-profile.ts";

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "microclaw-profile-hook-"));
  for (const name of [
    "home",
    "appData",
    "userData",
    "sessionData",
    "temp",
    "localAppData",
    "state",
  ])
    fs.mkdirSync(path.join(root, name));
  const marker = path.join(root, "profile.json");
  fs.writeFileSync(
    marker,
    JSON.stringify({
      kind: "microclaw.test-profile.v1",
      disposable: true,
      token: "synthetic-marker",
    }),
  );
  return {
    root,
    marker,
    env: { MICROCLAW_TEST_PROFILE: marker, MICROCLAW_TEST_PROFILE_TOKEN: "synthetic-marker" },
  };
}
test("ordinary launches remain unchanged and test launches set every native path before use", () => {
  const value = fixture();
  try {
    const calls = [];
    const app = { setPath: (...args) => calls.push(args) };
    assert.equal(configureIsolatedTestProfile(app, {}), false);
    assert.equal(calls.length, 0);
    assert.equal(configureIsolatedTestProfile(app, value.env), true);
    assert.deepEqual(
      calls.map((c) => c[0]),
      ["home", "appData", "userData", "sessionData", "temp"],
    );
    assert.equal(value.env.OPENCLAW_STATE_DIR, path.join(value.root, "state"));
    assert.equal(value.env.USERPROFILE, path.join(value.root, "home"));
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});
test("invalid markers, conflicting modes, and missing directories never partially set paths", () => {
  for (const change of [
    (v) => (v.env.MICROCLAW_TEST_PROFILE_TOKEN = "wrong"),
    (v) => (v.env.MICROCLAW_TEST_PROFILE = "relative"),
    (v) => (v.env.MICROCLAW_PERF_FIXTURE = "performance-mode"),
    (v) => fs.rmdirSync(path.join(v.root, "state")),
    (v) =>
      fs.writeFileSync(
        v.marker,
        JSON.stringify({ kind: "other", disposable: true, token: "synthetic-marker" }),
      ),
  ]) {
    const value = fixture();
    try {
      change(value);
      const calls = [];
      assert.throws(() =>
        configureIsolatedTestProfile({ setPath: (...args) => calls.push(args) }, value.env),
      );
      assert.equal(calls.length, 0);
    } finally {
      fs.rmSync(value.root, { recursive: true, force: true });
    }
  }
});
test("a junction cannot redirect the native home path outside the disposable profile", () => {
  const value = fixture();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "microclaw-profile-outside-"));
  try {
    fs.rmdirSync(path.join(value.root, "home"));
    fs.symlinkSync(
      outside,
      path.join(value.root, "home"),
      process.platform === "win32" ? "junction" : "dir",
    );
    assert.throws(() =>
      configureIsolatedTestProfile(
        {
          setPath() {
            assert.fail("must validate first");
          },
        },
        value.env,
      ),
    );
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
