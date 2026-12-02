import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  INSTALLER_BUNDLED_PLUGINS_ARGUMENT,
  INSTALLER_BUNDLED_PLUGINS_RECEIPT,
  prepareInstallerBundledPlugins,
} from "./installer-bundled-plugins";

const roots: string[] = [];

function write(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function makeFixture(hostVersion = "2026.11.13") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "installer-bundled-plugins-"));
  roots.push(root);
  const todoPluginSource = path.join(root, "resources", "microclaw-todos");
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

  return { todoPluginSource, stateDir, hostPackageDir };
}

afterEach(() => {
  while (roots.length) {
    fs.rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe("installer bundled plugin preparation", () => {
  it("prepares microclaw-todos for the pinned OpenClaw host", () => {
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
    expect(fs.existsSync(path.join(receipt.microclawTodos.runtimeRoot, "index.mjs"))).toBe(true);
  });

  it("publishes a new content-addressed todo bundle without deleting the older bundle", () => {
    const older = makeFixture("2026.10.10");
    const first = prepareInstallerBundledPlugins(older);
    const newer = makeFixture("2026.11.13");
    newer.stateDir = older.stateDir;

    const second = prepareInstallerBundledPlugins(newer);

    expect(second.microclawTodos.runtimeRoot).not.toBe(first.microclawTodos.runtimeRoot);
    expect(fs.existsSync(first.microclawTodos.runtimeRoot)).toBe(true);
    expect(fs.existsSync(second.microclawTodos.runtimeRoot)).toBe(true);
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
