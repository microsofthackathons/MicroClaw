/** Reject an impossible native create_agent input before it becomes an approval. */
import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { readFileSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

export const PINNED_SYSTEM_AGENT_INPUT = {
  version: "2026.10.10",
  module: "system-agent-tool-BF_B2-zb.mjs",
  sha256: "b2433fe765f257a31653304175d6cf6f80fe8563e9f076f18a3b9ce6c24daedb",
  workspaceModule: "workspace-BsWL-mDu.mjs",
  workspaceSha256: "e72da2c897281cb4a65607e712fb3843be01f4385ca0021e676004cf73a7e64c",
};

const PURPOSE = "Operating purpose for a custom agent, saved in its workspace AGENTS.md";
const ROLE = "Bundled role for create_agent; coordinator is the chief of staff";
const IDENTITY = '\t\t\tconst identity = optionalStrings("name", "purpose");';
const OPERATION = "function operationForAction(params) {";
const PARAMETERS = "parameters: SystemAgentToolSchema,";

/** Preserve optionality on transports/models that fill every declared field. */
export function nullableOptionalParameters(schema) {
  const required = new Set(schema.required ?? []);
  return {
    ...schema,
    properties: Object.fromEntries(
      Object.entries(schema.properties).map(([key, property]) => [
        key,
        required.has(key)
          ? property
          : {
              anyOf: [property, { type: "null" }],
              description: `${property.description ?? ""} Omit or set null when unused.`.trim(),
            },
      ]),
    ),
  };
}

/** Only explicit null for a declared optional field means absence. Never drop a value. */
export function omitOptionalNulls(params, schema) {
  const required = new Set(schema.required ?? []);
  return Object.fromEntries(
    Object.entries(params).filter(
      ([key, value]) =>
        value !== null || required.has(key) || !Object.hasOwn(schema.properties, key),
    ),
  );
}

export function patchSystemAgentInputSource(source) {
  for (const marker of [PURPOSE, ROLE, IDENTITY, OPERATION, PARAMETERS]) {
    if (source.indexOf(marker) < 0 || source.indexOf(marker) !== source.lastIndexOf(marker))
      throw new Error("System agent input no longer matches the pinned contract");
  }
  return source
    .replace(
      PURPOSE,
      `${PURPOSE}. Requires a local workspace; omit role or set role=null when supplying purpose`,
    )
    .replace(
      ROLE,
      `${ROLE}. Mutually exclusive with purpose; omit role or set role=null for a custom-purpose agent`,
    )
    .replace(PARAMETERS, "parameters: nullableOptionalParameters(SystemAgentToolSchema),")
    .replace(
      OPERATION,
      `${nullableOptionalParameters.toString()}\n${omitOptionalNulls.toString()}\n${OPERATION}\n\tparams = omitOptionalNulls(params, SystemAgentToolSchema);`,
    )
    .replace(
      IDENTITY,
      IDENTITY +
        '\n\t\t\tif (role && identity.purpose) throw new ToolInputError("openclaw: create_agent purpose and role are mutually exclusive. For a custom-purpose agent, omit role or set role=null. For a bundled-role agent, omit purpose or set purpose=null. Submit the corrected request for a new approval; no proposal has been staged.");',
    );
}

/** A narrowly pinned input fix, independent of display and approval authorization. */
export function initializeSystemAgentInput(packageDir) {
  if (!packageDir || !isAbsolute(packageDir)) return false;
  const metadata = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  if (metadata.name !== "openclaw" || metadata.version !== PINNED_SYSTEM_AGENT_INPUT.version)
    return false;
  const canonical = process.platform === "win32" ? realpathSync.native : realpathSync;
  const file = canonical(join(packageDir, "dist", PINNED_SYSTEM_AGENT_INPUT.module));
  const digest = (source) => createHash("sha256").update(source).digest("hex");
  if (digest(readFileSync(file)) !== PINNED_SYSTEM_AGENT_INPUT.sha256) return false;
  if (
    digest(readFileSync(join(packageDir, "dist", PINNED_SYSTEM_AGENT_INPUT.workspaceModule))) !==
    PINNED_SYSTEM_AGENT_INPUT.workspaceSha256
  )
    return false;
  registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (
        !url.startsWith("file:") ||
        !url.includes(PINNED_SYSTEM_AGENT_INPUT.module) ||
        canonical(fileURLToPath(url)) !== file ||
        result.source === undefined ||
        result.source === null
      )
        return result;
      const source =
        typeof result.source === "string"
          ? result.source
          : Buffer.from(result.source).toString("utf8");
      if (digest(source) !== PINNED_SYSTEM_AGENT_INPUT.sha256) return result;
      return { ...result, source: patchSystemAgentInputSource(source) };
    },
  });
  return true;
}

if (process.env.MICROCLAW_SYSTEM_AGENT_INPUT_COMPAT === "1") {
  let available = false;
  try {
    available = initializeSystemAgentInput(process.env.MICROCLAW_OPENCLAW_PACKAGE_DIR);
  } catch {
    // Missing or changed upstream resources keep the native validation path.
  }
  if (!available) {
    globalThis.console.warn(
      "[system-agent-input] Compatibility fix unavailable; retaining native input validation.",
    );
  }
}
