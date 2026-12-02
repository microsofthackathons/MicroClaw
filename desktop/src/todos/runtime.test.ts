import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { afterEach, expect, it } from "vitest";
import {
  ensureTodoPlugin,
  prepareTodoRuntime,
  resolveTodoPluginRoot,
  todoPluginEnabled,
  TODO_TOOLS,
} from "./runtime";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
it("publishes a pinned immutable bundle and refuses modified cached source", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "todo-runtime-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "host"));
  fs.writeFileSync(path.join(root, "host/package.json"), JSON.stringify({ version: "2026.11.13" }));
  const source = path.resolve("../plugins/microclaw-todos");
  expect(resolveTodoPluginRoot(false, "unused")).toBe(source);
  const runtime = prepareTodoRuntime(source, root, path.join(root, "host"));
  expect(prepareTodoRuntime(source, root, path.join(root, "host"))).toBe(runtime);
  fs.appendFileSync(path.join(runtime, "index.mjs"), "\n//changed");
  expect(() => prepareTodoRuntime(source, root, path.join(root, "host"))).toThrow(/integrity/);
});
it("keeps explicit plugin and tool restrictions, and converges without duplicate paths", () => {
  const config = { plugins: { allow: ["existing"] }, tools: { allow: ["read"] } };
  expect(ensureTodoPlugin(config, "C:/runtime/todos")).toBe(true);
  expect(ensureTodoPlugin(config, "C:/runtime/todos")).toBe(false);
  expect(config.tools).toEqual({ allow: ["read"] });
  expect(todoPluginEnabled({ plugins: { deny: ["microclaw-todos"] } })).toBe(false);
  const disabled = { plugins: { entries: { "microclaw-todos": { enabled: false } } } };
  expect(ensureTodoPlugin(disabled, "unused")).toBe(false);
  const defaults = {};
  ensureTodoPlugin(defaults, "C:/runtime/todos");
  expect(defaults).toMatchObject({ tools: { alsoAllow: TODO_TOOLS } });
});
