import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  INSTALLER_BUNDLED_PLUGINS_ARGUMENT,
  INSTALLER_BUNDLED_PLUGINS_RECEIPT,
  prepareInstallerBundledPlugins,
} from "./installer-bundled-plugins";
import {
  QWEN_PACKAGE_NAME,
  QWEN_PACKAGE_VERSION,
  QWEN_PLUGIN_ID,
  QWEN_RESOURCE_DIR_NAME,
  QWEN_RUNTIME_CONTRACT,
  QWEN_RUNTIME_MANIFEST,
} from "./qwen-provider-runtime";

const roots: string[] = [];

function write(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function makeFixture(hostVersion = "2026.11.13") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "installer-bundled-plugins-"));
  roots.push(root);
  const todoPluginSource = path.join(root, "resources", "microclaw-todos");
  const qwenPluginSource = path.join(root, "resources", QWEN_RESOURCE_DIR_NAME);
  const stateDir = path.join(root, "state");
  const hostPackageDir = path.join(root, "runtime", "node_modules", "openclaw");

  write(
    path.join(hostPackageDir, "package.json"),
    JSON.stringify({ name: "openclaw", version: hostVersion }),
  );
  write(
    path.join(todoPluginSource, "package.json"),
    JSON.stringify({
      name: "@microclaw/todos",
      version: "0.1.0",
      peerDependencies: { openclaw: hostVersion },
      openclaw: { extensions: ["./index.mjs"] },
    }),
  );
  write(
    path.join(todoPluginSource, "openclaw.plugin.json"),
    JSON.stringify({ id: "microclaw-todos" }),
  );
  write(path.join(todoPluginSource, "index.mjs"), "export default {};\n");
  write(path.join(todoPluginSource, "store.mjs"), "export class TodoStore {}\n");

  const qwenFiles: Record<string, string> = {
    "package.json": JSON.stringify({
      name: QWEN_PACKAGE_NAME,
      version: QWEN_PACKAGE_VERSION,
      openclaw: { extensions: ["./index.ts"], runtimeExtensions: ["./dist/index.js"] },
    }),
    "openclaw.plugin.json": JSON.stringify({ id: QWEN_PLUGIN_ID }),
    "dist/index.js": `export default { id: "${QWEN_PLUGIN_ID}", host: "${hostVersion}" };\n`,
  };
  for (const [relative, content] of Object.entries(qwenFiles)) {
    write(path.join(qwenPluginSource, ...relative.split("/")), content);
  }
  const qwenManifestFiles = Object.entries(qwenFiles)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([relative, content]) => ({
      path: relative,
      size: Buffer.byteLength(content),
      sha256: createHash("sha256").update(content).digest("hex"),
    }));
  const qwenTreeSha256 = createHash("sha256")
    .update(qwenManifestFiles.map((file) => `${file.path}|${file.size}|${file.sha256}`).join("\n"))
    .digest("hex");
  write(
    path.join(qwenPluginSource, QWEN_RUNTIME_MANIFEST),
    JSON.stringify({
      contract: QWEN_RUNTIME_CONTRACT,
      packageName: QWEN_PACKAGE_NAME,
      packageVersion: QWEN_PACKAGE_VERSION,
      pluginId: QWEN_PLUGIN_ID,
      hostVersion,
      treeSha256: qwenTreeSha256,
      files: qwenManifestFiles,
    }),
  );

  return { todoPluginSource, qwenPluginSource, stateDir, hostPackageDir };
}

afterEach(() => {
  while (roots.length) {
    fs.rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe("installer bundled plugin preparation", () => {
  it("prepares microclaw-todos and openclaw-qwen for the pinned OpenClaw host", () => {
    const fixture = makeFixture("2026.11.13");
    const receipt = prepareInstallerBundledPlugins(fixture);

    expect(INSTALLER_BUNDLED_PLUGINS_ARGUMENT).toBe("--prepare-installer-bundled-plugins");
    expect(INSTALLER_BUNDLED_PLUGINS_RECEIPT).toBe("MICROCLAW_INSTALLER_BUNDLED_PLUGINS ");
    expect(receipt.microclawTodos).toEqual({
      id: "microclaw-todos",
      runtimeRoot: path.join(
        fixture.stateDir,
        "bundled-plugins",
        `microclaw-todos-${receipt.microclawTodos.fingerprint}`,
      ),
      fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      hostVersion: "2026.11.13",
    });
    expect(receipt.openclawQwen).toEqual({
      id: QWEN_PLUGIN_ID,
      runtimeRoot: path.join(
        fixture.stateDir,
        "bundled-plugins",
        `${QWEN_RESOURCE_DIR_NAME}-${receipt.openclawQwen.fingerprint}`,
      ),
      fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      hostVersion: "2026.11.13",
    });
    expect(fs.existsSync(path.join(receipt.microclawTodos.runtimeRoot, "index.mjs"))).toBe(true);
    expect(fs.existsSync(path.join(receipt.openclawQwen.runtimeRoot, "dist", "index.js"))).toBe(
      true,
    );
  });

  it("publishes new content-addressed todo and Qwen bundles without deleting older bundles", () => {
    const older = makeFixture("2026.10.10");
    const first = prepareInstallerBundledPlugins(older);
    const newer = makeFixture("2026.11.13");
    newer.stateDir = older.stateDir;

    const second = prepareInstallerBundledPlugins(newer);

    expect(second.microclawTodos.runtimeRoot).not.toBe(first.microclawTodos.runtimeRoot);
    expect(second.openclawQwen.runtimeRoot).not.toBe(first.openclawQwen.runtimeRoot);
    expect(fs.existsSync(first.microclawTodos.runtimeRoot)).toBe(true);
    expect(fs.existsSync(second.microclawTodos.runtimeRoot)).toBe(true);
    expect(fs.existsSync(first.openclawQwen.runtimeRoot)).toBe(true);
    expect(fs.existsSync(second.openclawQwen.runtimeRoot)).toBe(true);
  });

  it("fails when microclaw-todos targets a different OpenClaw host version", () => {
    const fixture = makeFixture("2026.11.13");
    write(
      path.join(fixture.todoPluginSource, "package.json"),
      JSON.stringify({
        name: "@microclaw/todos",
        version: "0.1.0",
        peerDependencies: { openclaw: "2026.10.10" },
        openclaw: { extensions: ["./index.mjs"] },
      }),
    );

    expect(() => prepareInstallerBundledPlugins(fixture)).toThrow(/pinned OpenClaw host/);
  });
});
