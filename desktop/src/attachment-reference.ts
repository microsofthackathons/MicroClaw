/** Syntax shared by presentation and the main-process resolver. This is not authorization. */
export function decodeInboundMediaReference(reference: string): string[] | null {
  if (!/^media:\/\/inbound\//i.test(reference)) return null;
  try {
    const parts = reference.slice("media://inbound/".length).split("/").map(decodeURIComponent);
    return parts.length && parts.every(isAttachmentPathSegment) ? parts : null;
  } catch {
    return null;
  }
}

export function isAttachmentPathSegment(segment: string): boolean {
  return (
    Boolean(segment) &&
    segment !== "." &&
    segment !== ".." &&
    !/[\\/:*?"<>|]/.test(segment) &&
    ![...segment].some((char) => char.charCodeAt(0) < 32) &&
    !/[. ]$/.test(segment)
  );
}

export function isStagedAttachmentPath(parts: string[]): boolean {
  return (
    parts.length === 2 &&
    /^openclaw-staged-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(parts[0]) &&
    parts[1].startsWith("input-") &&
    parts.every(isAttachmentPathSegment)
  );
}

export function isManagedAttachmentReference(reference: unknown): reference is string {
  if (typeof reference !== "string") return false;
  if (/^media:\/\//i.test(reference)) return decodeInboundMediaReference(reference) !== null;
  if (!/^(?:[a-z]:[\\/]|\/)/i.test(reference)) return false;
  const normalized = reference.replace(/\\/g, "/");
  const marker = "/media/inbound/";
  const offset = normalized.toLowerCase().lastIndexOf(marker);
  if (offset < 0) return false;
  const parts = normalized.slice(offset + marker.length).split("/");
  return parts.every(isAttachmentPathSegment);
}
