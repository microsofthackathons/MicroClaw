import DOMPurify from "dompurify";
import MarkdownIt from "markdown-it";
import hljs from "highlight.js";
import "highlight.js/styles/github.css";

const md = new MarkdownIt({
  html: true,
  linkify: true,
  typographer: true,
  highlight(str: string, lang: string): string {
    if (lang && hljs.getLanguage(lang)) {
      try {
        return `<pre class="hljs"><code>${hljs.highlight(str, { language: lang }).value}</code></pre>`;
      } catch {
        // Fall through
      }
    }
    return `<pre class="hljs"><code>${md.utils.escapeHtml(str)}</code></pre>`;
  },
});

// Restrict linkify to only match explicit URLs (http:// or https://).
// Without this, markdown-it's linkify treats "word.word" patterns like
// "it.Looks" as domain names and renders them as clickable links.
md.linkify.set({ fuzzyLink: false, fuzzyEmail: false, fuzzyIP: false });

const ALLOWED_TAGS = [
  "a",
  "b",
  "blockquote",
  "br",
  "code",
  "del",
  "details",
  "em",
  "h1",
  "h2",
  "h3",
  "h4",
  "hr",
  "i",
  "li",
  "ol",
  "p",
  "pre",
  "strong",
  "summary",
  "table",
  "tbody",
  "td",
  "th",
  "thead",
  "tr",
  "ul",
  "img",
];
const ALLOWED_ATTR = ["class", "href", "rel", "target", "title", "start", "src", "alt"];

const MAX_LINK_PAREN_DEPTH = 32;

function isTableDelimiterRow(line: string): boolean {
  const indent = line.length - line.trimStart().length;
  if (indent >= 4) return false;
  const trimmed = line.trim();
  if (trimmed.length < 2) return false;

  const first = trimmed[0];
  const second = trimmed[1];
  if (first !== "|" && first !== "-" && first !== ":") return false;
  if (second !== "|" && second !== "-" && second !== ":" && second !== " " && second !== "\t") {
    return false;
  }
  if (first === "-" && (second === " " || second === "\t")) return false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch !== "|" && ch !== "-" && ch !== ":" && ch !== " " && ch !== "\t") {
      return false;
    }
  }

  const segments = trimmed.split("|");
  let columnCount = 0;
  for (let i = 0; i < segments.length; i++) {
    const cell = segments[i].trim();
    if (!cell) {
      if (i === 0 || i === segments.length - 1) continue;
      return false;
    }
    if (!/^:?-+:?$/.test(cell)) return false;
    columnCount++;
  }
  return columnCount > 0;
}

function getFenceInfo(line: string): { char: "`" | "~"; length: number } | null {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  const marker = match[1];
  const char = marker[0] as "`" | "~";
  if (char === "`" && match[2].includes("`")) return null;
  return { char, length: marker.length };
}

function isClosingFence(line: string, fence: { char: "`" | "~"; length: number }): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!match) return false;
  return match[1][0] === fence.char && match[1].length >= fence.length;
}

function isTableTerminatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (line.length - line.trimStart().length >= 4) return true;
  if (getFenceInfo(line)) return true;
  if (/^ {0,3}(?:#{1,6}(?:[ \t]|$)|>|(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$))/.test(line)) return true;
  if (/^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line)) return true;
  return false;
}

function hasHttpSchemeAt(line: string, index: number): boolean {
  const prefix = line.slice(index, index + 8).toLowerCase();
  return prefix.startsWith("https://") || prefix.startsWith("http://");
}

function skipLinkTitle(line: string, start: number): number {
  const quote = line[start];
  const closeChar = quote === "(" ? ")" : quote;
  if (quote !== '"' && quote !== "'" && quote !== "(") return -1;
  let pos = start + 1;
  while (pos < line.length) {
    const ch = line[pos];
    if (ch === "\\" && pos + 1 < line.length) {
      pos += 2;
      continue;
    }
    if (quote === "(" && ch === "(") return -1;
    if (ch === closeChar) return pos + 1;
    pos++;
  }
  return -1;
}

