import { describe, expect, it } from "vitest";
import { systemApprovalSummary } from "./approval-summary";
import schema from "../../src/system-approvals/display-schema.json";
import type { SystemApprovalDisplay } from "../../src/system-approvals/display";
import { setLocale } from "./i18n";

describe("approval summaries", () => {
  it.each(["zh-CN", "en-US"] as const)(
    "has copy for every registered operation in %s",
    (locale) => {
      setLocale(locale);
      for (const operation of Object.keys(
        schema.operations,
      ) as SystemApprovalDisplay["operation"][]) {
        const summary = systemApprovalSummary({
          contract: "microclaw.system-approval-display.v1",
          proposalHash: "a".repeat(64),
          operation,
          target: "Example",
          facts: Object.values(schema.operations[operation].fields).map((label) => ({
            label,
            value: "Example",
          })),
        })!;
        expect(summary.title).not.toContain("approvalSummary.");
        expect(summary.description).not.toContain("approvalSummary.");
        for (const fact of summary.facts) expect(fact.label).not.toContain("approvalSummary.");
      }
    },
  );
  it("localizes source-provided facts without claiming persona instructions restrict permissions", () => {
    setLocale("zh-CN");
    const result = systemApprovalSummary({
      contract: "microclaw.system-approval-display.v1",
      proposalHash: "a".repeat(64),
      operation: "create-agent",
      target: "任意名字",
      facts: [{ label: "role", value: "writer" }],
    });
    expect(result).toEqual({
      title: "创建智能体「任意名字」",
      description: "新增一个智能体，并保存它的工作指令。",
      facts: [{ label: "角色模板", value: "写作助手" }],
    });
    expect(JSON.stringify(result)).not.toContain("不支付");
    expect(systemApprovalSummary()).toBeUndefined();
  });
});
