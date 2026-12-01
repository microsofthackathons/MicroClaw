import schema from "./display-schema.json";

export type SystemApprovalOperation = keyof typeof schema.operations;
export interface SystemApprovalDisplay {
  contract: "microclaw.system-approval-display.v1";
  proposalHash: string;
  operation: SystemApprovalOperation;
  target?: string;
  facts: Array<{ label: string; value?: string; hidden?: "secret" | "details" }>;
}
const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const clean = (value: unknown): value is string =>
  typeof value === "string" &&
  value.trim().length > 0 &&
  value.length <= 512 &&
  // eslint-disable-next-line no-control-regex -- Reject control characters and bidi overrides in display fields.
  !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value);

/** Validates the optional display extension against the immutable upstream proposal. */
export function readSystemApprovalDisplay(
  value: unknown,
  proposalHash: string,
): SystemApprovalDisplay | undefined {
  const row = object(value);
  if (
    !row ||
    row.contract !== schema.contract ||
    row.proposalHash !== proposalHash ||
    typeof row.operation !== "string" ||
    !Object.hasOwn(schema.operations, row.operation) ||
    !Array.isArray(row.facts)
  )
    return;
  const operation = row.operation as SystemApprovalOperation;
  const definition = schema.operations[operation];
  if (
    (definition.target.length > 0 && !clean(row.target)) ||
    (row.target !== undefined && (!clean(row.target) || row.target.length > 160))
  )
    return;
  const labels = Object.values(definition.fields) as string[];
  if (row.facts.length > labels.length) return;
  const seen = new Set<string>();
  const facts: SystemApprovalDisplay["facts"] = [];
  for (const input of row.facts) {
    const fact = object(input);
    if (
      !fact ||
      typeof fact.label !== "string" ||
      !labels.includes(fact.label) ||
      seen.has(fact.label)
    )
      return;
    seen.add(fact.label);
    if (fact.hidden === "secret" || fact.hidden === "details") {
      if (fact.label !== "value" || fact.value !== undefined) return;
      facts.push({ label: fact.label, hidden: fact.hidden });
    } else {
      if (fact.hidden !== undefined || !clean(fact.value)) return;
      facts.push({ label: fact.label, value: fact.value });
    }
  }
  return {
    contract: "microclaw.system-approval-display.v1",
    proposalHash,
    operation,
    ...(clean(row.target) ? { target: row.target } : {}),
    facts,
  };
}