function escapeUnescapedPipes(segment: string): string {
  if (!segment.includes("|")) return segment;
  let out = "";
  let backslashes = 0;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (ch === "\\") {
      backslashes++;
      out += ch;
      continue;
    }
    if (ch === "|" && backslashes % 2 === 0) {
      out += "\\|";
    } else {
      out += ch;
    }
    backslashes = 0;
  }
  return out;
}

function findInlineCodeEnd(
  line: string,
  start: number,
  tickLen: number,
  unmatchedTickLengths: Set<number>,
): number {
  if (unmatchedTickLengths.has(tickLen)) return -1;
  let pos = start + tickLen;
  while (pos < line.length) {
    if (line[pos] !== "`") {
      pos++;
      continue;
    }
    let run = 0;
    while (pos + run < line.length && line[pos + run] === "`") run++;
    if (run === tickLen) return pos + run;
    pos += run;
  }
  unmatchedTickLengths.add(tickLen);
  return -1;
}

function findMarkdownLinkEnd(line: string, openParenIndex: number, lastCloseParen: number): number {
  let pos = openParenIndex + 1;
  while (pos < line.length && (line[pos] === " " || line[pos] === "\t")) pos++;
  if (pos >= lastCloseParen) return -1;

  if (line[pos] === "<") {
    if (!hasHttpSchemeAt(line, pos + 1)) return -1;
    pos++;
    let closed = false;
    while (pos < line.length) {
      const ch = line[pos];
      if (ch === "<") return -1;
      if (ch === "\\" && pos + 1 < line.length) {
        pos += 2;
        continue;
      }
      if (ch === ">") {
        closed = true;
        pos++;
        break;
      }
      pos++;
    }
    if (!closed) return -1;
  } else {
    if (!hasHttpSchemeAt(line, pos)) return -1;
    let depth = 0;
    while (pos < line.length) {
      const code = line.charCodeAt(pos);
      if (code <= 0x20 || code === 0x7f) break;
      if (code === 0x5c /* \ */ && pos + 1 < line.length) {
        if (line.charCodeAt(pos + 1) === 0x20) {
          pos++;
          continue;
        }
        pos += 2;
        continue;
      }
      if (code === 0x28 /* ( */) {
        depth++;
        if (depth > MAX_LINK_PAREN_DEPTH) return -1;
      } else if (code === 0x29 /* ) */) {
        if (depth === 0) break;
        depth--;
      }
      pos++;
    }
    if (depth !== 0) return -1;
  }

  let afterDest = pos;
  while (afterDest < line.length && (line[afterDest] === " " || line[afterDest] === "\t")) {
    afterDest++;
  }
  if (afterDest < line.length && line[afterDest] === ")") return afterDest;

  if (afterDest > pos && afterDest < line.length) {
    const afterTitle = skipLinkTitle(line, afterDest);
    if (afterTitle === -1) return -1;
    let closePos = afterTitle;
    while (closePos < line.length && (line[closePos] === " " || line[closePos] === "\t")) {
      closePos++;
    }
    if (closePos < line.length && line[closePos] === ")") return closePos;
  }
  return -1;
}

function escapePipesInTableRowLinks(line: string): string {
  if (!line.includes("|") || (!line.includes("](") && !line.includes("<"))) return line;

  const lastCloseParen = line.lastIndexOf(")");
  const lastGt = line.lastIndexOf(">");
  const unmatchedTickLengths = new Set<number>();
  let result = "";
  let copiedUpTo = 0;
  let pos = 0;
  let backslashes = 0;

  while (pos < line.length) {
    const ch = line[pos];
    if (ch === "\\") {
      backslashes++;
      pos++;
      continue;
    }

    const escaped = backslashes % 2 === 1;
    backslashes = 0;

    if (ch === "`" && !escaped) {
      let tickLen = 0;
      while (pos + tickLen < line.length && line[pos + tickLen] === "`") tickLen++;
      const codeEnd = findInlineCodeEnd(line, pos, tickLen, unmatchedTickLengths);
      pos = codeEnd === -1 ? pos + tickLen : codeEnd;
      continue;
    }

    if (ch === "]" && !escaped && pos + 1 < line.length && line[pos + 1] === "(") {
      const closeParen = findMarkdownLinkEnd(line, pos + 1, lastCloseParen);
      if (closeParen !== -1) {
        const inner = line.slice(pos + 2, closeParen);
        const escapedInner = escapeUnescapedPipes(inner);
        if (escapedInner !== inner) {
          result += line.slice(copiedUpTo, pos + 2) + escapedInner;
          copiedUpTo = closeParen;
        }
        pos = closeParen + 1;
        continue;
      }
    }

    if (ch === "<" && !escaped && pos < lastGt && hasHttpSchemeAt(line, pos + 1)) {
      let end = pos + 1;
      while (end < line.length) {
        const c = line[end];
        if (c === ">" || c === "<" || c === " " || c === "\t") break;
        end++;
      }
      if (end < line.length && line[end] === ">") {
        const inner = line.slice(pos + 1, end);
        const escapedInner = escapeUnescapedPipes(inner);
        if (escapedInner !== inner) {
          result += line.slice(copiedUpTo, pos + 1) + escapedInner;
          copiedUpTo = end;
        }
        pos = end + 1;
        continue;
      }
    }

    pos++;
  }

  return copiedUpTo === 0 ? line : result + line.slice(copiedUpTo);
}

