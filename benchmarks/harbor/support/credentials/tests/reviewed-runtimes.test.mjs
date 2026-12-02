import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { exportsNamed, isReviewedCredentialRuntime } from "../reviewed-runtimes.mjs";
import { createProfile } from "../../../runtime/desktop.mjs";

test("credential adapter accepts only individually reviewed package versions", () => {
  for (const version of ["2026.10.10", "2026.11.13"])
    assert.equal(isReviewedCredentialRuntime({ name: "openclaw", version }), true);
  for (const metadata of [
    null,
    { name: "other", version: "2026.11.13" },
    { name: "openclaw", version: "2026.11.14" },
  ])
    assert.equal(isReviewedCredentialRuntime(metadata), false);
});

test("credential facade discovery handles minification without selecting private aliases", () => {
  assert.equal(exportsNamed("export { first, second };", ["first", "second"]), true);
  assert.equal(exportsNamed("export{first,second};", ["first", "second"]), true);
  assert.equal(exportsNamed("export{first as a,second as b};", ["first", "second"]), false);
  assert.equal(exportsNamed('import{first,second}from"./chunk.mjs";export{};', ["first"]), false);
});

test(
  "reviewed real runtime protects and round-trips a synthetic Copilot token",
  {
    skip: !process.env.MICROCLAW_HARBOR_TEST_OPENCLAW_DIR,
    timeout: 120000,
  },
  async () => {
    const packageDir = process.env.MICROCLAW_HARBOR_TEST_OPENCLAW_DIR;
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), "harbor-auth-roundtrip-"));
    const root = path.join(temp, "profile");
    try {
      const env = await createProfile(root, {
        model: { provider: "github-copilot", id: "synthetic" },
      });
      delete env.NODE_ENV;
      delete env.VITEST;
      const adapter = fileURLToPath(new URL("../copilot-test-credentials.mjs", import.meta.url));
      const run = (operation, input = "") =>
        new Promise((resolve, reject) => {
          const inspect = `
        import fs from 'node:fs/promises';
        import path from 'node:path';
        import { pathToFileURL } from 'node:url';
        const { exportsNamed } = await import(${JSON.stringify(new URL("../reviewed-runtimes.mjs", import.meta.url).href)});
        const dist = path.join(process.argv[1], 'dist');
        const candidates = [];
        for (const name of (await fs.readdir(dist)).filter(n => /^auth-profiles-[\\w-]+\\.mjs$/.test(n))) {
          if (exportsNamed(await fs.readFile(path.join(dist, name), 'utf8'), ['loadAuthProfileStoreWithoutExternalProfilesAsync', 'upsertAuthProfileAsync'])) candidates.push(name);
        }
        if (candidates.length !== 1) throw new Error('Unsupported runtime');
        const runtime = await import(pathToFileURL(path.join(dist, candidates[0])).href);
        const store = await runtime.loadAuthProfileStoreWithoutExternalProfilesAsync(path.join(process.env.OPENCLAW_STATE_DIR, 'agents/main/agent'), { allowKeychainPrompt: false });
        const profile = store.profiles['github-copilot:harbor-fixture'];
        console.log(JSON.stringify({ inline: typeof profile.token === 'string', source: profile.tokenRef?.source }));
      `;
          const args =
            operation === "inspect"
              ? ["--input-type=module", "-e", inspect, packageDir]
              : [adapter, operation, packageDir, path.join(root, "state")];
          const child = spawn(process.execPath, args, {
            env,
            windowsHide: true,
            stdio: ["pipe", "pipe", "pipe"],
            timeout: 60000,
          });
          let output = "";
          child.stdout.on("data", (chunk) => {
            output += chunk;
          });
          child.stderr.resume();
          child.on("error", reject);
          child.on("close", (code) =>
            code === 0
              ? resolve(JSON.parse(output))
              : reject(new Error(`Synthetic credential ${operation} failed (${code})`)),
          );
          child.stdin.end(input);
        });
      const payload = {
        schema: 1,
        provider: "github-copilot",
        profiles: {
          "github-copilot:harbor-fixture": {
            provider: "github-copilot",
            type: "token",
            token: "synthetic-harbor-roundtrip-token",
          },
        },
      };
      assert.deepEqual(await run("import", JSON.stringify(payload)), { restoredProfiles: 1 });
      // 11.13 uses the auth authority database; inspect through its API, not a legacy JSON file.
      assert.deepEqual(await run("inspect"), { inline: false, source: "store" });
      assert.deepEqual(await run("export"), payload);
      assert.equal((await run("status")).profileCount, 1);
    } finally {
      assert.equal(path.dirname(await fs.realpath(temp)), await fs.realpath(os.tmpdir()));
      assert.ok(path.basename(temp).startsWith("harbor-auth-roundtrip-"));
      await fs.rm(temp, { recursive: true, force: true });
    }
  },
);
