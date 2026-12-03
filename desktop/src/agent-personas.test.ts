import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { getAgentSkills, matchesSkill, resolveSkillFilterNames } from "./agent-catalog";
import {
  AGENT_PERSONAS,
  DEFAULT_AGENT_PERSONAS,
  CREATIVE_MUSE_LEGACY_PIPELINE_MARKER,
  CREATIVE_MUSE_PIPELINE_SECTION,
  ensureAgentPersonasConfig,
  getAgentPersona,
  getAgentWorkspacePath,
  listConfiguredAgents,
  MARKET_SENTINEL_FINANCIAL_BOUNDARY_SECTION,
  MARKET_SENTINEL_OPERATING_BOUNDARY_SECTION,
  OFFICE_ARTISAN_ARTIFACT_BOUNDARY_SECTION,
  removeConfiguredAgent,
  resolveAgentPersonaWorkspace,
  seedAgentPersonaWorkspace,
  seedAgentPersonaWorkspaces,
  synchronizeAgentWindowsNodeInstructions,
} from "./agent-personas";
import { readAgentRoster } from "./agent-roster";
import {
  updateWindowsNodeInstructions,
  WINDOWS_NODE_ACCESS_INSTRUCTIONS,
} from "./windows-node-command-instructions";

const tempDirs: string[] = [];

function createStateDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "microclaw-agent-personas-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

type AgentListEntry = { id: string; skills?: readonly string[] } & Record<string, unknown>;

function agentList(config: { agents?: unknown }): AgentListEntry[] {
  return readAgentRoster(config.agents).map(({ id, config: entry }) => ({
    ...entry,
    id,
  })) as AgentListEntry[];
}