/**
 * Escape unescaped pipe characters (`|`) inside HTTP(S) link destinations on GFM table rows.
 * GFM splits table cells on unescaped `|` before inline parsing, which otherwise truncates
 * links whose URLs contain `|` and breaks the surrounding `[label](url)` syntax.
 */
function escapeTableLinkPipes(text: string): string {
  if (!text.includes("|") || (!text.includes("](") && !text.includes("<"))) return text;

  const lines = text.split("\n");
  let fence: { char: "`" | "~"; length: number } | null = null;
  let inTable = false;
  let changed = false;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const hasCr = rawLine.endsWith("\r");
    const line = hasCr ? rawLine.slice(0, -1) : rawLine;

    if (fence) {
      if (isClosingFence(line, fence)) fence = null;
      continue;
    }

    if (inTable) {
      if (isTableTerminatorLine(line)) {
        inTable = false;
      } else {
        const escapedLine = escapePipesInTableRowLinks(line);
        if (escapedLine !== line) {
          lines[i] = hasCr ? `${escapedLine}\r` : escapedLine;
          changed = true;
        }
        continue;
      }
    }

    const openedFence = getFenceInfo(line);
    if (openedFence) {
      fence = openedFence;
      continue;
    }

    if (
      i + 1 < lines.length &&
      line.length - line.trimStart().length < 4 &&
      line.includes("|") &&
      isTableDelimiterRow(lines[i + 1].replace(/\r$/, ""))
    ) {
      const escapedHeader = escapePipesInTableRowLinks(line);
      if (escapedHeader !== line) {
        lines[i] = hasCr ? `${escapedHeader}\r` : escapedHeader;
        changed = true;
      }
      inTable = true;
      i++; // Skip the delimiter row
    }
  }

  return changed ? lines.join("\n") : text;
}

function wrapSanitizedTables(raw: string): string {
  if (!/<table\b/i.test(raw)) {
    return DOMPurify.sanitize(raw, {
      ALLOWED_TAGS,
      ALLOWED_ATTR,
    });
  }

  const fragment = DOMPurify.sanitize(raw, {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    RETURN_DOM_FRAGMENT: true,
  });
  for (const table of Array.from(fragment.querySelectorAll("table"))) {
    if (table.parentElement?.closest("table")) continue;
    const ownerDocument = table.ownerDocument ?? document;
    const wrapper = ownerDocument.createElement("div");
    wrapper.className = "markdown-table-wrap";
    table.replaceWith(wrapper);
    wrapper.appendChild(table);
  }
  const container = document.createElement("div");
  container.appendChild(fragment);
  return container.innerHTML;
}

