/** Called only when the message has persisted attachment evidence. Never changes stored history. */
export function sanitizeUserAttachmentText(text: string): string {
  const withoutFiles = text
    .replace(/^(?:\[media attached:[^\r\n]*\]\r?\n?)+/i, "")
    // Generated file blocks start on a line and carry a name. Literal inline XML stays visible.
    .replace(/(^|\n)<file\b(?=[^>]*\bname\s*=)[^>]*>[\s\S]*?<\/file>/gi, "$1");
  // chat.history can truncate inside a file block. Require the upstream provenance marker,
  // so an unclosed user-authored tag is not mistaken for an attachment payload.
  const cleaned = withoutFiles
    .replace(
      /(^|\n)<file\b(?=[^>]*\bname\s*=)[^>]*>\s*(?:\[[^\]]*\]\s*)?<<<EXTERNAL_UNTRUSTED_CONTENT\b[\s\S]*$/i,
      "$1",
    )
    .trim();
  return cleaned === "[文件]" ? "" : cleaned;
}
