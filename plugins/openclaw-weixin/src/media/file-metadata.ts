import fs from "node:fs";
import { getMimeFromFilename } from "./mime.js";

const ENCODING_CHUNK_BYTES = 64 * 1024;
const MAX_ENCODING_SCAN_BYTES = 100 * 1024 * 1024;

/** Stream validation avoids both partial-character guesses and allocating another whole file. */
function resolveMimeFromChunks(chunks: Iterable<Uint8Array>, mime: string): string {
  const base = mime.split(";", 1)[0].trim().toLowerCase();
  if (!base.startsWith("text/") || /;\s*charset\s*=/i.test(mime)) return mime;
  const probes = ["utf-8", ...(base === "text/csv" ? ["gb18030"] : [])].map((encoding) => ({
    decoder: new TextDecoder(encoding, { fatal: true }),
    valid: true,
    header: "",
  }));
  let first = true;
  const decode = (bytes?: Uint8Array) => {
    for (const probe of probes) {
      if (!probe.valid) continue;
      try {
        const text = probe.decoder.decode(bytes, { stream: bytes !== undefined });
        if (probe.header.length < 2048) probe.header += text.slice(0, 2048 - probe.header.length);
      } catch {
        probe.valid = false;
      }
    }
  };
  for (const bytes of chunks) {
    if (first) {
      if (bytes[0] === 0xff && bytes[1] === 0xfe) return `${base}; charset=utf-16le`;
      if (bytes[0] === 0xfe && bytes[1] === 0xff) return `${base}; charset=utf-16be`;
      first = false;
    }
    decode(bytes);
    if (probes.every((probe) => !probe.valid)) return mime;
  }
  decode();
  if (probes[0].valid) return `${base}; charset=utf-8`;
  // GB18030 decodability alone is ambiguous. Require a recognizable Chinese billing header.
  const gb = probes[1];
  return gb?.valid && /支付宝|微信支付/.test(gb.header) && /交易|账单/.test(gb.header)
    ? `${base}; charset=gb18030`
    : mime;
}

export function resolveTextFileMime(bytes: Uint8Array, mime: string): string {
  if (bytes.length > MAX_ENCODING_SCAN_BYTES) return mime;
  function* chunks() {
    for (let offset = 0; offset < bytes.length; offset += ENCODING_CHUNK_BYTES) {
      yield bytes.subarray(offset, offset + ENCODING_CHUNK_BYTES);
    }
  }
  return resolveMimeFromChunks(chunks(), mime);
}

/** Upgrade metadata of a cached quote without rewriting its bytes or its stored message. */
export function readQuotedFileMetadata(filePath: string, mime: string | undefined, name?: string) {
  const contentType = mime ?? getMimeFromFilename(name ?? filePath);
  const file = fs.openSync(filePath, "r");
  try {
    const stat = fs.fstatSync(file);
    if (!stat.isFile()) throw new Error("Quoted attachment is not a file");
    if (
      stat.size > MAX_ENCODING_SCAN_BYTES ||
      !contentType.startsWith("text/") ||
      /;\s*charset\s*=/i.test(contentType)
    ) {
      return { contentType, sizeBytes: stat.size };
    }
    function* chunks() {
      const buffer = Buffer.alloc(ENCODING_CHUNK_BYTES);
      let offset = 0;
      while (offset < stat.size) {
        const count = fs.readSync(
          file,
          buffer,
          0,
          Math.min(buffer.length, stat.size - offset),
          offset,
        );
        if (!count) throw new Error("Quoted attachment changed while reading");
        offset += count;
        yield buffer.subarray(0, count);
      }
    }
    return { contentType: resolveMimeFromChunks(chunks(), contentType), sizeBytes: stat.size };
  } finally {
    fs.closeSync(file);
  }
}