/** Strip ANSI escape codes (color, cursor, etc.) from text. */
export function stripAnsi(text: string): string {
  // Matches CSI sequences, OSC sequences, and other common ANSI escapes.
  /* eslint-disable no-control-regex */
  return (
    text
      .replace(/\x1b\[[0-9;]*[a-zA-Z]|\x1b\][^\x07]*\x07|\x1b[()][AB012]|\x1b\[\??[0-9;]*[hl]/g, "")
      // Also strip the bracket-prefixed form that appears when ANSI is partially decoded
      .replace(/\[(\d+;)*\d*m/g, "")
  );
  /* eslint-enable no-control-regex */
}

/**
 * A segment of assistant message text, classified by type.
 * - 'text': The model's own reply content — show normally.
 * - 'intermediate': Tool context, terminal output, JSON data — show in collapsible panel.
 */
export interface MessageSegment {
  type: "text" | "intermediate";
  content: string;
}

/**
 * Segment assistant message text into "text" (model reply) and
 * "intermediate" (tool context) parts.
 *
 * Strategy: Use the 🔧 tool-call marker as the reliable anchor.
 * Find the last 🔧 marker, then scan forward past its associated
 * code fence and any trailing terminal output. Everything from the
 * start of the text up to that boundary → "intermediate".
 * Everything after → "text" (model reply).
 *
 * This avoids false positives: code fences in the model's own reply
 * are NOT treated as intermediate content.
 */
export function segmentMessageContent(rawText: string): MessageSegment[] {
  const text = stripAnsi(rawText).trim();
  if (!text) return [];

  // Find all 🔧 tool-call markers
  const toolMarkerRegex = /🔧\s?\*\*/g;
  let lastToolMarkerIdx = -1;
  let match: RegExpExecArray | null;
  while ((match = toolMarkerRegex.exec(text)) !== null) {
    lastToolMarkerIdx = match.index;
  }

  // No tool markers → return entire text as model reply
  if (lastToolMarkerIdx === -1) {
    return [{ type: "text", content: text }];
  }

  // From the last 🔧 marker, scan forward to find where tool output ends.
  // Skip past: the marker line, any code fences, and trailing terminal output.
  let scanPos = lastToolMarkerIdx;

  // Advance past the current line
  let nextNewline = text.indexOf("\n", scanPos);
  if (nextNewline === -1) nextNewline = text.length;
  scanPos = nextNewline + 1;

  // Skip code fences and terminal-looking output that follow the marker
  const lines = text.slice(scanPos).split("\n");
  let inFence = false;
  let consumed = 0;

  for (const line of lines) {
    const trimmed = line.trim();

    if (inFence) {
      consumed++;
      if (/^```/.test(trimmed)) inFence = false;
      continue;
    }

    if (/^```/.test(trimmed)) {
      inFence = true;
      consumed++;
      continue;
    }

    // Terminal output patterns (continue consuming)
    if (isTerminalOutput(trimmed)) {
      consumed++;
      continue;
    }

    // Empty line between tool output sections — keep consuming
    if (trimmed === "" && consumed > 0) {
      consumed++;
      continue;
    }

    // Non-terminal, non-fence, non-empty line → this is the start of model reply
    break;
  }

  // Calculate the boundary: everything before is intermediate
  const intermediateEnd = scanPos + lines.slice(0, consumed).join("\n").length;
  const intermediate = text.slice(0, intermediateEnd).trim();
  const reply = text.slice(intermediateEnd).trim();

  const segments: MessageSegment[] = [];
  if (intermediate) {
    segments.push({ type: "intermediate", content: intermediate });
  }
  if (reply) {
    segments.push({ type: "text", content: reply });
  }
  return segments;
}

/**
 * Check if a line looks like terminal/command output rather than prose.
 */
function isTerminalOutput(line: string): boolean {
  if (!line) return false;
  // PS prompt
  if (/^PS\s+[A-Z]:\\/i.test(line)) return true;
  // Directory listing headers
  if (/^Mode\s+.*LastWriteTime/i.test(line)) return true;
  if (/^----+\s+----/.test(line)) return true;
  // Shell prompt (C:\>)
  if (/^[A-Z]:\\.*>/.test(line)) return true;
  // Directory listing rows (e.g. "d---- 4/13/2026 ...")
  if (/^[a-z-]{4,}\s+\d+\/\d+\/\d+/.test(line)) return true;
  // ANSI residuals
  if (/\[\d+;\d*m|\[0m/.test(line)) return true;
  return false;
}

export function renderMarkdown(text: string): string {
  if (!text.trim()) return "";
  const prepared = escapeTableLinkPipes(text);
  let raw: string;
  try {
    raw = md.render(prepared);
  } catch {
    // Malformed markdown — return safely escaped text
    raw = `<p>${md.utils.escapeHtml(text)}</p>`;
  }
  return wrapSanitizedTables(raw);
}
