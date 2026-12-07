import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { credentialPaths, protectConfig, resolveCredentials } from "../runtime/credentials.mjs";

const cipher = {
  protect: async (bytes) => Buffer.from(`test-cipher:${bytes.toString("base64")}`),
  unprotect: async (bytes) => Buffer.from(bytes.toString().slice("test-cipher:".length), "base64"),
};
test("Harbor protects declared model secrets and verifies protected configuration before replacing input", async () => {
  assert.deepEqual(credentialPaths, [
    "model.apiKey",
    "qwen.apiKey",
    "minimax.apiKey",
    "brave.apiKey",
    "tavily.apiKey",
  ]);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "goals-model-secret-"));
  try {
    const file = path.join(root, "goals.json");
    await fs.writeFile(
      file,
      JSON.stringify({ schema: 1, model: { apiKey: "synthetic-model-secret" } }),
    );
    await protectConfig(file, cipher);
    const text = await fs.readFile(file, "utf8");
    assert.equal(text.includes("synthetic-model-secret"), false);
    const config = JSON.parse(text);
    assert.deepEqual(config.model.apiKey, { $secretRef: "model.apiKey" });
    assert.equal(
      (await resolveCredentials(config, file, cipher)).model.apiKey,
      "synthetic-model-secret",
    );
  } finally {
    assert.equal(path.dirname(root), os.tmpdir());
    await fs.rm(root, { recursive: true, force: true });
  }
});
test("a failed credential verification preserves the original input", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "goals-model-secret-"));
  try {
    const file = path.join(root, "goals.json"),
      original = JSON.stringify({ schema: 1, model: { apiKey: "synthetic" } });
    await fs.writeFile(file, original);
    await assert.rejects(
      protectConfig(file, { ...cipher, unprotect: async () => Buffer.from("wrong") }),
    );
    assert.equal(await fs.readFile(file, "utf8"), original);
  } finally {
    assert.equal(path.dirname(root), os.tmpdir());
    await fs.rm(root, { recursive: true, force: true });
  }
});
