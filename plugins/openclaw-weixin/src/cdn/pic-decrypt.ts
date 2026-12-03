import { decryptAesEcb } from "./aes-ecb.js";
import { buildCdnDownloadUrl, ENABLE_CDN_URL_FALLBACK } from "./cdn-url.js";
import { logger } from "../util/logger.js";

/** Error thrown when downloading raw bytes from Weixin CDN fails (network or non-2xx HTTP status). */
export class CdnDownloadError extends Error {
  readonly status?: number;
  constructor(message: string, options?: { status?: number; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "CdnDownloadError";
    this.status = options?.status;
  }
}

/**
 * Download raw bytes from the CDN (no decryption).
 */
async function fetchCdnBytes(url: string, label: string): Promise<Buffer> {
  let res: Response;
  try {
    res = await fetch(url);
  } catch (err) {
    const cause =
      (err as NodeJS.ErrnoException).cause ?? (err as NodeJS.ErrnoException).code ?? "(no cause)";
    logger.error(
      `${label}: fetch network error url=${url} err=${String(err)} cause=${String(cause)}`,
    );
    throw new CdnDownloadError(`${label}: fetch network error: ${String(err)}`, { cause: err });
  }
  logger.debug(`${label}: response status=${res.status} ok=${res.ok}`);
  if (!res.ok) {
    const body = await res.text().catch(() => "(unreadable)");
    const msg = `${label}: CDN download ${res.status} ${res.statusText} body=${body}`;
    logger.error(msg);
    throw new CdnDownloadError(msg, { status: res.status });
  }
  return Buffer.from(await res.arrayBuffer());
}

function resolveCdnDownloadUrl(
  encryptedQueryParam: string,
  cdnBaseUrl: string,
  label: string,
  fullUrl?: string,
): string {
  if (fullUrl) {
    return fullUrl;
  }
  if (ENABLE_CDN_URL_FALLBACK) {
    return buildCdnDownloadUrl(encryptedQueryParam, cdnBaseUrl);
  }
  throw new CdnDownloadError(`${label}: fullUrl is required (CDN URL fallback is disabled)`);
}

/**
 * Parse a 32-character hex string into a raw 16-byte AES-128 key.
 * Returns null if the input is not a valid 16-byte hex key.
 */
export function parseHexAesKey(hex: string): Buffer | null {
  const trimmed = hex.trim();
  if (!/^[0-9a-fA-F]{32}$/.test(trimmed)) return null;
  return Buffer.from(trimmed, "hex");
}

/**
 * Parse CDNMedia.aes_key into a raw 16-byte AES key.
 *
 * Two encodings are seen in the wild:
 *   - base64(raw 16 bytes)          → images (aes_key from media field)
 *   - base64(hex string of 16 bytes) → file / voice / video
 *
 * In the second case, base64-decoding yields 32 ASCII hex chars which must
 * then be parsed as hex to recover the actual 16-byte key.
 */
export function parseAesKey(aesKeyBase64: string, label: string): Buffer {
  const decoded = Buffer.from(aesKeyBase64, "base64");
  if (decoded.length === 16) {
    return decoded;
  }
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString("ascii"))) {
    // hex-encoded key: base64 → hex string → raw bytes
    return Buffer.from(decoded.toString("ascii"), "hex");
  }
  const msg = `${label}: aes_key must decode to 16 raw bytes or 32-char hex string, got ${decoded.length} bytes`;
  logger.error(msg);
  throw new Error(msg);
}

/**
 * Download raw bytes from the Weixin CDN without decrypting.
 */
export async function downloadCdnBytes(
  encryptedQueryParam: string,
  cdnBaseUrl: string,
  label: string,
  fullUrl?: string,
): Promise<Buffer> {
  const url = resolveCdnDownloadUrl(encryptedQueryParam, cdnBaseUrl, label, fullUrl);
  logger.debug(`${label}: fetching url=${url}`);
  return fetchCdnBytes(url, label);
}

/**
 * Download and AES-128-ECB decrypt a CDN media file. Returns plaintext Buffer.
 * aesKeyBase64: CDNMedia.aes_key JSON field (see parseAesKey for supported formats).
 */
export async function downloadAndDecryptBuffer(
  encryptedQueryParam: string,
  aesKeyBase64: string,
  cdnBaseUrl: string,
  label: string,
  fullUrl?: string,
): Promise<Buffer> {
  const key = parseAesKey(aesKeyBase64, label);
  const encrypted = await downloadCdnBytes(encryptedQueryParam, cdnBaseUrl, label, fullUrl);
  logger.debug(`${label}: downloaded ${encrypted.byteLength} bytes, decrypting`);
  const decrypted = decryptAesEcb(encrypted, key);
  logger.debug(`${label}: decrypted ${decrypted.length} bytes`);
  return decrypted;
}

/**
 * Download plain (unencrypted) bytes from the CDN. Returns the raw Buffer.
 */
export async function downloadPlainCdnBuffer(
  encryptedQueryParam: string,
  cdnBaseUrl: string,
  label: string,
  fullUrl?: string,
): Promise<Buffer> {
  return downloadCdnBytes(encryptedQueryParam, cdnBaseUrl, label, fullUrl);
}
