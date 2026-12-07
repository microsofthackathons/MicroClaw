import { describe, it, expect } from "vitest";
import { renderMarkdown, stripAnsi, segmentMessageContent } from "./markdown";

describe("renderMarkdown", () => {
  it("renders simple text as paragraph", () => {
    const result = renderMarkdown("Hello world");
    expect(result).toContain("<p>");
    expect(result).toContain("Hello world");
  });

  it("returns empty string for empty/whitespace input", () => {
    expect(renderMarkdown("")).toBe("");
    expect(renderMarkdown("   ")).toBe("");
    expect(renderMarkdown("\n")).toBe("");
  });

  it("renders bold text", () => {
    const result = renderMarkdown("**bold**");
    expect(result).toContain("<strong>bold</strong>");
  });

  it("renders code blocks with syntax highlighting", () => {
    const result = renderMarkdown("```javascript\nconsole.log('hi');\n```");
    expect(result).toContain("<pre");
    expect(result).toContain("<code");
  });

  it("renders inline code", () => {
    const result = renderMarkdown("Use `npm install` to install");
    expect(result).toContain("<code>");
    expect(result).toContain("npm install");
  });

  it("renders links", () => {
    const result = renderMarkdown("[Google](https://google.com)");
    expect(result).toContain("<a");
    expect(result).toContain("https://google.com");
  });

  it("only autolinks explicit URLs, not fuzzy domains, emails, or IPs", () => {
    const container = document.createElement("div");
    container.innerHTML = renderMarkdown(
      "dev@example.com example.com 192.168.1.1 https://example.com/path http://example.org",
    );

    expect(
      Array.from(container.querySelectorAll("a"), (link) => link.getAttribute("href")),
    ).toEqual(["https://example.com/path", "http://example.org"]);
  });

  it("preserves reference links and their titles", () => {
    const container = document.createElement("div");
    container.innerHTML = renderMarkdown('[文档][guide]\n\n[guide]: https://example.com "Guide"');
    const link = container.querySelector("a");

    expect(link?.textContent).toBe("文档");
    expect(link?.getAttribute("href")).toBe("https://example.com");
    expect(link?.getAttribute("title")).toBe("Guide");
  });

  it("keeps incomplete reference titles visible as text", () => {
    const container = document.createElement("div");
    container.innerHTML = renderMarkdown('[guide]: /path "unfinished\nMore text');

    expect(container.textContent).toContain("[guide]: /path");
    expect(container.textContent).toContain("unfinished");
    expect(container.textContent).toContain("More text");
  });

  it("preserves typography while leaving inline code unchanged", () => {
    const container = document.createElement("div");
    container.innerHTML = renderMarkdown('"Hello" -- world...\n\n`"literal" -- ...`');

    expect(container.querySelector("p")?.textContent).toBe("“Hello” – world…");
    expect(container.querySelector("code")?.textContent).toBe('"literal" -- ...');
  });

  it("sanitizes script tags (XSS prevention)", () => {
    const result = renderMarkdown('<script>alert("xss")</script>');
    expect(result).not.toContain("<script");
  });

  it("sanitizes event handlers (XSS prevention)", () => {
    const result = renderMarkdown('<img onerror="alert(1)" src="x">');
    // markdown.ts uses html:true and relies on DOMPurify to strip dangerous
    // attributes. <img> is in ALLOWED_TAGS so the tag itself is preserved,
    // but the inline event handler must be removed.
    expect(result).not.toContain("onerror");
    expect(result).not.toContain("alert");
  });

  it("allows safe HTML tags after sanitization", () => {
    const result = renderMarkdown("# Heading\n\n- item 1\n- item 2");
    expect(result).toContain("<h1>");
    expect(result).toContain("<li>");
  });

  it.each([
    "javascript:alert(1)",
    "jav&#x61;script:alert(1)",
    "data:text/html,<script>alert(1)</script>",
  ])("removes unsafe link destinations: %s", (destination) => {
    const container = document.createElement("div");
    container.innerHTML = renderMarkdown(`<a href="${destination}">link</a>`);
    const link = container.querySelector("a");

    expect(link?.textContent).toBe("link");
    expect(link?.hasAttribute("href")).toBe(false);
  });

  it.each([
    '<svg><foreignObject><p><img src="x" onerror="alert(1)"></p></foreignObject></svg>',
    '<math><mtext><img src="x" onerror="alert(1)"></mtext></math>',
    '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
  ])("removes executable embedded HTML: %s", (input) => {
    const container = document.createElement("div");
    container.innerHTML = renderMarkdown(input);

    expect(container.querySelector("script, iframe, svg, math")).toBeNull();
    expect(container.querySelector("[onerror], [onload], [srcdoc]")).toBeNull();
  });

  it("preserves tables and expandable details after sanitization", () => {
    const container = document.createElement("div");
    container.innerHTML = renderMarkdown(
      "| Name | Value |\n| --- | --- |\n| **safe** | `value` |\n\n" +
        "<details><summary>Details</summary><p>More text</p></details>",
    );

    expect(container.querySelector(".markdown-table-wrap > table")).not.toBeNull();
    expect(container.querySelector("th")?.textContent).toBe("Name");
    expect(container.querySelector("td strong")?.textContent).toBe("safe");
    expect(container.querySelector("td code")?.textContent).toBe("value");
    expect(container.querySelector("details summary")?.textContent).toBe("Details");
    expect(container.querySelector("details p")?.textContent).toBe("More text");
  });

  it("wraps only outermost sanitized tables and still strips untrusted div elements", () => {
    const container = document.createElement("div");
    container.innerHTML = renderMarkdown(
      '<div class="markdown-table-wrap">raw</div>\n\n' +
        "<table><tbody><tr><td><table><tbody><tr><td>nested</td></tr></tbody></table></td></tr></tbody></table>",
    );

    expect(container.querySelectorAll(".markdown-table-wrap")).toHaveLength(1);
    expect(container.querySelector(".markdown-table-wrap")?.textContent).toContain("nested");
    expect(container.querySelectorAll("div")).toHaveLength(1);
  });

  it("preserves HTTP(S) links containing unescaped pipes inside GFM table cells", () => {
    const container = document.createElement("div");
    container.innerHTML = renderMarkdown(
      [
        "| 门店 | 2晚起步价 | 特点 | 携程直达 |",
        "| --- | --- | --- | --- |",
        "| 莫干山开元森泊 | 约 ¥1,998 起 | 恒温水乐园 | [查看](https://m.ctrip.com/webapp/hotels/detail?hotelid=43844242&pricemode=80|1|2) |",
        '| 嘉兴南北湖 | 约 ¥2,636 起 | 溪禾汤泉 | [查看](<https://example.com/a|b> "携程 | 详情") |',
        "| 杭州开元森泊 | 约 ¥3,020 起 | 湘湖边 | [查看](https://en.wikipedia.org/wiki/Foo_(bar)|baz) |",
        "| 已转义 | ¥999 | 正常 | [查看](https://example.com/already\\|escaped) |",
        "| 自动链接 | ¥888 | 正常 | <https://example.com/auto|link> |",
      ].join("\n"),
    );

    const rows = Array.from(container.querySelectorAll("tbody tr"));
    expect(rows).toHaveLength(5);

    const links = rows.map((row) => row.querySelector("td:last-child a"));
    expect(links.map((link) => link?.textContent)).toEqual([
      "查看",
      "查看",
      "查看",
      "查看",
      "https://example.com/auto|link",
    ]);
    expect(links.map((link) => link?.getAttribute("href"))).toEqual([
      "https://m.ctrip.com/webapp/hotels/detail?hotelid=43844242&pricemode=80%7C1%7C2",
      "https://example.com/a%7Cb",
      "https://en.wikipedia.org/wiki/Foo_(bar)%7Cbaz",
      "https://example.com/already%7Cescaped",
      "https://example.com/auto%7Clink",
    ]);
    expect(links[1]?.getAttribute("title")).toBe("携程 | 详情");
  });

  it("does not alter fenced code blocks or unclosed links when escaping table pipes", () => {
    const container = document.createElement("div");
    container.innerHTML = renderMarkdown(
      [
        "```markdown",
        "| A | B |",
        "| --- | --- |",
        "| x | [查看](https://example.com/a|b) |",
        "```",
        "",
        "| A | B |",
        "| --- | --- |",
        "| [broken](https://example.com/a | note (ok) |",
      ].join("\n"),
    );

    expect(container.querySelector("pre code")?.textContent).toContain(
      "[查看](https://example.com/a|b)",
    );
    const cells = Array.from(container.querySelectorAll("tbody td"), (cell) => cell.textContent);
    expect(cells).toEqual(["[broken](https://example.com/a", "note (ok)"]);
  });

  it("handles malformed markdown gracefully (error boundary)", () => {
    // Extremely long input that could cause issues
    const longInput = "x".repeat(100_000);
    expect(() => renderMarkdown(longInput)).not.toThrow();
    const result = renderMarkdown(longInput);
    expect(result).toBeTruthy();
  });
});

