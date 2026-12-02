import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { atomicWrite } from "../runtime/atomic-write.mjs";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "harbor-atomic-"));
  t.after(async () => {
    assert.equal(path.dirname(await fs.realpath(root)), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("harbor-atomic-"));
    await fs.rm(root, { recursive: true, force: true });
  });
  const file = path.join(root, "index.html");
  await fs.writeFile(file, "previous complete report");
  return { root, file };
}

test("temporary Windows replacement locks preserve the old report until an atomic commit", async (t) => {
  const { root, file } = await fixture(t);
  const delays = [];
  let attempts = 0;
  await atomicWrite(file, "new complete report", {
    platform: "win32",
    wait: async (ms) => delays.push(ms),
    rename: async (temporary, target) => {
      assert.equal(await fs.readFile(target, "utf8"), "previous complete report");
      if (attempts++ < 2)
        throw Object.assign(new Error("synthetic sharing violation"), { code: "EPERM" });
      await fs.rename(temporary, target);
    },
  });
  assert.equal(await fs.readFile(file, "utf8"), "new complete report");
  assert.deepEqual(delays, [25, 50]);
  assert.deepEqual(await fs.readdir(root), ["index.html"]);
});

test("permanent or unrelated write failures stay bounded and retain the prior report", async (t) => {
  const { root, file } = await fixture(t);
  for (const [platform, code, expectedAttempts] of [
    ["win32", "EACCES", 8],
    ["win32", "ENOSPC", 1],
    ["linux", "EPERM", 1],
  ]) {
    let attempts = 0;
    await assert.rejects(
      atomicWrite(file, "uncommitted report", {
        platform,
        wait: async () => {},
        rename: async () => {
          attempts++;
          throw Object.assign(new Error("synthetic failure"), { code });
        },
      }),
      { code },
    );
    assert.equal(attempts, expectedAttempts);
    assert.equal(await fs.readFile(file, "utf8"), "previous complete report");
    assert.deepEqual(await fs.readdir(root), ["index.html"]);
  }
});

test("overlapping report writes never share or consume each other's staging file", async (t) => {
  const { root, file } = await fixture(t);
  const staged = [];
  let release;
  const ready = new Promise((resolve) => {
    release = resolve;
  });
  const rename = async (temporary, target) => {
    staged.push(temporary);
    if (staged.length === 2) release();
    await ready;
    await fs.rename(temporary, target);
  };
  await Promise.all([
    atomicWrite(file, "first", { rename }),
    atomicWrite(file, "second", { rename }),
  ]);
  assert.equal(new Set(staged).size, 2);
  assert.ok(["first", "second"].includes(await fs.readFile(file, "utf8")));
  assert.deepEqual(await fs.readdir(root), ["index.html"]);
});