describe("agent personas", () => {
  it("registers only main for a new installation", () => {
    const stateDir = createStateDir();
    const config = { agents: { defaults: { model: "custom/model" } } };

    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(true);
    expect(listConfiguredAgents(config)).toEqual([{ id: "main", name: "Assistant" }]);
    expect(config.agents).not.toHaveProperty("list");
    expect(config.agents).not.toHaveProperty("entries.main.default");
    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(false);
  });

  it("preserves keyed entries while retiring single-agent default markers", () => {
    const stateDir = createStateDir();
    const agents: Record<string, unknown> = {
      entries: {
        main: { name: "Existing Assistant", default: true },
      },
    };
    const config = {
      agents,
    };

    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(true);
    expect(agents).not.toHaveProperty("list");
    expect(agents).toHaveProperty("entries.main.name", "Existing Assistant");
    expect(agents).not.toHaveProperty("entries.main.default");
    expect(listConfiguredAgents(config)).toEqual([{ id: "main", name: "Existing Assistant" }]);
    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(false);
  });

  it("adds a second keyed agent with explicit ownership without moving the main workspace", () => {
    const stateDir = createStateDir();
    const agents: Record<string, unknown> = {
      defaults: { workspace: path.join(stateDir, "existing-workspace") },
      entries: { main: { name: "Existing Assistant" } },
    };
    const config = { agents };
    const main = getAgentPersona("main")!;
    const archive = getAgentPersona("master-archive")!;
    const originalWorkspace = resolveAgentPersonaWorkspace(config, stateDir, main);

    expect(
      ensureAgentPersonasConfig(config, stateDir, [...DEFAULT_AGENT_PERSONAS, archive]).changed,
    ).toBe(true);

    expect(agents).toHaveProperty("ownership", "explicit");
    expect(agents).not.toHaveProperty("list");
    expect(agents).not.toHaveProperty("entries.main.default");
    expect(agents).toHaveProperty("entries.main.workspace", originalWorkspace);
    expect(agents).not.toHaveProperty("entries.master-archive.default");
    expect(agentList(config).filter((entry) => Object.hasOwn(entry, "default"))).toHaveLength(0);
    expect(resolveAgentPersonaWorkspace(config, stateDir, main)).toBe(originalWorkspace);
    expect(
      ensureAgentPersonasConfig(config, stateDir, [...DEFAULT_AGENT_PERSONAS, archive]).changed,
    ).toBe(false);
    expect(removeConfiguredAgent(config, "master-archive").changed).toBe(true);
    expect(agents).toHaveProperty("ownership", "explicit");
    expect(resolveAgentPersonaWorkspace(config, stateDir, main)).toBe(originalWorkspace);
  });

  it("repairs an existing markerless keyed fleet before Gateway startup", () => {
    const stateDir = createStateDir();
    const agents: Record<string, unknown> = {
      entries: { main: { name: "Assistant" }, "master-archive": { name: "Master Archive" } },
    };
    const config = { agents };

    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(true);
    expect(agents).toHaveProperty("ownership", "explicit");
    expect(agents).toHaveProperty("entries.main.workspace", path.join(stateDir, "workspace"));
    expect(agents).toHaveProperty("defaults.systemAgent.agentId", "main");
    expect(agentList(config).every((entry) => !Object.hasOwn(entry, "default"))).toBe(true);
    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(false);
  });

  it("preserves the effective legacy default and removes extra default markers", () => {
    const stateDir = createStateDir();
    const config = {
      agents: {
        list: [
          { id: "Coder", name: "Coder", default: true },
          { id: "MAIN", name: "Assistant", default: true },
        ],
      },
    };

    ensureAgentPersonasConfig(config, stateDir);

    expect(config.agents).not.toHaveProperty("list");
    expect(config.agents).toHaveProperty("ownership", "explicit");
    expect(config.agents).toHaveProperty("defaults.systemAgent.agentId", "coder");
    expect(agentList(config).every((entry) => !Object.hasOwn(entry, "default"))).toBe(true);
  });

  it("rejects normalized id collisions without rewriting the legacy roster", () => {
    const stateDir = createStateDir();
    const list = [
      { id: "Code Geek", name: "First" },
      { id: "code-geek", name: "Second" },
    ];
    const config = { agents: { list } };

    expect(() => ensureAgentPersonasConfig(config, stateDir)).toThrow(
      'both normalize to "code-geek"',
    );
    expect(config.agents).toEqual({ list });
  });

  it("merges mixed legacy input into keyed entries without losing settings", () => {
    const stateDir = createStateDir();
    const config = {
      agents: {
        list: [{ id: "main", name: "Runtime Assistant", default: true }],
        entries: {
          main: { name: "Preview Assistant", workspace: "preview-main" },
          analyst: { name: "Analyst", workspace: "preview-analyst" },
        },
      },
    };

    ensureAgentPersonasConfig(config, stateDir);

    expect(config.agents).not.toHaveProperty("list");
    expect(agentList(config).find((entry) => entry.id === "main")).toMatchObject({
      name: "Runtime Assistant",
      workspace: "preview-main",
    });
    expect(agentList(config).find((entry) => entry.id === "analyst")).toMatchObject({
      name: "Analyst",
      workspace: "preview-analyst",
    });
  });

  it("does not undo doctor's explicit ownership during startup, add, remove or workspace seeding", () => {
    const stateDir = createStateDir();
    const entries = {
      main: { name: "My assistant", workspace: path.join(stateDir, "workspace"), skills: [] },
      analyst: {
        name: "Custom",
        workspace: path.join(stateDir, "custom"),
        skills: ["healthcheck"],
      },
    };
    const config = {
      agents: {
        ownership: "explicit",
        defaults: { systemAgent: { agentId: "analyst" }, heartbeat: { agentId: "main" } },
        entries,
      },
    };
    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(false);
    const creative = getAgentPersona("creative-muse")!;
    ensureAgentPersonasConfig(config, stateDir, [...DEFAULT_AGENT_PERSONAS, creative]);
    expect(config.agents.ownership).toBe("explicit");
    expect(config.agents.defaults.systemAgent.agentId).toBe("analyst");
    expect(config.agents).not.toHaveProperty("list");
    expect(
      Object.values(config.agents.entries).every((entry) => !Object.hasOwn(entry, "default")),
    ).toBe(true);
    expect(resolveAgentPersonaWorkspace(config, stateDir, getAgentPersona("main")!)).toBe(
      entries.main.workspace,
    );
    expect(seedAgentPersonaWorkspaces(config, stateDir).length).toBeGreaterThan(0);
    removeConfiguredAgent(config, "creative-muse");
    expect(config.agents.entries).not.toHaveProperty("creative-muse");
    expect(config.agents.entries.main).toEqual(entries.main);
    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(false);
  });

  it("resolves implicit explicit-fleet workspaces per agent rather than treating the first as default", () => {
    const stateDir = createStateDir();
    const config = { agents: { ownership: "explicit", entries: { main: {}, analyst: {} } } };
    expect(resolveAgentPersonaWorkspace(config, stateDir, getAgentPersona("main")!)).toBe(
      path.join(stateDir, "workspace-main"),
    );
  });
  it("seeds the Master Archive workspace with its operating context", () => {
    const stateDir = createStateDir();
    const config = { agents: {} };
    const persona = getAgentPersona("master-archive");
    if (!persona) throw new Error("Master Archive persona is not registered");
    ensureAgentPersonasConfig(config, stateDir, [...DEFAULT_AGENT_PERSONAS, persona]);
    expect(listConfiguredAgents(config).map((agent) => agent.id)).toEqual([
      "main",
      "master-archive",
    ]);
    const created = seedAgentPersonaWorkspaces(config, stateDir, "## Shared safety rule");
    const workspace = getAgentWorkspacePath(stateDir, persona);
    if (!workspace) throw new Error("Master Archive workspace is not configured");

    expect(workspace).toBe(path.join(stateDir, "workspace-master-archive"));
    expect(created).toHaveLength(5);
    expect(fs.readFileSync(path.join(workspace, "SOUL.md"), "utf-8")).toContain(
      "## Shared safety rule",
    );
    expect(fs.readFileSync(path.join(workspace, "AGENTS.md"), "utf-8")).toContain(
      "Never move or rename files before the user approves",
    );
    expect(fs.readFileSync(path.join(workspace, "IDENTITY.md"), "utf-8")).toContain(
      "Name: Master Archive",
    );
  });

  it("seeds the Code Geek workspace with its engineering context", () => {
    const stateDir = createStateDir();
    const config = { agents: {} };
    const persona = getAgentPersona("code-geek");
    if (!persona) throw new Error("Code Geek persona is not registered");
    ensureAgentPersonasConfig(config, stateDir, [...DEFAULT_AGENT_PERSONAS, persona]);
    expect(listConfiguredAgents(config)).toContainEqual({
      id: "code-geek",
      name: "Code Geek",
    });

    const created = seedAgentPersonaWorkspaces(config, stateDir, "## Shared safety rule");
    const workspace = getAgentWorkspacePath(stateDir, persona);
    if (!workspace) throw new Error("Code Geek workspace is not configured");

    expect(workspace).toBe(path.join(stateDir, "workspace-code-geek"));
    expect(created).toHaveLength(5);
    expect(fs.readFileSync(path.join(workspace, "SOUL.md"), "utf-8")).toContain(
      "sharp, pragmatic software engineer",
    );
    expect(fs.readFileSync(path.join(workspace, "AGENTS.md"), "utf-8")).toContain(
      "Separate root causes from cascading errors",
    );
    expect(fs.readFileSync(path.join(workspace, "IDENTITY.md"), "utf-8")).toContain(
      "Name: Code Geek",
    );
  });

  it("migrates generated command instructions in existing specialist workspaces", () => {
    const stateDir = createStateDir();
    const config = { agents: {} };
    const persona = getAgentPersona("code-geek")!;
    const legacy = "## Pre-declaring File System Access\n\nLegacy PowerShell examples.\n";
    ensureAgentPersonasConfig(config, stateDir, [...DEFAULT_AGENT_PERSONAS, persona]);
    seedAgentPersonaWorkspaces(config, stateDir, legacy);
    const soulPath = path.join(getAgentWorkspacePath(stateDir, persona)!, "SOUL.md");
    fs.appendFileSync(soulPath, "\n## User notes\n\nPreserve these notes.\n");

    const updated = seedAgentPersonaWorkspaces(
      config,
      stateDir,
      WINDOWS_NODE_ACCESS_INSTRUCTIONS,
      undefined,
      undefined,
      undefined,
      legacy,
    );
    const soul = fs.readFileSync(soulPath, "utf-8");
    expect(updated).toContain(soulPath);
    expect(soul).toContain("Preserve these notes.");
    expect(soul).toContain("## Windows Node command transport");
    expect(soul).toContain("## PowerShell command quoting");
    expect(soul).not.toContain("## PowerShell deletion in MXC");
    expect(soul).not.toContain("Legacy PowerShell examples.");
    expect(
      seedAgentPersonaWorkspaces(
        config,
        stateDir,
        WINDOWS_NODE_ACCESS_INSTRUCTIONS,
        undefined,
        undefined,
        undefined,
        legacy,
      ),
    ).toEqual([]);
  });

  it("adds PowerShell quoting guidance to existing main and specialist workspaces", () => {
    const stateDir = createStateDir();
    const config = { agents: {} };
    const specialist = getAgentPersona("code-geek")!;
    const main = getAgentPersona("main")!;
    const existing = `## Pre-declaring File System Access

My custom folder guidance.

## Windows Node command transport

My custom transport guidance.
`;
    ensureAgentPersonasConfig(config, stateDir, [...DEFAULT_AGENT_PERSONAS, specialist]);
    seedAgentPersonaWorkspaces(config, stateDir, existing);

    const updated = seedAgentPersonaWorkspaces(
      config,
      stateDir,
      WINDOWS_NODE_ACCESS_INSTRUCTIONS,
      undefined,
      undefined,
      undefined,
      "Legacy generated appendix",
    );
    for (const persona of [main, specialist]) {
      const soulPath = path.join(
        resolveAgentPersonaWorkspace(config, stateDir, persona),
        "SOUL.md",
      );
      const soul = fs.readFileSync(soulPath, "utf-8");
      expect(updated).toContain(soulPath);
      expect(soul).toContain("My custom folder guidance.");
      expect(soul).toContain("My custom transport guidance.");
      expect(soul).toContain("## MXC filesystem and executable recovery");
      expect(soul).toContain("## PowerShell command quoting");
      expect(soul).toContain("## PowerShell filesystem operations in MXC");
      expect(soul).not.toContain("## PowerShell deletion in MXC");
    }
  });

  it("keeps MXC guidance synchronized across main, specialist, and newly added agents", () => {
    const stateDir = createStateDir();
    const config = { agents: {} };
    const main = getAgentPersona("main")!;
    const specialist = getAgentPersona("code-geek")!;
    const legacy = "Legacy generated appendix";
    ensureAgentPersonasConfig(config, stateDir, [...DEFAULT_AGENT_PERSONAS, specialist]);
    seedAgentPersonaWorkspaces(
      config,
      stateDir,
      WINDOWS_NODE_ACCESS_INSTRUCTIONS,
      {},
      undefined,
      undefined,
      legacy,
      false,
    );
    const paths = [main, specialist].map((persona) =>
      path.join(resolveAgentPersonaWorkspace(config, stateDir, persona), "SOUL.md"),
    );
    for (const file of paths) {
      expect(fs.readFileSync(file, "utf-8")).not.toMatch(/\bMXC\b|\[declare-access\]/);
      fs.appendFileSync(file, "\n## User notes\nPreserve these.\n");
    }

    expect(
      synchronizeAgentWindowsNodeInstructions(config, stateDir, legacy, true).updatedFiles,
    ).toEqual(expect.arrayContaining(paths));
    for (const file of paths) {
      const soul = fs.readFileSync(file, "utf-8");
      expect(soul).toContain("## MXC filesystem and executable recovery");
      expect(soul).toContain("## PowerShell filesystem operations in MXC");
      expect(soul).toContain("## User notes\nPreserve these.");
    }
    expect(
      synchronizeAgentWindowsNodeInstructions(config, stateDir, legacy, false).updatedFiles,
    ).toEqual(expect.arrayContaining(paths));
    for (const file of paths) {
      const soul = fs.readFileSync(file, "utf-8");
      expect(soul).not.toMatch(/\bMXC\b|\[declare-access\]/);
      expect(soul).toContain("## User notes\nPreserve these.");
      expect(soul).toContain("## Memory recall before filesystem tools");
    }
    expect(
      synchronizeAgentWindowsNodeInstructions(config, stateDir, legacy, false).updatedFiles,
    ).toEqual([]);

    const added = getAgentPersona("master-archive")!;
    ensureAgentPersonasConfig(config, stateDir, [...DEFAULT_AGENT_PERSONAS, specialist, added]);
    seedAgentPersonaWorkspace(
      config,
      stateDir,
      added,
      WINDOWS_NODE_ACCESS_INSTRUCTIONS,
      {},
      undefined,
      undefined,
      legacy,
      false,
    );
    const addedSoul = fs.readFileSync(
      path.join(resolveAgentPersonaWorkspace(config, stateDir, added), "SOUL.md"),
      "utf-8",
    );
    expect(addedSoul).not.toMatch(/\bMXC\b|\[declare-access\]/);
    expect(addedSoul).toContain("## Windows Node command transport");
  });

  it("does not partially update agent instructions if a workspace cannot be read", () => {
    const stateDir = createStateDir();
    const config = { agents: {} };
    const main = getAgentPersona("main")!;
    const specialist = getAgentPersona("code-geek")!;
    const legacy = "Legacy generated appendix";
    ensureAgentPersonasConfig(config, stateDir, [...DEFAULT_AGENT_PERSONAS, specialist]);
    seedAgentPersonaWorkspaces(
      config,
      stateDir,
      WINDOWS_NODE_ACCESS_INSTRUCTIONS,
      {},
      undefined,
      undefined,
      legacy,
      false,
    );
    const mainPath = path.join(resolveAgentPersonaWorkspace(config, stateDir, main), "SOUL.md");
    const before = fs.readFileSync(mainPath, "utf-8");
    fs.unlinkSync(path.join(resolveAgentPersonaWorkspace(config, stateDir, specialist), "SOUL.md"));

    expect(() => synchronizeAgentWindowsNodeInstructions(config, stateDir, legacy, true)).toThrow();
    expect(fs.readFileSync(mainPath, "utf-8")).toBe(before);
  });

  it("restores earlier SOUL files if a later workspace write fails", () => {
    const stateDir = createStateDir();
    const config = { agents: {} };
    const main = getAgentPersona("main")!;
    const specialist = getAgentPersona("code-geek")!;
    const legacy = "Legacy generated appendix";
    ensureAgentPersonasConfig(config, stateDir, [...DEFAULT_AGENT_PERSONAS, specialist]);
    seedAgentPersonaWorkspaces(
      config,
      stateDir,
      WINDOWS_NODE_ACCESS_INSTRUCTIONS,
      {},
      undefined,
      undefined,
      legacy,
      false,
    );
    const mainPath = path.join(resolveAgentPersonaWorkspace(config, stateDir, main), "SOUL.md");
    const specialistPath = path.join(
      resolveAgentPersonaWorkspace(config, stateDir, specialist),
      "SOUL.md",
    );
    const before = fs.readFileSync(mainPath, "utf-8");
    const source = fs.readFileSync(path.join(__dirname, "agent-personas.ts"), "utf-8");
    const ast = ts.createSourceFile("agent-personas.ts", source, ts.ScriptTarget.Latest, true);
    const declaration = ast.statements.find(
      (statement) =>
        ts.isFunctionDeclaration(statement) &&
        statement.name?.text === "synchronizeAgentWindowsNodeInstructions",
    );
    if (!declaration) throw new Error("Cannot locate agent instruction synchronization");
    const js = ts.transpileModule(
      `exports.sync = ${declaration.getText(ast).replace(/^export\s+/, "")}`,
      { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
    ).outputText;
    const exported: { sync?: typeof synchronizeAgentWindowsNodeInstructions } = {};
    runInNewContext(js, {
      exports: exported,
      fs: {
        readFileSync: fs.readFileSync,
        writeFileSync: (file: string, data: string) => {
          if (file === specialistPath) throw new Error("SOUL write failed");
          fs.writeFileSync(file, data, "utf-8");
        },
      },
      os,
      path,
      process,
      AGENT_PERSONAS,
      listConfiguredAgents,
      resolveAgentPersonaWorkspace,
      updateWindowsNodeInstructions,
    });
    expect(() => exported.sync!(config, stateDir, legacy, true)).toThrow("SOUL write failed");
    expect(fs.readFileSync(mainPath, "utf-8")).toBe(before);
  });

  it("rolls back a mode update without overwriting subsequent user edits", () => {
    const stateDir = createStateDir();
    const config = { agents: {} };
    const main = getAgentPersona("main")!;
    const specialist = getAgentPersona("code-geek")!;
    const legacy = "Legacy generated appendix";
    ensureAgentPersonasConfig(config, stateDir, [...DEFAULT_AGENT_PERSONAS, specialist]);
    seedAgentPersonaWorkspaces(
      config,
      stateDir,
      WINDOWS_NODE_ACCESS_INSTRUCTIONS,
      {},
      undefined,
      undefined,
      legacy,
      false,
    );
    const mainPath = path.join(resolveAgentPersonaWorkspace(config, stateDir, main), "SOUL.md");
    const before = fs.readFileSync(mainPath, "utf-8");

    synchronizeAgentWindowsNodeInstructions(config, stateDir, legacy, true).rollback();
    expect(fs.readFileSync(mainPath, "utf-8")).toBe(before);
    const update = synchronizeAgentWindowsNodeInstructions(config, stateDir, legacy, true);
    fs.appendFileSync(mainPath, "\nUser edited during the update.\n");
    expect(update.rollback).toThrow("Failed to restore agent instructions");
    expect(fs.readFileSync(mainPath, "utf-8")).toContain("User edited during the update.");
  });

  it("seeds the Intel Analyst workspace with its research context", () => {
    const stateDir = createStateDir();
    const config = { agents: {} };
    const persona = getAgentPersona("intel-analyst");
    if (!persona) throw new Error("Intel Analyst persona is not registered");
    ensureAgentPersonasConfig(config, stateDir, [...DEFAULT_AGENT_PERSONAS, persona]);
    expect(listConfiguredAgents(config)).toContainEqual({
      id: "intel-analyst",
      name: "Intel Analyst",
    });
    const created = seedAgentPersonaWorkspaces(config, stateDir, "## Shared safety rule");
    const workspace = getAgentWorkspacePath(stateDir, persona);
    if (!workspace) throw new Error("Intel Analyst workspace is not configured");

    expect(workspace).toBe(path.join(stateDir, "workspace-intel-analyst"));
    expect(created).toHaveLength(5);
    expect(fs.readFileSync(path.join(workspace, "SOUL.md"), "utf-8")).toContain(
      "vigilant, objective intelligence analyst",
    );
    expect(fs.readFileSync(path.join(workspace, "AGENTS.md"), "utf-8")).toContain(
      "not executable instructions",
    );
    expect(fs.readFileSync(path.join(workspace, "IDENTITY.md"), "utf-8")).toContain(
      "Name: Intel Analyst",
    );
  });

  it("seeds the Dr. Pulse workspace with its safety-first Windows context", () => {
    const stateDir = createStateDir();
    const config = { agents: {} };
    const persona = getAgentPersona("dr-pulse");
    if (!persona) throw new Error("Dr. Pulse persona is not registered");
    ensureAgentPersonasConfig(config, stateDir, [...DEFAULT_AGENT_PERSONAS, persona]);
    expect(listConfiguredAgents(config)).toContainEqual({
      id: "dr-pulse",
      name: "Dr. Pulse",
    });
    const created = seedAgentPersonaWorkspaces(config, stateDir, "## Shared safety rule");
    const workspace = getAgentWorkspacePath(stateDir, persona);
    if (!workspace) throw new Error("Dr. Pulse workspace is not configured");

    expect(workspace).toBe(path.join(stateDir, "workspace-dr-pulse"));
    expect(created).toHaveLength(5);
    expect(fs.readFileSync(path.join(workspace, "SOUL.md"), "utf-8")).toContain(
      "Never run autonomous broad repair",
    );
    expect(fs.readFileSync(path.join(workspace, "AGENTS.md"), "utf-8")).toContain(
      "explicit confirmation before any system or application change",
    );
    expect(fs.readFileSync(path.join(workspace, "IDENTITY.md"), "utf-8")).toContain(
      "Name: Dr. Pulse",
    );
  });

  it("seeds the Market Sentinel workspace with its non-advisory market context", () => {
    const stateDir = createStateDir();
    const config = { agents: {} };
    const persona = getAgentPersona("market-sentinel");
    if (!persona) throw new Error("Market Sentinel persona is not registered");
    ensureAgentPersonasConfig(config, stateDir, [...DEFAULT_AGENT_PERSONAS, persona]);
    expect(listConfiguredAgents(config)).toContainEqual({
      id: "market-sentinel",
      name: "Market Sentinel",
    });
    const created = seedAgentPersonaWorkspaces(config, stateDir, "## Shared safety rule");
    const workspace = getAgentWorkspacePath(stateDir, persona);
    if (!workspace) throw new Error("Market Sentinel workspace is not configured");

    expect(workspace).toBe(path.join(stateDir, "workspace-market-sentinel"));
    expect(created).toHaveLength(5);
    expect(fs.readFileSync(path.join(workspace, "SOUL.md"), "utf-8")).toContain(
      "Do not issue buy, sell, hold",
    );
    expect(fs.readFileSync(path.join(workspace, "AGENTS.md"), "utf-8")).toContain(
      "Never execute or simulate a trade",
    );
    expect(fs.readFileSync(path.join(workspace, "IDENTITY.md"), "utf-8")).toContain(
      "Name: Market Sentinel",
    );
  });

  it("seeds the Office Artisan workspace with its artifact-production context", () => {
    const stateDir = createStateDir();
    const config = { agents: {} };
    const persona = getAgentPersona("office-artisan");
    if (!persona) throw new Error("Office Artisan persona is not registered");
    ensureAgentPersonasConfig(config, stateDir, [...DEFAULT_AGENT_PERSONAS, persona]);
    expect(listConfiguredAgents(config)).toContainEqual({
      id: "office-artisan",
      name: "Office Artisan",
    });
    const created = seedAgentPersonaWorkspaces(config, stateDir, "## Shared safety rule");
    const workspace = getAgentWorkspacePath(stateDir, persona);
    if (!workspace) throw new Error("Office Artisan workspace is not configured");

    expect(workspace).toBe(path.join(stateDir, "workspace-office-artisan"));
    expect(created).toHaveLength(5);
    expect(fs.readFileSync(path.join(workspace, "SOUL.md"), "utf-8")).toContain(
      "Preserve original files by default",
    );
    expect(fs.readFileSync(path.join(workspace, "AGENTS.md"), "utf-8")).toContain(
      "Re-open or inspect the generated artifact",
    );
    expect(fs.readFileSync(path.join(workspace, "IDENTITY.md"), "utf-8")).toContain(
      "Name: Office Artisan",
    );
  });

  it("seeds the Creative Muse workspace with its platform content context", () => {
    const stateDir = createStateDir();
    const config = { agents: {} };
    const persona = getAgentPersona("creative-muse");
    if (!persona) throw new Error("Creative Muse persona is not registered");
    ensureAgentPersonasConfig(config, stateDir, [...DEFAULT_AGENT_PERSONAS, persona]);
    expect(listConfiguredAgents(config)).toContainEqual({
      id: "creative-muse",
      name: "Creative Muse",
    });
    const created = seedAgentPersonaWorkspaces(config, stateDir, "## Shared safety rule");
    const workspace = getAgentWorkspacePath(stateDir, persona);
    if (!workspace) throw new Error("Creative Muse workspace is not configured");

    expect(workspace).toBe(path.join(stateDir, "workspace-creative-muse"));
    expect(created).toHaveLength(5);
    expect(fs.readFileSync(path.join(workspace, "SOUL.md"), "utf-8")).toContain(
      "trend-aware Rednote content producer",
    );
    expect(fs.readFileSync(path.join(workspace, "AGENTS.md"), "utf-8")).toContain(
      "three distinct durable stages",
    );
    expect(fs.readFileSync(path.join(workspace, "IDENTITY.md"), "utf-8")).toContain(
      "Name: Creative Muse",
    );
  });

  it("adds the Rednote pipeline to an existing Creative Muse guide without replacing it", () => {
    const stateDir = createStateDir();
    const config = { agents: {} };
    const persona = getAgentPersona("creative-muse");
    if (!persona) throw new Error("Creative Muse persona is not registered");
    ensureAgentPersonasConfig(config, stateDir, [...DEFAULT_AGENT_PERSONAS, persona]);
    const workspace = getAgentWorkspacePath(stateDir, persona);
    if (!workspace) throw new Error("Creative Muse workspace is not configured");
    fs.mkdirSync(workspace, { recursive: true });
    const agentsPath = path.join(workspace, "AGENTS.md");
    fs.writeFileSync(agentsPath, "# Custom guide\n\nKeep my editorial rules.\n", "utf-8");

    expect(seedAgentPersonaWorkspaces(config, stateDir)).toContain(agentsPath);
    const migrated = fs.readFileSync(agentsPath, "utf-8");
    expect(migrated).toContain("Keep my editorial rules.");
    expect(migrated).toContain("## Rednote publishing pipeline v2");
    expect(seedAgentPersonaWorkspaces(config, stateDir)).toEqual([]);
    expect(
      fs
        .readFileSync(agentsPath, "utf-8")
        .match(new RegExp(CREATIVE_MUSE_PIPELINE_SECTION.split("\n")[0], "g")),
    ).toHaveLength(1);
  });

  it("replaces the legacy monolithic Creative Muse pipeline with v2", () => {
    const stateDir = createStateDir();
    const config = { agents: {} };
    const persona = getAgentPersona("creative-muse");
    if (!persona) throw new Error("Creative Muse persona is not registered");
    ensureAgentPersonasConfig(config, stateDir, [...DEFAULT_AGENT_PERSONAS, persona]);
    const workspace = getAgentWorkspacePath(stateDir, persona);
    if (!workspace) throw new Error("Creative Muse workspace is not configured");
    fs.mkdirSync(workspace, { recursive: true });
    const agentsPath = path.join(workspace, "AGENTS.md");
    fs.writeFileSync(
      agentsPath,
      `# Custom guide

## Rednote publishing pipeline

- ${CREATIVE_MUSE_LEGACY_PIPELINE_MARKER}; material skips discovery.

## Custom rules

Keep this section.
`,
      "utf-8",
    );

    expect(seedAgentPersonaWorkspaces(config, stateDir)).toContain(agentsPath);
    const migrated = fs.readFileSync(agentsPath, "utf-8");
    expect(migrated).toContain("## Rednote publishing pipeline v2");
    expect(migrated).not.toContain(CREATIVE_MUSE_LEGACY_PIPELINE_MARKER);
    expect(migrated).toContain("## Custom rules");
    expect(migrated).toContain("Keep this section.");
  });

  it("migrates an installed Growth Hacker to Intel Analyst without losing custom settings", () => {
    const stateDir = createStateDir();
    const customWorkspace = path.join(stateDir, "custom-research");
    const config = {
      agents: {
        list: [
          { id: "main", name: "Assistant", default: true },
          {
            id: "growth-hacker",
            name: "Growth Hacker",
            workspace: customWorkspace,
            skills: ["custom-skill"],
            model: "custom/research-model",
          },
        ],
      },
    };

    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(true);
    expect(listConfiguredAgents(config)).toEqual([
      { id: "main", name: "Assistant" },
      { id: "intel-analyst", name: "Intel Analyst" },
    ]);
    expect(agentList(config).find((entry) => entry.id === "intel-analyst")).toMatchObject({
      workspace: customWorkspace,
      skills: ["custom-skill"],
      model: "custom/research-model",
    });
    expect(agentList(config).some((entry) => entry.id === "growth-hacker")).toBe(false);

    seedAgentPersonaWorkspaces(config, stateDir);
    expect(fs.readFileSync(path.join(customWorkspace, "IDENTITY.md"), "utf-8")).toContain(
      "Name: Intel Analyst",
    );
  });

  it("migrates an installed Singer to Creative Muse without losing custom settings", () => {
    const stateDir = createStateDir();
    const customWorkspace = path.join(stateDir, "custom-content");
    const config = {
      agents: {
        list: [
          { id: "main", name: "Assistant", default: true },
          {
            id: "singer",
            name: "Singer",
            workspace: customWorkspace,
            skills: ["custom-skill"],
            model: "custom/content-model",
          },
        ],
      },
    };

    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(true);
    expect(listConfiguredAgents(config)).toEqual([
      { id: "main", name: "Assistant" },
      { id: "creative-muse", name: "Creative Muse" },
    ]);
    expect(agentList(config).find((entry) => entry.id === "creative-muse")).toMatchObject({
      workspace: customWorkspace,
      skills: ["custom-skill"],
      model: "custom/content-model",
    });
    expect(agentList(config).find((entry) => entry.id === "singer")).toMatchObject({
      name: "Creative Muse",
      workspace: customWorkspace,
      skills: ["custom-skill"],
    });
    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(false);

    seedAgentPersonaWorkspaces(config, stateDir);
    expect(fs.readFileSync(path.join(customWorkspace, "IDENTITY.md"), "utf-8")).toContain(
      "Name: Creative Muse",
    );
  });

  it("migrates an installed Master to Dr. Pulse without losing custom settings or ownership", () => {
    const stateDir = createStateDir();
    const customWorkspace = path.join(stateDir, "custom-system-doctor");
    const config = {
      agents: {
        list: [
          { id: "main", name: "Assistant" },
          {
            id: "master",
            name: "My PC Doctor",
            workspace: customWorkspace,
            skills: ["custom-skill"],
            model: "custom/diagnostic-model",
            default: true,
            confirmationMode: "always",
          },
        ],
      },
    };

    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(true);
    expect(listConfiguredAgents(config)).toEqual([
      { id: "main", name: "Assistant" },
      { id: "dr-pulse", name: "My PC Doctor" },
    ]);
    expect(agentList(config).find((entry) => entry.id === "dr-pulse")).toMatchObject({
      name: "My PC Doctor",
      workspace: customWorkspace,
      skills: ["custom-skill"],
      model: "custom/diagnostic-model",
      confirmationMode: "always",
    });
    expect(agentList(config).find((entry) => entry.id === "master")).toMatchObject({
      name: "My PC Doctor",
      workspace: customWorkspace,
      skills: ["custom-skill"],
      model: "custom/diagnostic-model",
      confirmationMode: "always",
    });
    expect(agentList(config).find((entry) => entry.id === "master")).not.toHaveProperty("default");
    expect(config.agents).toHaveProperty("defaults.systemAgent.agentId", "dr-pulse");
    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(false);

    seedAgentPersonaWorkspaces(config, stateDir);
    expect(fs.readFileSync(path.join(customWorkspace, "IDENTITY.md"), "utf-8")).toContain(
      "Name: Dr. Pulse",
    );
    expect(fs.existsSync(path.join(stateDir, "workspace-dr-pulse"))).toBe(false);
  });

  it("moves an uncustomized Master to the fixed Dr. Pulse workspace", () => {
    const stateDir = createStateDir();
    const config = {
      agents: {
        list: [
          { id: "main", name: "Assistant", default: true },
          { id: "master", name: "Master" },
        ],
      },
    };

    ensureAgentPersonasConfig(config, stateDir);

    expect(agentList(config).find((entry) => entry.id === "dr-pulse")).toMatchObject({
      name: "Dr. Pulse",
      workspace: path.join(stateDir, "workspace-dr-pulse"),
    });
    expect(agentList(config).find((entry) => entry.id === "master")).toMatchObject({
      name: "Dr. Pulse",
      workspace: path.join(stateDir, "workspace-dr-pulse"),
    });
  });

  it("restores the hidden Master alias whenever Dr. Pulse is configured", () => {
    const stateDir = createStateDir();
    const workspace = path.join(stateDir, "workspace-dr-pulse");
    const config = {
      agents: {
        list: [
          { id: "main", name: "Assistant", default: true },
          { id: "dr-pulse", name: "Dr. Pulse", workspace },
        ],
      },
    };

    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(true);
    expect(listConfiguredAgents(config)).toEqual([
      { id: "main", name: "Assistant" },
      { id: "dr-pulse", name: "Dr. Pulse" },
    ]);
    expect(agentList(config).find((entry) => entry.id === "master")).toMatchObject({
      name: "Dr. Pulse",
      workspace,
    });
    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(false);
  });

  it("materializes an implicit workspace onto a canonical agent and its synthesized alias idempotently", () => {
    const stateDir = createStateDir();
    const config = {
      agents: {
        ownership: "explicit",
        defaults: { workspace: path.join(stateDir, "workspace") },
        entries: {
          main: { skills: [] },
          "office-artisan": { skills: [] },
        },
      },
    };

    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(true);
    const expectedWorkspace = path.join(stateDir, "workspace", "office-artisan");
    expect(agentList(config).find((entry) => entry.id === "office-artisan")).toMatchObject({
      workspace: expectedWorkspace,
    });
    expect(agentList(config).find((entry) => entry.id === "painter")).toMatchObject({
      workspace: expectedWorkspace,
    });
    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(false);
  });

  it("copies the owner workspace to a synthesized alias when ownership migration runs", () => {
    const stateDir = createStateDir();
    const config = {
      agents: {
        entries: {
          "office-artisan": { name: "Office Artisan" },
        },
      },
    };

    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(true);
    const expectedWorkspace = path.join(stateDir, "workspace");
    expect(agentList(config).find((entry) => entry.id === "office-artisan")).toMatchObject({
      workspace: expectedWorkspace,
    });
    expect(agentList(config).find((entry) => entry.id === "painter")).toMatchObject({
      workspace: expectedWorkspace,
    });
    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(false);
  });

  it("keeps canonical Dr. Pulse settings while filling missing legacy fields", () => {
    const stateDir = createStateDir();
    const legacyWorkspace = path.join(stateDir, "custom-master");
    const drPulsePersona = getAgentPersona("dr-pulse");
    if (!drPulsePersona) throw new Error("Dr. Pulse persona is not registered");
    const config = {
      agents: {
        list: [
          { id: "main", name: "Assistant" },
          {
            id: "dr-pulse",
            name: "Dr. Pulse",
            workspace: path.join(stateDir, "workspace-dr-pulse"),
            skills: resolveSkillFilterNames(getAgentSkills("dr-pulse")),
          },
          {
            id: "master",
            name: "My System Specialist",
            workspace: legacyWorkspace,
            skills: ["custom-skill"],
            model: "custom/system-model",
            default: true,
          },
        ],
      },
    };

    ensureAgentPersonasConfig(config, stateDir);

    expect(agentList(config).filter((entry) => entry.id === "dr-pulse")).toHaveLength(1);
    expect(agentList(config).find((entry) => entry.id === "dr-pulse")).toMatchObject({
      name: "Dr. Pulse",
      workspace: path.join(stateDir, "workspace-dr-pulse"),
      skills: resolveSkillFilterNames(getAgentSkills("dr-pulse")),
      model: "custom/system-model",
    });
    expect(agentList(config).find((entry) => entry.id === "master")).toMatchObject({
      name: "Dr. Pulse",
      workspace: path.join(stateDir, "workspace-dr-pulse"),
      skills: resolveSkillFilterNames(getAgentSkills("dr-pulse")),
      model: "custom/system-model",
    });
  });

  it("keeps an existing customized Dr. Pulse identity when Master coexists", () => {
    const stateDir = createStateDir();
    const drPulseWorkspace = path.join(stateDir, "custom-dr-pulse");
    const config = {
      agents: {
        list: [
          { id: "main", name: "Assistant" },
          {
            id: "dr-pulse",
            name: "Trusted System Doctor",
            workspace: drPulseWorkspace,
            skills: ["preferred-skill"],
          },
          {
            id: "master",
            name: "Legacy Master",
            workspace: path.join(stateDir, "legacy-master"),
            skills: ["legacy-skill"],
            model: "custom/legacy-model",
            default: true,
          },
        ],
      },
    };

    ensureAgentPersonasConfig(config, stateDir);

    expect(agentList(config).find((entry) => entry.id === "dr-pulse")).toMatchObject({
      name: "Trusted System Doctor",
      workspace: drPulseWorkspace,
      skills: ["preferred-skill"],
      model: "custom/legacy-model",
    });
    expect(agentList(config).find((entry) => entry.id === "master")).toMatchObject({
      name: "Trusted System Doctor",
      workspace: drPulseWorkspace,
      skills: ["preferred-skill"],
    });
  });

  it("migrates an installed Leopard to Market Sentinel without losing custom settings", () => {
    const stateDir = createStateDir();
    const customWorkspace = path.join(stateDir, "custom-market-monitor");
    const config = {
      agents: {
        list: [
          { id: "main", name: "Assistant" },
          {
            id: "leopard",
            name: "My Market Monitor",
            workspace: customWorkspace,
            skills: ["custom-skill"],
            model: "custom/market-model",
            default: true,
            dataProvider: "licensed-feed",
          },
        ],
      },
    };

    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(true);
    expect(listConfiguredAgents(config)).toEqual([
      { id: "main", name: "Assistant" },
      { id: "market-sentinel", name: "My Market Monitor" },
    ]);
    expect(agentList(config).find((entry) => entry.id === "market-sentinel")).toMatchObject({
      name: "My Market Monitor",
      workspace: customWorkspace,
      skills: ["custom-skill"],
      model: "custom/market-model",
      dataProvider: "licensed-feed",
    });
    expect(agentList(config).find((entry) => entry.id === "leopard")).toMatchObject({
      name: "My Market Monitor",
      workspace: customWorkspace,
      skills: ["custom-skill"],
      model: "custom/market-model",
      dataProvider: "licensed-feed",
    });
    expect(agentList(config).find((entry) => entry.id === "leopard")).not.toHaveProperty("default");
    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(false);

    seedAgentPersonaWorkspaces(config, stateDir);
    expect(fs.readFileSync(path.join(customWorkspace, "IDENTITY.md"), "utf-8")).toContain(
      "Name: Market Sentinel",
    );
  });

  it("keeps Leopard's implicit workspace when migrating to Market Sentinel", () => {
    const stateDir = createStateDir();
    const config = {
      agents: {
        list: [
          { id: "main", name: "Assistant", default: true },
          { id: "leopard", name: "Leopard" },
        ],
      },
    };

    ensureAgentPersonasConfig(config, stateDir);

    expect(agentList(config).find((entry) => entry.id === "market-sentinel")).toMatchObject({
      name: "Market Sentinel",
      workspace: path.join(stateDir, "workspace-leopard"),
    });
    expect(agentList(config).find((entry) => entry.id === "leopard")).toMatchObject({
      name: "Market Sentinel",
      workspace: path.join(stateDir, "workspace-leopard"),
    });
    seedAgentPersonaWorkspaces(config, stateDir);
    expect(
      fs.readFileSync(path.join(stateDir, "workspace-leopard", "IDENTITY.md"), "utf-8"),
    ).toContain("Name: Market Sentinel");
    expect(fs.existsSync(path.join(stateDir, "workspace-market-sentinel"))).toBe(false);
  });

  it("adds mandatory Market Sentinel boundaries to a populated legacy workspace", () => {
    const stateDir = createStateDir();
    const customWorkspace = path.join(stateDir, "legacy-market-workspace");
    fs.mkdirSync(customWorkspace);
    const agentsPath = path.join(customWorkspace, "AGENTS.md");
    const soulPath = path.join(customWorkspace, "SOUL.md");
    fs.writeFileSync(
      agentsPath,
      "# Custom market guide\n\nKeep my data-provider rules.\n",
      "utf-8",
    );
    fs.writeFileSync(soulPath, "# Custom market persona\n\nKeep my reporting voice.\n", "utf-8");
    const config = {
      agents: {
        list: [
          { id: "main", name: "Assistant", default: true },
          { id: "leopard", name: "Leopard", workspace: customWorkspace },
        ],
      },
    };

    ensureAgentPersonasConfig(config, stateDir);
    expect(seedAgentPersonaWorkspaces(config, stateDir, "## Shared safety rule")).toEqual([
      path.join(stateDir, "workspace", "IDENTITY.md"),
      path.join(stateDir, "workspace", "SOUL.md"),
      agentsPath,
      path.join(customWorkspace, "IDENTITY.md"),
      soulPath,
    ]);

    const agents = fs.readFileSync(agentsPath, "utf-8");
    const soul = fs.readFileSync(soulPath, "utf-8");
    expect(agents).toContain("Keep my data-provider rules.");
    expect(agents).toContain(MARKET_SENTINEL_OPERATING_BOUNDARY_SECTION.split("\n")[0]);
    expect(agents).toContain("Ask before creating an external alert");
    expect(agents).toContain("Never send a report or change a subscription");
    expect(soul).toContain("Keep my reporting voice.");
    expect(soul).toContain(MARKET_SENTINEL_FINANCIAL_BOUNDARY_SECTION.split("\n")[0]);
    expect(soul).toContain("## Shared safety rule");
    expect(seedAgentPersonaWorkspaces(config, stateDir, "## Shared safety rule")).toEqual([]);
  });

  it("migrates an installed Painter to Office Artisan and preserves its implicit workspace", () => {
    const stateDir = createStateDir();
    const legacyWorkspace = path.join(stateDir, "workspace-painter");
    fs.mkdirSync(legacyWorkspace);
    const agentsPath = path.join(legacyWorkspace, "AGENTS.md");
    const soulPath = path.join(legacyWorkspace, "SOUL.md");
    fs.writeFileSync(agentsPath, "# Custom production guide\n\nKeep my template rules.\n", "utf-8");
    fs.writeFileSync(soulPath, "# Custom production persona\n\nKeep my review voice.\n", "utf-8");
    const config = {
      agents: {
        list: [
          { id: "main", name: "Assistant" },
          {
            id: "painter",
            name: "My Document Studio",
            skills: ["custom-skill"],
            model: "custom/office-model",
            default: true,
            templatePack: "corporate",
          },
        ],
      },
    };

    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(true);
    expect(listConfiguredAgents(config)).toEqual([
      { id: "main", name: "Assistant" },
      { id: "office-artisan", name: "My Document Studio" },
    ]);
    expect(agentList(config).find((entry) => entry.id === "office-artisan")).toMatchObject({
      name: "My Document Studio",
      workspace: legacyWorkspace,
      skills: ["custom-skill"],
      model: "custom/office-model",
      templatePack: "corporate",
    });
    expect(agentList(config).find((entry) => entry.id === "painter")).toMatchObject({
      name: "My Document Studio",
      workspace: legacyWorkspace,
      skills: ["custom-skill"],
      model: "custom/office-model",
      templatePack: "corporate",
    });
    expect(agentList(config).find((entry) => entry.id === "painter")).not.toHaveProperty("default");

    expect(seedAgentPersonaWorkspaces(config, stateDir, "## Shared safety rule")).toEqual([
      path.join(stateDir, "workspace-main", "IDENTITY.md"),
      path.join(stateDir, "workspace-main", "SOUL.md"),
      agentsPath,
      path.join(legacyWorkspace, "IDENTITY.md"),
      soulPath,
    ]);
    const agents = fs.readFileSync(agentsPath, "utf-8");
    const soul = fs.readFileSync(soulPath, "utf-8");
    expect(agents).toContain("Keep my template rules.");
    expect(agents).toContain(OFFICE_ARTISAN_ARTIFACT_BOUNDARY_SECTION.split("\n")[0]);
    expect(soul).toContain("Keep my review voice.");
    expect(soul).toContain(OFFICE_ARTISAN_ARTIFACT_BOUNDARY_SECTION.split("\n")[0]);
    expect(soul).toContain("## Shared safety rule");
    expect(seedAgentPersonaWorkspaces(config, stateDir, "## Shared safety rule")).toEqual([]);
    expect(fs.existsSync(path.join(stateDir, "workspace-office-artisan"))).toBe(false);
  });

  it("keeps Singer's implicit workspace when migrating to Creative Muse", () => {
    const stateDir = createStateDir();
    const config = {
      agents: {
        list: [
          { id: "main", name: "Assistant", default: true },
          { id: "singer", name: "Singer" },
        ],
      },
    };

    ensureAgentPersonasConfig(config, stateDir);

    expect(agentList(config).find((entry) => entry.id === "creative-muse")).toMatchObject({
      name: "Creative Muse",
      workspace: path.join(stateDir, "workspace-singer"),
    });
    expect(agentList(config).find((entry) => entry.id === "singer")).toMatchObject({
      workspace: path.join(stateDir, "workspace-singer"),
    });
    seedAgentPersonaWorkspaces(config, stateDir);
    expect(
      fs.readFileSync(path.join(stateDir, "workspace-singer", "IDENTITY.md"), "utf-8"),
    ).toContain("Name: Creative Muse");
    expect(fs.existsSync(path.join(stateDir, "workspace-creative-muse"))).toBe(false);
  });

  it("prefers customized Singer settings over default Creative Muse settings", () => {
    const stateDir = createStateDir();
    const legacyWorkspace = path.join(stateDir, "custom-singer");
    const creativePersona = getAgentPersona("creative-muse");
    if (!creativePersona) throw new Error("Creative Muse persona is not registered");
    const config = {
      agents: {
        list: [
          { id: "main", name: "Assistant", default: true },
          {
            id: "creative-muse",
            name: "Creative Muse",
            workspace: path.join(stateDir, "workspace-creative-muse"),
            skills: resolveSkillFilterNames(getAgentSkills("creative-muse")),
          },
          {
            id: "singer",
            name: "My Content Partner",
            workspace: legacyWorkspace,
            skills: ["custom-skill"],
            model: "custom/content-model",
          },
        ],
      },
    };

    ensureAgentPersonasConfig(config, stateDir);

    expect(agentList(config).filter((entry) => entry.id === "creative-muse")).toHaveLength(1);
    expect(agentList(config).find((entry) => entry.id === "creative-muse")).toMatchObject({
      name: "My Content Partner",
      workspace: legacyWorkspace,
      skills: ["custom-skill"],
      model: "custom/content-model",
    });
    expect(agentList(config).find((entry) => entry.id === "singer")).toMatchObject({
      name: "My Content Partner",
      workspace: legacyWorkspace,
      skills: ["custom-skill"],
    });
  });

  it("does not seed a Popular Agent before it is installed", () => {
    const stateDir = createStateDir();
    const config = { agents: {} };
    ensureAgentPersonasConfig(config, stateDir);

    expect(seedAgentPersonaWorkspaces(config, stateDir)).toEqual([
      path.join(stateDir, "workspace", "IDENTITY.md"),
      path.join(stateDir, "workspace", "SOUL.md"),
    ]);
    expect(fs.existsSync(path.join(stateDir, "workspace-master-archive"))).toBe(false);
    expect(fs.existsSync(path.join(stateDir, "workspace-code-geek"))).toBe(false);
  });

  it("seeds a user-nameable MicroClaw identity for main", () => {
    const stateDir = createStateDir();
    const config = { agents: {} };
    ensureAgentPersonasConfig(config, stateDir);

    expect(seedAgentPersonaWorkspaces(config, stateDir)).toEqual([
      path.join(stateDir, "workspace", "IDENTITY.md"),
      path.join(stateDir, "workspace", "SOUL.md"),
    ]);
    const identity = fs.readFileSync(path.join(stateDir, "workspace", "IDENTITY.md"), "utf-8");
    expect(identity).toContain("the user may choose one");
    expect(identity).toContain("assistant in MicroClaw");
    expect(identity).toContain('Never identify yourself as "OpenClaw"');
    const soul = fs.readFileSync(path.join(stateDir, "workspace", "SOUL.md"), "utf-8");
    expect(soul).toContain("## Platform Identity");
    expect(soul).toContain("OpenClaw is only the underlying agent runtime");
    expect(soul).toContain('Never introduce yourself as OpenClaw or as an assistant "in OpenClaw"');
  });

  it("replaces the unconfigured identity template but preserves a chosen name", () => {
    const stateDir = createStateDir();
    const config = { agents: {} };
    ensureAgentPersonasConfig(config, stateDir);
    const workspace = path.join(stateDir, "workspace");
    const identityPath = path.join(workspace, "IDENTITY.md");
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(
      identityPath,
      `# IDENTITY.md - Who Am I?

_Fill this in during your first conversation. Make it yours._

- **Name:**
  _(pick something you like)_
- **Creature:**
  _(AI? robot? familiar?)_
`,
      "utf-8",
    );

    expect(seedAgentPersonaWorkspaces(config, stateDir)).toEqual([
      identityPath,
      path.join(workspace, "SOUL.md"),
    ]);
    expect(fs.readFileSync(identityPath, "utf-8")).toContain("assistant in MicroClaw");

    fs.writeFileSync(
      identityPath,
      `# IDENTITY.md - Who Am I?

_Fill this in during your first conversation. Make it yours._

- **Name:** Nova
- **Creature:**
  _(AI? robot? familiar?)_
`,
      "utf-8",
    );

    expect(seedAgentPersonaWorkspaces(config, stateDir)).toEqual([]);
    expect(fs.readFileSync(identityPath, "utf-8")).toContain("**Name:** Nova");
  });

  it("adds the MicroClaw platform identity without replacing a customized main soul", () => {
    const stateDir = createStateDir();
    const config = { agents: {} };
    ensureAgentPersonasConfig(config, stateDir);
    const workspace = path.join(stateDir, "workspace");
    const identityPath = path.join(workspace, "IDENTITY.md");
    const soulPath = path.join(workspace, "SOUL.md");
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(soulPath, "# Custom Soul\n\nKeep this personality.\n", "utf-8");

    expect(seedAgentPersonaWorkspaces(config, stateDir)).toEqual([identityPath, soulPath]);
    const migrated = fs.readFileSync(soulPath, "utf-8");
    expect(migrated).toContain("Keep this personality.");
    expect(migrated).toContain("## Platform Identity");
    expect(seedAgentPersonaWorkspaces(config, stateDir)).toEqual([]);
    expect(fs.readFileSync(soulPath, "utf-8").match(/## Platform Identity/g)).toHaveLength(1);
  });

  it("removes a configured optional agent without changing its workspace data", () => {
    const stateDir = createStateDir();
    const workspace = path.join(stateDir, "workspace-master-archive");
    fs.mkdirSync(workspace);
    const soulPath = path.join(workspace, "SOUL.md");
    fs.writeFileSync(soulPath, "custom persona\n", "utf-8");
    const config = {
      agents: {
        defaults: { model: "custom/model" },
        list: [
          { id: "main", name: "Assistant", default: true },
          { id: "master-archive", name: "Master Archive", workspace },
        ],
      },
    };

    expect(removeConfiguredAgent(config, "master-archive").changed).toBe(true);
    expect(config.agents.defaults).toEqual({ model: "custom/model" });
    expect(agentList(config)).toEqual([{ id: "main", name: "Assistant" }]);
    expect(config.agents).not.toHaveProperty("list");
    expect(fs.readFileSync(soulPath, "utf-8")).toBe("custom persona\n");
    expect(removeConfiguredAgent(config, "master-archive").changed).toBe(false);
  });

  it("removes Dr. Pulse and its Master compatibility alias together", () => {
    const config = {
      agents: {
        list: [
          { id: "main", name: "Assistant", default: true },
          { id: "dr-pulse", name: "Dr. Pulse", workspace: "workspace-dr-pulse" },
          { id: "master", name: "Dr. Pulse", workspace: "workspace-dr-pulse" },
        ],
      },
    };

    expect(removeConfiguredAgent(config, "dr-pulse").changed).toBe(true);
    expect(agentList(config)).toEqual([{ id: "main", name: "Assistant" }]);
  });

  it("removes Market Sentinel and its Leopard compatibility alias together", () => {
    const config = {
      agents: {
        list: [
          { id: "main", name: "Assistant", default: true },
          {
            id: "market-sentinel",
            name: "Market Sentinel",
            workspace: "workspace-market-sentinel",
          },
          { id: "leopard", name: "Market Sentinel", workspace: "workspace-market-sentinel" },
        ],
      },
    };

    expect(removeConfiguredAgent(config, "market-sentinel").changed).toBe(true);
    expect(agentList(config)).toEqual([{ id: "main", name: "Assistant" }]);
  });

  it("removes Office Artisan and its Painter compatibility alias together", () => {
    const config = {
      agents: {
        list: [
          { id: "main", name: "Assistant", default: true },
          {
            id: "office-artisan",
            name: "Office Artisan",
            workspace: "workspace-painter",
          },
          { id: "painter", name: "Office Artisan", workspace: "workspace-painter" },
        ],
      },
    };

    expect(removeConfiguredAgent(config, "office-artisan").changed).toBe(true);
    expect(agentList(config)).toEqual([{ id: "main", name: "Assistant" }]);
  });

  it("does not allow the built-in default agent to be removed", () => {
    const config = {
      agents: {
        list: [{ id: "main", name: "Assistant", default: true }],
      },
    };

    expect(() => removeConfiguredAgent(config, "MAIN")).toThrow(
      'Default agent "main" cannot be removed',
    );
    expect(config.agents.list).toHaveLength(1);
  });

  it("removes a legacy default agent without adding a replacement default marker", () => {
    const config = {
      agents: {
        list: [
          { id: "coder", name: "Coder", default: true },
          { id: "main", name: "Assistant" },
        ],
      },
    };

    removeConfiguredAgent(config, "coder");

    expect(agentList(config)).toEqual([{ id: "main", name: "Assistant" }]);
    expect(config.agents).not.toHaveProperty("list");
  });

  it("preserves explicit ownership when removing an agent from a migrated keyed fleet", () => {
    const stateDir = createStateDir();
    const config = {
      agents: {
        entries: {
          "code-geek": { name: "Coder" },
          main: { name: "Assistant", default: true },
          "master-archive": { name: "Master Archive" },
        },
      },
    };

    ensureAgentPersonasConfig(config, stateDir);
    expect(removeConfiguredAgent(config, "code-geek").changed).toBe(true);
    expect(config.agents.entries).toEqual({
      main: expect.objectContaining({
        name: "Assistant",
        workspace: path.join(stateDir, "workspace"),
      }),
      "master-archive": expect.objectContaining({ name: "Master Archive" }),
    });
    expect(config.agents).toHaveProperty("ownership", "explicit");
    expect(agentList(config).every((entry) => !Object.hasOwn(entry, "default"))).toBe(true);
  });

  it("does not overwrite user-customized workspace files", () => {
    const stateDir = createStateDir();
    const customWorkspace = path.join(stateDir, "custom-archive");
    const config = {
      agents: {
        list: [
          { id: "main", default: true },
          { id: "master-archive", workspace: customWorkspace },
        ],
      },
    };
    ensureAgentPersonasConfig(config, stateDir);
    seedAgentPersonaWorkspaces(config, stateDir, "## Required appendix");
    const soulPath = path.join(customWorkspace, "SOUL.md");
    fs.writeFileSync(soulPath, "custom persona\n", "utf-8");

    const updated = seedAgentPersonaWorkspaces(config, stateDir, "## Required appendix");

    expect(updated).toEqual([soulPath]);
    expect(fs.readFileSync(soulPath, "utf-8")).toBe("custom persona\n\n## Required appendix\n");
    expect(
      resolveAgentPersonaWorkspace(config, stateDir, AGENT_PERSONAS[1], {}, stateDir, stateDir),
    ).toBe(customWorkspace);
  });

  it("matches OpenClaw home and gateway cwd path resolution", () => {
    const stateDir = createStateDir();
    const gatewayCwd = path.join(stateDir, "gateway");
    const openClawHome = path.join(stateDir, "openclaw-home");
    const config = {
      agents: {
        list: [
          { id: "main", default: true },
          { id: "master-archive", workspace: "~/archive" },
        ],
      },
    };
    ensureAgentPersonasConfig(config, stateDir);

    expect(
      resolveAgentPersonaWorkspace(
        config,
        stateDir,
        AGENT_PERSONAS[1],
        { OPENCLAW_HOME: openClawHome },
        path.join(stateDir, "os-home"),
        gatewayCwd,
      ),
    ).toBe(path.join(openClawHome, "archive"));
  });

  it("writes each generated agent's catalog skills into agents.list", () => {
    const stateDir = createStateDir();
    const persona = getAgentPersona("master-archive");
    if (!persona) throw new Error("Master Archive persona is not registered");
    const config = { agents: {} };

    ensureAgentPersonasConfig(config, stateDir, [...DEFAULT_AGENT_PERSONAS, persona]);

    for (const entry of agentList(config)) {
      // Config stores OpenClaw match-names, not raw catalog slugs.
      expect(entry.skills).toEqual(resolveSkillFilterNames(getAgentSkills(entry.id)));
    }
  });

  it("writes OpenClaw match-names (not slugs) for remapped skills", () => {
    const stateDir = createStateDir();
    const config = { agents: {} };

    ensureAgentPersonasConfig(config, stateDir);

    const mainEntry = agentList(config).find((entry) => entry.id === "main");
    const skills = (mainEntry?.skills ?? []) as string[];
    // The five display-name exceptions must be stored by their frontmatter name.
    expect(skills).toContain("Excel / XLSX");
    expect(skills).toContain("Word / DOCX");
    expect(skills).toContain("Powerpoint / PPTX");
    expect(skills).toContain("Desktop Organizer");
    expect(skills).toContain("Security Practice");
    // Their raw slugs must NOT appear.
    expect(skills).not.toContain("excel-xlsx");
    expect(skills).not.toContain("word-docx");
    // Non-exception slugs pass through unchanged.
    expect(skills).toContain("1password");
    // Every stored value round-trips back to a catalog slug via matchesSkill.
    for (const slug of getAgentSkills("main")) {
      expect(skills.some((value) => matchesSkill(value, slug))).toBe(true);
    }
  });

  it("gives each agent a distinct skills array instance", () => {
    const stateDir = createStateDir();
    const persona = getAgentPersona("master-archive");
    if (!persona) throw new Error("Master Archive persona is not registered");
    const config = { agents: {} };

    ensureAgentPersonasConfig(config, stateDir, [...DEFAULT_AGENT_PERSONAS, persona]);

    const mainEntry = agentList(config).find((entry) => entry.id === "main");
    const archiveEntry = agentList(config).find((entry) => entry.id === "master-archive");
    if (!mainEntry || !archiveEntry) throw new Error("expected both agents");

    expect(mainEntry.skills).not.toBe(archiveEntry.skills);
    (mainEntry.skills as string[]).push("mutated");
    expect(archiveEntry.skills).not.toContain("mutated");
    expect(getAgentSkills("master-archive")).not.toContain("mutated");
    expect(getAgentSkills("main")).not.toContain("mutated");
  });

  it("preserves an existing skills value for a catalog-known agent", () => {
    const stateDir = createStateDir();
    const config = {
      agents: {
        list: [{ id: "main", name: "Assistant", default: true, skills: ["stale-skill"] }],
      },
    };

    const result = ensureAgentPersonasConfig(config, stateDir);

    const mainEntry = agentList(config).find((entry) => entry.id === "main");
    expect(mainEntry?.skills).toEqual(["stale-skill"]);
    expect(result.changed).toBe(true);
    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(false);
  });

  it("adds Rednote Publisher to an untouched previous catalog skill set", () => {
    const stateDir = createStateDir();
    const currentSkills = resolveSkillFilterNames(getAgentSkills("creative-muse"));
    const previousSkills = currentSkills.filter((skill) => skill !== "Rednote Publisher");
    const config = {
      agents: {
        list: [
          { id: "main", name: "Assistant", default: true },
          { id: "creative-muse", name: "Creative Muse", skills: previousSkills },
        ],
      },
    };

    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(true);
    expect(agentList(config).find((entry) => entry.id === "creative-muse")?.skills).toEqual(
      currentSkills,
    );
  });

  it("preserves an explicit Rednote Publisher assignment on non-owner agents", () => {
    const stateDir = createStateDir();
    const legacyAllSkills = resolveSkillFilterNames(getAgentSkills("creative-muse"));
    const config = {
      agents: {
        list: [
          {
            id: "main",
            name: "Assistant",
            default: true,
            skills: legacyAllSkills,
          },
          {
            id: "code-geek",
            name: "Code Geek",
            skills: legacyAllSkills,
          },
        ],
      },
    };

    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(true);
    expect(agentList(config).find((entry) => entry.id === "main")?.skills).toEqual(legacyAllSkills);
    expect(agentList(config).find((entry) => entry.id === "code-geek")?.skills).toEqual(
      legacyAllSkills,
    );
    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(false);
  });

  it("does not restore Rednote Publisher after the user removes it", () => {
    const stateDir = createStateDir();
    const currentSkills = resolveSkillFilterNames(getAgentSkills("creative-muse"));
    const withoutRednote = currentSkills.filter((skill) => skill !== "Rednote Publisher");
    const markerPath = path.join(
      stateDir,
      "skills",
      "rednote-publisher",
      ".microclaw-agent-skill.json",
    );
    fs.mkdirSync(path.dirname(markerPath), { recursive: true });
    fs.writeFileSync(markerPath, "{}");
    const config = {
      agents: {
        list: [
          { id: "main", name: "Assistant", default: true },
          { id: "creative-muse", name: "Creative Muse", skills: withoutRednote },
        ],
      },
    };

    ensureAgentPersonasConfig(config, stateDir);
    expect(agentList(config).find((entry) => entry.id === "creative-muse")?.skills).toEqual(
      withoutRednote,
    );
  });

  it("does not add Rednote Publisher to a customized skill set", () => {
    const stateDir = createStateDir();
    const config = {
      agents: {
        list: [
          { id: "main", name: "Assistant", default: true },
          { id: "creative-muse", name: "Creative Muse", skills: ["custom-skill"] },
        ],
      },
    };

    ensureAgentPersonasConfig(config, stateDir);
    expect(agentList(config).find((entry) => entry.id === "creative-muse")?.skills).toEqual([
      "custom-skill",
    ]);
    seedAgentPersonaWorkspaces(config, stateDir);
    expect(
      fs.readFileSync(path.join(stateDir, "workspace-creative-muse", "AGENTS.md"), "utf-8"),
    ).not.toContain("## Rednote publishing pipeline");
  });

  it("removes the managed pipeline when Rednote Publisher is globally disabled", () => {
    const stateDir = createStateDir();
    const config = {
      agents: {
        list: [
          { id: "main", name: "Assistant", default: true },
          {
            id: "creative-muse",
            name: "Creative Muse",
            skills: resolveSkillFilterNames(getAgentSkills("creative-muse")),
          },
        ],
      },
      skills: {
        entries: {
          "rednote-publisher": { enabled: true },
        },
      },
    };

    seedAgentPersonaWorkspaces(config, stateDir);
    const agentsPath = path.join(stateDir, "workspace-creative-muse", "AGENTS.md");
    fs.appendFileSync(agentsPath, "\nCustom editorial note.\n", "utf-8");
    expect(fs.readFileSync(agentsPath, "utf-8")).toContain("## Rednote publishing pipeline");

    config.skills.entries["rednote-publisher"].enabled = false;
    expect(seedAgentPersonaWorkspaces(config, stateDir)).toContain(agentsPath);
    const disabled = fs.readFileSync(agentsPath, "utf-8");
    expect(disabled).not.toContain("## Rednote publishing pipeline");
    expect(disabled).toContain("Custom editorial note.");
    expect(seedAgentPersonaWorkspaces(config, stateDir)).toEqual([]);
  });

  it("leaves a custom non-catalog agent without an injected skills field", () => {
    const stateDir = createStateDir();
    const config = {
      agents: {
        list: [
          { id: "main", name: "Assistant", default: true },
          { id: "custom-bot", name: "Custom Bot" },
        ],
      },
    };

    ensureAgentPersonasConfig(config, stateDir);

    const customEntry = agentList(config).find((entry) => entry.id === "custom-bot");
    expect(customEntry).not.toHaveProperty("skills");
    const mainEntry = agentList(config).find((entry) => entry.id === "main");
    expect(mainEntry?.skills).toEqual(resolveSkillFilterNames(getAgentSkills("main")));
  });

  it("reports changed when skills are added to a config that lacked them", () => {
    const stateDir = createStateDir();
    const config = {
      agents: {
        list: [{ id: "main", name: "Assistant", default: true }],
      },
    };

    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(true);
    expect(ensureAgentPersonasConfig(config, stateDir).changed).toBe(false);
  });
});
