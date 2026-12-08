import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ensureDefaultQwenPlugin,
  prepareQwenProviderRuntime,
  QWEN_PACKAGE_NAME,
  QWEN_PACKAGE_VERSION,
  QWEN_PLUGIN_ID,
  QWEN_RESOURCE_DIR_NAME,
  QWEN_RUNTIME_CONTRACT,
  QWEN_RUNTIME_MANIFEST,
  qwenPluginAllowed,
} from "./qwen-provider-runtime";

const roots: string[] = [];

function write(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function makeQwenFixture(hostVersion = "2026.11.13") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-provider-runtime-"));
  roots.push(root);
  const source = path.join(root, "resources", QWEN_RESOURCE_DIR_NAME);
  const stateDir = path.join(root, "state");
  const hostPackageDir = path.join(root, "runtime", "node_modules", "openclaw");
  write(
    path.join(hostPackageDir, "package.json"),
    JSON.stringify({ name: "openclaw", version: hostVersion }),
  );
  const files: Record<string, string> = {
    "package.json": JSON.stringify({
      name: QWEN_PACKAGE_NAME,
      version: QWEN_PACKAGE_VERSION,
      openclaw: { extensions: ["./index.ts"], runtimeExtensions: ["./dist/index.js"] },
    }),
    "openclaw.plugin.json": JSON.stringify({ id: QWEN_PLUGIN_ID }),
    "dist/index.js": `export default { id: "${QWEN_PLUGIN_ID}" };\n`,
  };
  for (const [relative, content] of Object.entries(files)) {
    write(path.join(source, ...relative.split("/")), content);
  }
  const manifestFiles = Object.entries(files)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([relative, content]) => ({
      path: relative,
      size: Buffer.byteLength(content),
      sha256: createHash("sha256").update(content).digest("hex"),
    }));
  const treeSha256 = createHash("sha256")
    .update(manifestFiles.map((file) => `${file.path}|${file.size}|${file.sha256}`).join("\n"))
    .digest("hex");
  write(
    path.join(source, QWEN_RUNTIME_MANIFEST),
    JSON.stringify({
      contract: QWEN_RUNTIME_CONTRACT,
      packageName: QWEN_PACKAGE_NAME,
      packageVersion: QWEN_PACKAGE_VERSION,
      pluginId: QWEN_PLUGIN_ID,
      hostVersion,
      treeSha256,
      files: manifestFiles,
    }),
  );
  return { source, stateDir, hostPackageDir, treeSha256 };
}

afterEach(() => {
  while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("qwen-provider-runtime", () => {
  it("stages content-addressed Qwen provider bundle and reuses verified installs", () => {
    const fixture = makeQwenFixture("2026.11.13");
    const first = prepareQwenProviderRuntime(
      fixture.source,
      fixture.stateDir,
      fixture.hostPackageDir,
    );
    expect(first).toEqual({
      runtimeRoot: path.join(
        fixture.stateDir,
        "bundled-plugins",
        `${QWEN_RESOURCE_DIR_NAME}-${fixture.treeSha256}`,
      ),
      fingerprint: fixture.treeSha256,
      packageVersion: QWEN_PACKAGE_VERSION,
      hostVersion: "2026.11.13",
      changed: true,
    });
    const second = prepareQwenProviderRuntime(
      fixture.source,
      fixture.stateDir,
      fixture.hostPackageDir,
    );
    expect(second.changed).toBe(false);
    expect(second.runtimeRoot).toBe(first.runtimeRoot);
  });

  it("rejects tampered files or host version mismatches", () => {
    const mismatch = makeQwenFixture("2026.10.10");
    write(
      path.join(mismatch.hostPackageDir, "package.json"),
      JSON.stringify({ name: "openclaw", version: "2026.11.13" }),
    );
    expect(() =>
      prepareQwenProviderRuntime(mismatch.source, mismatch.stateDir, mismatch.hostPackageDir),
    ).toThrow(/pinned OpenClaw host/);

    const tampered = makeQwenFixture("2026.11.13");
    write(path.join(tampered.source, "dist", "index.js"), "export default { tampered: true };\n");
    expect(() =>
      prepareQwenProviderRuntime(tampered.source, tampered.stateDir, tampered.hostPackageDir),
    ).toThrow(/provenance validation/);
  });

  it("updates plugins.load.paths and respects explicit disable/deny policies", () => {
    const stateDir = path.join(os.tmpdir(), "qwen-config-test");
    const oldRoot = path.join(
      stateDir,
      "bundled-plugins",
      `${QWEN_RESOURCE_DIR_NAME}-${"0".repeat(64)}`,
    );
    const newRoot = path.join(
      stateDir,
      "bundled-plugins",
      `${QWEN_RESOURCE_DIR_NAME}-${"a".repeat(64)}`,
    );
    const config: {
      plugins: {
        allow?: string[];
        entries?: Record<string, { enabled?: boolean }>;
        load?: { paths?: string[] };
      };
    } = {
      plugins: {
        allow: ["openclaw-weixin"],
        load: { paths: [oldRoot, "C:\\custom\\plugin"] },
      },
    };
    expect(ensureDefaultQwenPlugin(config, newRoot)).toBe(true);
    expect(config.plugins.entries).toEqual({ qwen: { enabled: true } });
    expect(config.plugins.allow).toEqual(["openclaw-weixin", "qwen"]);
    expect(config.plugins.load?.paths).toEqual(["C:\\custom\\plugin", newRoot]);
    expect(ensureDefaultQwenPlugin(config, newRoot)).toBe(false);

    expect(qwenPluginAllowed({ plugins: { deny: ["qwen"] } })).toBe(false);
    expect(qwenPluginAllowed({ plugins: { entries: { qwen: { enabled: false } } } })).toBe(false);
    const disabledConfig = { plugins: { entries: { qwen: { enabled: false } } } };
    expect(ensureDefaultQwenPlugin(disabledConfig, newRoot)).toBe(false);
  });
});
