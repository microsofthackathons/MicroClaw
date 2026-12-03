import { describe, expect, it } from "vitest";
import { sanitizeUserAttachmentText } from "./attachment-presentation";

describe("attachment presentation", () => {
  const file =
    '<file name="bill.csv" mime="text/csv">\n\n<<<EXTERNAL_UNTRUSTED_CONTENT id="test">>>\nSource: External\n---\n' +
    "交易,金额\n".repeat(3000) +
    '\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="test">>>\n</file>';
  it("hides complete and gateway-truncated payloads while retaining the caption", () => {
    expect(sanitizeUserAttachmentText("请核对账单\n\n" + file)).toBe("请核对账单");
    expect(
      sanitizeUserAttachmentText(("请核对账单\n\n" + file).slice(0, 8000) + "\n...(truncated)..."),
    ).toBe("请核对账单");
    expect(sanitizeUserAttachmentText("[文件]\n" + file)).toBe("");
  });
  it("preserves text between complete attachments and literal XML examples", () => {
    expect(sanitizeUserAttachmentText(file + "\n这份是补充\n" + file)).toBe("这份是补充");
    for (const text of [
      "请解释 <file>example</file>",
      '<file name="example">unfinished',
      '示例 <file name="example">literal</file>',
    ]) {
      expect(sanitizeUserAttachmentText(text)).toBe(text);
    }
  });
});