describe("stripAnsi", () => {
  it("strips CSI color sequences", () => {
    expect(stripAnsi("\x1b[32;1mGreen\x1b[0m")).toBe("Green");
  });

  it("strips bracket-prefixed ANSI residuals", () => {
    expect(stripAnsi("[32;1mMode [0m[32;1m Length[0m")).toBe("Mode  Length");
  });

  it("returns plain text unchanged", () => {
    expect(stripAnsi("Hello world")).toBe("Hello world");
  });

  it("handles empty string", () => {
    expect(stripAnsi("")).toBe("");
  });

  it("strips multiple ANSI codes in complex output", () => {
    const input = "[32;1m---- [0m [32;1m------[0m [32;1m-------------[0m";
    const result = stripAnsi(input);
    expect(result).not.toContain("[32;1m");
    expect(result).not.toContain("[0m");
    expect(result).toContain("----");
  });
});

describe("segmentMessageContent", () => {
  it("returns entire text as 'text' when no tool markers present", () => {
    const result = segmentMessageContent("Hello, how can I help you?");
    expect(result).toHaveLength(1);
    expect(result[0].type).toBe("text");
    expect(result[0].content).toBe("Hello, how can I help you?");
  });

  it("returns empty array for empty/whitespace input", () => {
    expect(segmentMessageContent("")).toHaveLength(0);
    expect(segmentMessageContent("   ")).toHaveLength(0);
  });

  it("separates tool context (before 🔧) from model reply (after)", () => {
    const input = `Some preamble text

🔧 **exec**
\`\`\`json
{"command": "ls"}
\`\`\`

d---- 4/13/2026 folder1

C:\\a contains folder1 and folder2.`;

    const result = segmentMessageContent(input);
    expect(result).toHaveLength(2);
    expect(result[0].type).toBe("intermediate");
    expect(result[0].content).toContain("🔧");
    expect(result[1].type).toBe("text");
    expect(result[1].content).toContain("folder1 and folder2");
  });

  it("does NOT treat model code blocks as intermediate content", () => {
    const input = `Here is the code:

\`\`\`python
print("hello")
\`\`\`

That should work.`;

    const result = segmentMessageContent(input);
    // No 🔧 marker → everything is text, code blocks are not separated
    expect(result).toHaveLength(1);
    expect(result[0].type).toBe("text");
    expect(result[0].content).toContain("```python");
    expect(result[0].content).toContain("That should work");
  });

  it("handles multiple 🔧 markers — uses last one as boundary", () => {
    const input = `🔧 **read**
\`\`\`json
{"path": "/file1"}
\`\`\`

File content here

🔧 **exec**
\`\`\`json
{"command": "echo hi"}
\`\`\`

The result is: hi`;

    const result = segmentMessageContent(input);
    expect(result).toHaveLength(2);
    expect(result[0].type).toBe("intermediate");
    // Both tool markers should be in intermediate
    expect(result[0].content).toContain("**read**");
    expect(result[0].content).toContain("**exec**");
    expect(result[1].type).toBe("text");
    expect(result[1].content).toContain("The result is: hi");
  });

  it("strips ANSI codes before segmenting", () => {
    const input = `[32;1mMode[0m output\n\n🔧 **exec**\n\nClean reply`;
    const result = segmentMessageContent(input);
    const allContent = result.map((s) => s.content).join(" ");
    expect(allContent).not.toContain("[32;1m");
  });

  it("handles 🔧 marker at the very end (no reply text)", () => {
    const input = `🔧 **exec**
\`\`\`json
{"command": "rm -rf /"}
\`\`\``;

    const result = segmentMessageContent(input);
    expect(result).toHaveLength(1);
    expect(result[0].type).toBe("intermediate");
  });

  it("handles text before and after tool with terminal output lines", () => {
    const input = `Let me check...

🔧 **exec**
\`\`\`json
{"command": "dir"}
\`\`\`

Mode  Length  Name
----  ------  ----
d---- folder1

Found 1 folder.`;

    const result = segmentMessageContent(input);
    expect(result).toHaveLength(2);
    expect(result[1].type).toBe("text");
    expect(result[1].content).toContain("Found 1 folder");
  });
});
