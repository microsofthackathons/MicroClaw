/** Optional, source-bound display metadata. No changes to approval or execution policy. */
import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { readFileSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { isAbsolute, join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import process from "node:process";

export const PINNED_APPROVAL_DISPLAY = {
  version: "2026.10.10",
  module: "system-agent-lpaIA9Zk.mjs",
  sha256: "4aa84d726bca99795bac5c30d8857147c0b41f5861727d55cceac09f48eb9eae",
  operationsModule: "operations-parse-DNMRxP5I.mjs",
  operationsSha256: "7a7838d728d3a0e77f56ecede0fbfa446bc70e153e19e3c1c79d06fd0993c4c3",
};
export const PINNED_APPROVAL_DISPLAY_1113 = {
  version: "2026.11.13",
  module: "system-agent-CbSMHlpT.mjs",
  sha256: "5257fb9d1e31af78142b7ac79739cc685e55d28f4d28a181e01d9c6e8b2216a6",
  operationsModule: "operations-parse-Cg7QWEil.mjs",
  operationsSha256: "53914d763b95ad6653a3c6a1bcc84ce58ee056e73775eb05ac3d1e09c74cb887",
};
let schema;
try {
  schema = JSON.parse(
    readFileSync(new URL("./system-approvals/display-schema.json", import.meta.url), "utf8"),
  );
} catch {
  /* Missing display resources must not prevent upstream approval. */
}

/** Projects allowlisted facts from the operation owner, never from description prose.
 * Redaction stays owned by the pinned OpenClaw config classifier.
 */
export function projectApprovalDisplay(operation, proposalHash, registry, redactPath, isSensitive) {
  try {
    const definition = registry.operations[operation.kind];
    if (!Object.hasOwn(registry.operations, operation.kind) || !/^[a-f0-9]{64}$/.test(proposalHash))
      return;
    const clean = (value) =>
      typeof value === "string" &&
      value.trim().length > 0 &&
      value.length <= 512 &&
      // eslint-disable-next-line no-control-regex -- Reject control characters and bidi overrides in display fields.
      !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value);
    const config = operation.kind.startsWith("config-");
    const publicValue = (field) => {
      if (config && field === "path") return redactPath(operation.path);
      if (config && field === "value") {
        if (isSensitive(operation.path, operation.value)) return { hidden: "secret" };
        if (typeof operation.value === "string" && operation.value.length <= 160)
          return operation.value;
        if (
          operation.value === null ||
          typeof operation.value === "boolean" ||
          (typeof operation.value === "number" && Number.isFinite(operation.value))
        )
          return JSON.stringify(operation.value);
        return { hidden: "details" };
      }
      return operation[field];
    };
    const targetField = definition.target.find(
      (field) => operation[field] !== undefined && operation[field] !== "",
    );
    const target = targetField ? publicValue(targetField) : undefined;
    if (definition.target.length && (!clean(target) || target.length > 160)) return;
    const facts = [];
    for (const [field, label] of Object.entries(definition.fields)) {
      if (operation[field] === undefined || operation[field] === "") continue;
      const value = publicValue(field);
      if (
        value &&
        typeof value === "object" &&
        (value.hidden === "secret" || value.hidden === "details")
      ) {
        facts.push({ label, hidden: value.hidden });
      } else {
        if (!clean(value)) return;
        facts.push({ label, value });
      }
    }
    return {
      contract: registry.contract,
      proposalHash,
      operation: operation.kind,
      ...(target ? { target } : {}),
      facts,
    };
  } catch {
    return undefined;
  }
}

const IMPORT =
  'import { r as describeSystemAgentPersistentOperation } from "./operations-parse-DNMRxP5I.mjs";';
const REQUEST =
  "\t\t\t\tproposalHash: proposal.hash,\n\t\t\t\tallowedDecisions: SYSTEM_AGENT_APPROVAL_DECISIONS,";
export function patchApprovalDisplaySource(source) {
  const modernRequest = "proposalHash:r.hash,allowedDecisions:SYSTEM_AGENT_APPROVAL_DECISIONS,";
  if (source.includes(modernRequest)) {
    if (source.split(modernRequest).length !== 2)
      throw new Error("Approval presentation owner no longer matches the pinned contract");
    return (
      `import { microclawRedactPath, microclawSensitiveValue } from "./${PINNED_APPROVAL_DISPLAY_1113.operationsModule}";\nconst microclawApprovalDisplaySchema = ${JSON.stringify(schema)};\n${projectApprovalDisplay.toString()}\n` +
      source.replace(
        modernRequest,
        "proposalHash:r.hash,microclawDisplay:projectApprovalDisplay(r.operation,r.hash,microclawApprovalDisplaySchema,microclawRedactPath,microclawSensitiveValue),allowedDecisions:SYSTEM_AGENT_APPROVAL_DECISIONS,",
      )
    );
  }
  for (const marker of [IMPORT, REQUEST])
    if (source.indexOf(marker) < 0 || source.indexOf(marker) !== source.lastIndexOf(marker))
      throw new Error("Approval presentation owner no longer matches the pinned contract");
  return source
    .replace(
      IMPORT,
      'import { r as describeSystemAgentPersistentOperation, f as microclawRedactPath, u as microclawSensitiveValue } from "./operations-parse-DNMRxP5I.mjs";\n' +
        `const microclawApprovalDisplaySchema = ${JSON.stringify(schema)};\n` +
        projectApprovalDisplay.toString(),
    )
    .replace(
      REQUEST,
      "\t\t\t\tproposalHash: proposal.hash,\n" +
        "\t\t\t\tmicroclawDisplay: projectApprovalDisplay(proposal.operation, proposal.hash, microclawApprovalDisplaySchema, microclawRedactPath, microclawSensitiveValue),\n" +
        "\t\t\t\tallowedDecisions: SYSTEM_AGENT_APPROVAL_DECISIONS,",
    );
}

/** Unknown releases retain the exact upstream proposal; UI falls back to full details. */
export function initializeApprovalDisplay(packageDir) {
  if (!schema || !packageDir || !isAbsolute(packageDir)) return false;
  const metadata = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  const pin =
    metadata.version === "2026.11.13" ? PINNED_APPROVAL_DISPLAY_1113 : PINNED_APPROVAL_DISPLAY;
  if (metadata.name !== "openclaw" || metadata.version !== pin.version) return false;
  const canonical = process.platform === "win32" ? realpathSync.native : realpathSync;
  const file = canonical(join(packageDir, "dist", pin.module));
  const digest = (source) => createHash("sha256").update(source).digest("hex");
  if (digest(readFileSync(file)) !== pin.sha256) return false;
  if (digest(readFileSync(join(packageDir, "dist", pin.operationsModule))) !== pin.operationsSha256)
    return false;
  registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (
        pin.version === "2026.11.13" &&
        url.startsWith("file:") &&
        url.includes(pin.operationsModule) &&
        canonical(fileURLToPath(url)) === canonical(join(packageDir, "dist", pin.operationsModule))
      ) {
        const original =
          typeof result.source === "string"
            ? result.source
            : result.source == null
              ? null
              : Buffer.from(result.source).toString("utf8");
        if (original !== null && digest(original) === pin.operationsSha256)
          return {
            ...result,
            source:
              original +
              "\nexport { redactSystemAgentConfigPath as microclawRedactPath, isSystemAgentSensitiveConfigValue as microclawSensitiveValue };",
          };
        return result;
      }

      if (
        !url.startsWith("file:") ||
        !url.includes(pin.module) ||
        canonical(fileURLToPath(url)) !== file
      )
        return result;
      if (result.source === undefined || result.source === null) return result;
      const source =
        typeof result.source === "string"
          ? result.source
          : Buffer.from(result.source).toString("utf8");
      if (digest(source) !== pin.sha256) return result;
      try {
        return { ...result, source: patchApprovalDisplaySource(source) };
      } catch {
        return result;
      }
    },
  });
  return true;
}

if (process.env.MICROCLAW_APPROVAL_DISPLAY === "1") {
  try {
    initializeApprovalDisplay(process.env.MICROCLAW_OPENCLAW_PACKAGE_DIR);
  } catch {
    globalThis.console.warn(
      "[approval-display] Structured display unavailable; retaining upstream details.",
    );
  }
}
