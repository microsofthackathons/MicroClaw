import { createRequire } from "node:module";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import Ajv from "ajv";

const { patchSystemAgentInputSource, initializeSystemAgentInput, omitOptionalNulls } =
  createRequire(__filename)("./openclaw-system-agent-input-compat.mjs");
const fixture = `
const purposeDescription = "Operating purpose for a custom agent, saved in its workspace AGENTS.md";
const roleDescription = "Bundled role for create_agent; coordinator is the chief of staff";
const SystemAgentToolSchema = {
  type: "object", required: ["action"], properties: {
    action: {type: "string", enum: ["create_agent"]},
    role: {type: "string", enum: ["writer", "researcher", "coordinator"], description: roleDescription},
    purpose: {type: "string", description: purposeDescription},
    agentId: {type: "string"}, name: {type: "string"}, workspace: {type: "string"},
    approved: {type: "boolean"}, count: {type: "number"},
  },
};
function operationForAction(params) {
  const role = params.role;
  const optionalStrings = (...keys) => Object.fromEntries(keys
    .filter((key) => params[key]?.trim()).map((key) => [key, params[key].trim()]));
\t\t\tconst identity = optionalStrings("name", "purpose");
  const operation = { kind: "create-agent", ...params, ...identity };
  return operation;
}
const tool = { parameters: SystemAgentToolSchema, };
function create(params, stage) {
  const operation = operationForAction(params);
  stage(operation);
  return operation;
}
`;
// Run the patched input boundary, including the staging callback, rather than
// asserting that source merely contains a guard.
const { create, parameters, originalParameters } = new Function(
  "ToolInputError",
  patchSystemAgentInputSource(fixture) +
    "return {create, parameters: tool.parameters, originalParameters: SystemAgentToolSchema};",
)(Error);

describe("native system agent input compatibility", () => {
  it("accepts explicit absence on the wire and normalizes it before staging", () => {
    const args = {
      action: "create_agent",
      agentId: "custom",
      purpose: "Custom task",
      role: null,
      name: null,
      workspace: null,
      approved: null,
      count: null,
    };
    const ajv = new Ajv();
    expect(ajv.compile(originalParameters)(args)).toBe(false);
    expect(ajv.compile(parameters)(args)).toBe(true);
    const stage = vi.fn();
    expect(create(args, stage)).toEqual(
      create({ action: "create_agent", agentId: "custom", purpose: "Custom task" }, vi.fn()),
    );
    expect(stage).toHaveBeenCalledExactlyOnceWith({
      kind: "create-agent",
      action: "create_agent",
      agentId: "custom",
      purpose: "Custom task",
    });
    expect(args.role).toBeNull();
  });

  it("keeps required fields, invalid roles, and actual optional values strict", () => {
    const validate = new Ajv().compile(parameters);
    expect(validate({ action: null, role: null })).toBe(false);
    expect(validate({ role: null })).toBe(false);
    expect(validate({ action: "create_agent", role: "not-a-role" })).toBe(false);
    expect(
      omitOptionalNulls(
        { action: null, unknown: null, role: null, approved: false, name: "", count: 0 },
        originalParameters,
      ),
    ).toEqual({ action: null, unknown: null, approved: false, name: "", count: 0 });
  });

  it("keeps a selected bundled role and drops only explicit absent purpose", () => {
    const stage = vi.fn();
    expect(create({ agentId: "writer", role: "writer", purpose: null }, stage)).toEqual({
      kind: "create-agent",
      agentId: "writer",
      role: "writer",
    });
  });
  it("rejects conflicting purpose and role before staging any approval without changing the input", () => {
    const stage = vi.fn();
    for (const role of ["writer", "researcher", "coordinator"]) {
      const params = Object.freeze({
        agentId: "arbitrary-id",
        name: "Custom",
        purpose: "Research",
        role,
      });
      expect(() => create(params, stage)).toThrow("purpose and role are mutually exclusive");
      expect(params.role).toBe(role);
    }
    expect(stage).not.toHaveBeenCalled();
  });

  it("preserves both valid creation modes, including a custom purpose with a default workspace", () => {
    for (const params of [
      { agentId: "a", purpose: "Custom task" },
      { agentId: "b", purpose: "Custom task", workspace: "C:\\Work" },
      { agentId: "c", role: "writer" },
      { agentId: "d", role: "writer", purpose: "   " },
      { agentId: "e" },
    ]) {
      const stage = vi.fn();
      expect(create(params, stage)).toMatchObject(params);
      expect(stage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(params));
    }
  });

  it("allows a corrected request to stage a fresh proposal and leaves the original unchanged", () => {
    const stage = vi.fn();
    const invalid = Object.freeze({ agentId: "a", purpose: "Custom task", role: "writer" });
    expect(() => create(invalid, stage)).toThrow("no proposal has been staged");
    const { role: _role, ...corrected } = invalid;
    create(corrected, stage);
    expect(stage).toHaveBeenCalledExactlyOnceWith({ kind: "create-agent", ...corrected });
    expect(invalid.role).toBe("writer");
  });

  it("includes the constraint in the tool schema and rejects changed or ambiguous source", () => {
    expect(patchSystemAgentInputSource(fixture)).toContain(
      "omit role or set role=null when supplying purpose",
    );
    expect(() => patchSystemAgentInputSource(fixture + fixture)).toThrow("pinned contract");
    expect(() => patchSystemAgentInputSource("new contract")).toThrow("pinned contract");
  });

  it("leaves unrecognized releases and modified source untouched", () => {
    expect(initializeSystemAgentInput(undefined)).toBe(false);
    const root = mkdtempSync(resolve(tmpdir(), "microclaw-agent-input-"));
    const metadata = resolve(root, "package.json");
    const dist = resolve(root, "dist");
    const module = resolve(dist, "system-agent-tool-BF_B2-zb.mjs");
    try {
      writeFileSync(metadata, JSON.stringify({ name: "openclaw", version: "2099.1.1" }));
      expect(initializeSystemAgentInput(root)).toBe(false);
      writeFileSync(metadata, JSON.stringify({ name: "openclaw", version: "2026.10.10" }));
      mkdirSync(dist);
      writeFileSync(module, fixture);
      expect(initializeSystemAgentInput(root)).toBe(false);
      expect(readFileSync(module, "utf8")).toBe(fixture);
    } finally {
      for (const file of [metadata, module]) if (existsSync(file)) unlinkSync(file);
      if (existsSync(dist)) rmdirSync(dist);
      rmdirSync(root);
    }
  });

  it("ships and loads the input adapter independently of the display adapter", () => {
    const packaging = readFileSync(resolve(__dirname, "../electron-builder.yml"), "utf8");
    expect(packaging).toContain("to: openclaw-system-agent-input-compat.mjs");
    const main = readFileSync(resolve(__dirname, "main.ts"), "utf8");
    expect(main).toContain('gwEnv.MICROCLAW_SYSTEM_AGENT_INPUT_COMPAT = "1"');
    expect(main).toContain("pathToFileURL(systemAgentInputPath).href");
  });
});
