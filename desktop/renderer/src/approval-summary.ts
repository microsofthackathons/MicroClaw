import { t } from "@/i18n";
import schema from "../../src/system-approvals/display-schema.json";
import type { SystemApprovalDisplay } from "../../src/system-approvals/display";
import type { PermissionDialogRequest } from "./permission-dialog-types";

/** Localizes a typed presentation; never interprets proposal prose or changes its scope. */
export function systemApprovalSummary(
  display?: SystemApprovalDisplay,
): PermissionDialogRequest["summary"] {
  if (!display || !Object.hasOwn(schema.operations, display.operation)) return;
  const prefix = `approvalSummary.${display.operation}`;
  return {
    title: t(`${prefix}.title`, { target: display.target ?? "" }),
    description: t(`${prefix}.description`, { target: display.target ?? "" }),
    facts: display.facts.map((fact) => ({
      label: t(`approvalSummary.field.${fact.label}`),
      value: fact.hidden
        ? t(`approvalSummary.${fact.hidden}`)
        : fact.label === "role" &&
            ["coordinator", "researcher", "writer", "reviewer"].includes(fact.value ?? "")
          ? t(`approvalSummary.role.${fact.value}`)
          : (fact.value ?? ""),
    })),
  };
}
