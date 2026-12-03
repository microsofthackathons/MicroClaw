import crypto from "node:crypto";

import type { WeixinInboundMediaOpts } from "../messaging/inbound.js";
import type { FileDecryptKeyInput, FileDecryptKeyRecord } from "../messaging/quote-store.js";
import { logger } from "../util/logger.js";
import { getMimeFromFilename } from "./mime.js";
import { resolveTextFileMime } from "./file-metadata.js";
import { aesEcbPaddedSize, decryptAesEcb } from "../cdn/aes-ecb.js";
import {
  CdnDownloadError,
  downloadAndDecryptBuffer,
  downloadCdnBytes,
  downloadPlainCdnBuffer,
  parseAesKey,
  parseHexAesKey,
} from "../cdn/pic-decrypt.js";
import { silkToWav } from "./silk-transcode.js";
import type { WeixinMessage } from "../api/types.js";
import { MessageItemType } from "../api/types.js";

const WEIXIN_MEDIA_MAX_BYTES = 100 * 1024 * 1024;
const HEX_32_RE = /^[0-9a-fA-F]{32}$/;

/** Scoped per-(account, conversation) cache used to recover from WeChat CDN file dedup key mismatch. */
export type FileDecryptKeyStore = {
  findFileDecryptKeys: (params: {
    accountId: string;
    conversationId: string;
    ciphertextSha256: string;
    fileMd5?: string;
  }) => FileDecryptKeyRecord[];
  recordFileDecryptKey: (input: FileDecryptKeyInput) => void;
  findManagedFileByMd5?: (params: {
    accountId: string;
    conversationId: string;
    fileMd5: string;
    expectedSize?: number;
  }) => Buffer | null;
};

/** Persist a buffer via the framework's unified media store. */
type SaveMediaFn = (
  buffer: Buffer,
  contentType?: string,
  subdir?: string,
  maxBytes?: number,
  originalFilename?: string,
) => Promise<{ path: string }>;

function normalizeHexMd5(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && HEX_32_RE.test(trimmed) ? trimmed.toLowerCase() : undefined;
}

function parseExpectedFileLength(value: string | undefined): number | undefined {
  const trimmed = value?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

type FileKeyCandidate = {
  key: Buffer;
  keyHex: string;
  source: "top-level-aeskey" | "media-aes-key" | "cached-ciphertext" | "cached-md5";
  cachedFileSize?: number;
};

function verifyDecryptedFileBuffer(params: {
  plaintext: Buffer;
  candidate: FileKeyCandidate;
  expectedMd5?: string;
  expectedLen?: number;
}): { ok: true; actualMd5?: string } | { ok: false; reason: string } {
  const { plaintext, candidate, expectedMd5, expectedLen } = params;
  const isFallback =
    candidate.source === "cached-ciphertext" || candidate.source === "cached-md5";

  if (expectedMd5) {
    const actualMd5 = crypto.createHash("md5").update(plaintext).digest("hex");
    if (actualMd5 !== expectedMd5) {
      return { ok: false, reason: "md5 mismatch" };
    }
    return { ok: true, actualMd5 };
  }

  if (expectedLen !== undefined && expectedLen > 0 && plaintext.length !== expectedLen) {
    return { ok: false, reason: `length mismatch (got=${plaintext.length} expected=${expectedLen})` };
  }

  if (isFallback) {
    // Without an expected MD5, only accept a fallback key matched by exact ciphertext digest
    // whose decrypted length matches the recorded plaintext size.
    if (
      candidate.source !== "cached-ciphertext" ||
      candidate.cachedFileSize === undefined ||
      plaintext.length !== candidate.cachedFileSize
    ) {
      return { ok: false, reason: "unverified fallback key without md5" };
    }
  }

  return { ok: true };
}

/**
 * Download and decrypt media from a single MessageItem.
 * Returns the populated WeixinInboundMediaOpts fields; empty object on unsupported type or failure.
 */
export async function downloadMediaFromItem(
  item: WeixinMessage["item_list"] extends (infer T)[] | undefined ? T : never,
  deps: {
    cdnBaseUrl: string;
    saveMedia: SaveMediaFn;
    /** OpenClaw media-store subdirectory; defaults to the transient inbound bucket. */
    mediaSubdir?: string;
    /** Authorized account ID (scopes FILE key cache reads/writes). */
    accountId?: string;
    /** Authorized conversation/sender ID (scopes FILE key cache reads/writes). */
    conversationId?: string;
    /** Optional scoped FILE decryption key cache (e.g. QuoteStore). */
    fileKeyStore?: FileDecryptKeyStore | null;
    log: (msg: string) => void;
    errLog: (msg: string) => void;
    label: string;
  },
): Promise<WeixinInboundMediaOpts> {
  const { cdnBaseUrl, saveMedia, log, errLog, label } = deps;
  const mediaSubdir = deps.mediaSubdir ?? "inbound";
  const result: WeixinInboundMediaOpts = {};

  if (item.type === MessageItemType.IMAGE) {
    const img = item.image_item;
    if (!img?.media?.encrypt_query_param && !img?.media?.full_url) return result;
    const aesKeyBase64 = img.aeskey
      ? Buffer.from(img.aeskey, "hex").toString("base64")
      : img.media.aes_key;
    logger.debug(
      `${label} image: encrypt_query_param=${(img.media.encrypt_query_param ?? "").slice(0, 40)}... hasAesKey=${Boolean(aesKeyBase64)} aeskeySource=${img.aeskey ? "image_item.aeskey" : "media.aes_key"} full_url=${Boolean(img.media.full_url)}`,
    );
    try {
      const buf = aesKeyBase64
        ? await downloadAndDecryptBuffer(
            img.media.encrypt_query_param ?? "",
            aesKeyBase64,
            cdnBaseUrl,
            `${label} image`,
            img.media.full_url,
          )
        : await downloadPlainCdnBuffer(
            img.media.encrypt_query_param ?? "",
            cdnBaseUrl,
            `${label} image-plain`,
            img.media.full_url,
          );
      const saved = await saveMedia(buf, undefined, mediaSubdir, WEIXIN_MEDIA_MAX_BYTES);
      result.decryptedPicPath = saved.path;
      logger.debug(`${label} image saved: ${saved.path}`);
    } catch (err) {
      logger.error(`${label} image download/decrypt failed: ${String(err)}`);
      errLog(`weixin ${label} image download/decrypt failed: ${String(err)}`);
    }
  } else if (item.type === MessageItemType.VOICE) {
    const voice = item.voice_item;
    if ((!voice?.media?.encrypt_query_param && !voice?.media?.full_url) || !voice?.media?.aes_key)
      return result;
    try {
      const silkBuf = await downloadAndDecryptBuffer(
        voice.media.encrypt_query_param ?? "",
        voice.media.aes_key,
        cdnBaseUrl,
        `${label} voice`,
        voice.media.full_url,
      );
      logger.debug(`${label} voice: decrypted ${silkBuf.length} bytes, attempting silk transcode`);
      const wavBuf = await silkToWav(silkBuf);
      if (wavBuf) {
        const saved = await saveMedia(wavBuf, "audio/wav", mediaSubdir, WEIXIN_MEDIA_MAX_BYTES);
        result.decryptedVoicePath = saved.path;
        result.voiceMediaType = "audio/wav";
        logger.debug(`${label} voice: saved WAV to ${saved.path}`);
      } else {
        const saved = await saveMedia(silkBuf, "audio/silk", mediaSubdir, WEIXIN_MEDIA_MAX_BYTES);
        result.decryptedVoicePath = saved.path;
        result.voiceMediaType = "audio/silk";
        logger.debug(`${label} voice: silk transcode unavailable, saved raw SILK to ${saved.path}`);
      }
    } catch (err) {
      logger.error(`${label} voice download/transcode failed: ${String(err)}`);
      errLog(`weixin ${label} voice download/transcode failed: ${String(err)}`);
    }
  } else if (item.type === MessageItemType.FILE) {
    const fileItem = item.file_item;
    if (!fileItem?.media?.encrypt_query_param && !fileItem?.media?.full_url) return result;
    const expectedMd5 = normalizeHexMd5(fileItem.md5);
    const expectedLen = parseExpectedFileLength(fileItem.len);
    const fileName = fileItem.file_name;
    let ciphertext: Buffer | null = null;
    let cachedKeysTried = 0;
    let lastError: unknown;
    let stage: "download" | "decrypt" | "save" = "download";

    try {
      ciphertext = await downloadCdnBytes(
        fileItem.media.encrypt_query_param ?? "",
        cdnBaseUrl,
        `${label} file`,
        fileItem.media.full_url,
      );
      stage = "decrypt";
      const ciphertextSha256 = crypto.createHash("sha256").update(ciphertext).digest("hex");
      const triedKeyHexes = new Set<string>();
      const primaryCandidates: FileKeyCandidate[] = [];
      const addCandidate = (list: FileKeyCandidate[], candidate: FileKeyCandidate) => {
        if (triedKeyHexes.has(candidate.keyHex)) return;
        triedKeyHexes.add(candidate.keyHex);
        list.push(candidate);
      };

      if (fileItem.aeskey) {
        const key = parseHexAesKey(fileItem.aeskey);
        if (key) {
          addCandidate(primaryCandidates, {
            key,
            keyHex: key.toString("hex"),
            source: "top-level-aeskey",
          });
        } else {
          lastError = new Error(`${label} file: invalid top-level aeskey`);
        }
      }
      if (fileItem.media.aes_key) {
        try {
          const key = parseAesKey(fileItem.media.aes_key, `${label} file`);
          addCandidate(primaryCandidates, {
            key,
            keyHex: key.toString("hex"),
            source: "media-aes-key",
          });
        } catch (err) {
          lastError = err;
        }
      }

      const tryCandidates = (
        candidates: FileKeyCandidate[],
      ): { buf: Buffer; winner: FileKeyCandidate; actualMd5?: string } | null => {
        for (const candidate of candidates) {
          try {
            const plaintext = decryptAesEcb(ciphertext!, candidate.key);
            const verified = verifyDecryptedFileBuffer({
              plaintext,
              candidate,
              expectedMd5,
              expectedLen,
            });
            if (!verified.ok) {
              lastError = new Error(`${label} file: ${verified.reason} (${candidate.source})`);
              continue;
            }
            return { buf: plaintext, winner: candidate, actualMd5: verified.actualMd5 };
          } catch (err) {
            lastError = err;
          }
        }
        return null;
      };

      let decrypted = tryCandidates(primaryCandidates);
      let recoveredBuf: Buffer | null = null;

      // Work around WeChat iLink CDN dedup returning a reused blob with a mismatched aes_key
      // (Tencent/openclaw-weixin#193) by trying previously verified keys for this exact
      // authorized (accountId, conversationId) scope.
      if (!decrypted && deps.fileKeyStore && deps.accountId && deps.conversationId) {
        const cachedCandidates: FileKeyCandidate[] = [];
        try {
          const cachedRows = deps.fileKeyStore.findFileDecryptKeys({
            accountId: deps.accountId,
            conversationId: deps.conversationId,
            ciphertextSha256,
            fileMd5: expectedMd5,
          });
          for (const row of cachedRows) {
            const key = parseHexAesKey(row.aesKeyHex);
            if (!key) continue;
            addCandidate(cachedCandidates, {
              key,
              keyHex: key.toString("hex"),
              source: row.matchedBy === "ciphertext" ? "cached-ciphertext" : "cached-md5",
              cachedFileSize: row.fileSize,
            });
          }
        } catch (err) {
          logger.warn(`${label} file: cached key lookup failed: ${String(err)}`);
        }
        cachedKeysTried = cachedCandidates.length;
        decrypted = tryCandidates(cachedCandidates);
        if (decrypted) {
          logger.info(
            `${label} file: recovered from WeChat CDN dedup key mismatch using ${decrypted.winner.source} file=${fileName ?? "(unnamed)"}`,
          );
        } else if (
          expectedMd5 &&
          deps.fileKeyStore.findManagedFileByMd5 &&
          ciphertext.length > 0 &&
          ciphertext.length % 16 === 0 &&
          (expectedLen === undefined || ciphertext.length === aesEcbPaddedSize(expectedLen))
        ) {
          try {
            const cachedBytes = deps.fileKeyStore.findManagedFileByMd5({
              accountId: deps.accountId,
              conversationId: deps.conversationId,
              fileMd5: expectedMd5,
              expectedSize: expectedLen,
            });
            if (cachedBytes && ciphertext.length === aesEcbPaddedSize(cachedBytes.length)) {
              recoveredBuf = cachedBytes;
              logger.info(
                `${label} file: recovered from WeChat CDN dedup key mismatch using verified cached file file=${fileName ?? "(unnamed)"} md5=${expectedMd5.slice(0, 8)}...`,
              );
            }
          } catch (err) {
            logger.warn(`${label} file: cached file md5 lookup failed: ${String(err)}`);
          }
        }
      }

      const buf = decrypted?.buf ?? recoveredBuf;
      if (!buf) {
        if (!primaryCandidates.length && cachedKeysTried === 0 && !lastError) {
          lastError = new Error(`${label} file: missing aes_key`);
        }
        throw lastError ?? new Error(`${label} file: decryption failed`);
      }

      if (decrypted && deps.fileKeyStore && deps.accountId && deps.conversationId) {
        try {
          const md5ToStore =
            expectedMd5 ??
            decrypted.actualMd5 ??
            crypto.createHash("md5").update(buf).digest("hex");
          deps.fileKeyStore.recordFileDecryptKey({
            accountId: deps.accountId,
            conversationId: deps.conversationId,
            ciphertextSha256,
            fileMd5: md5ToStore,
            fileSize: buf.length,
            aesKeyHex: decrypted.winner.keyHex,
          });
        } catch (err) {
          logger.warn(`${label} file: failed to cache decrypt key: ${String(err)}`);
        }
      }

      stage = "save";
      const mime = getMimeFromFilename(fileName ?? "file.bin");
      const saved = await saveMedia(
        buf,
        mime,
        mediaSubdir,
        WEIXIN_MEDIA_MAX_BYTES,
        fileName ?? undefined,
      );
      result.decryptedFilePath = saved.path;
      result.fileMediaType = resolveTextFileMime(buf, mime);
      result.fileName = fileName;
      result.fileSize = buf.length;
      logger.debug(`${label} file: saved to ${saved.path} mime=${mime}`);
    } catch (err) {
      const code =
        stage === "decrypt" && !(err instanceof CdnDownloadError)
          ? "decrypt_failed"
          : "download_failed";
      const diagnostic = `file=${fileName ?? "(unnamed)"} len=${fileItem.len ?? "none"} hasMd5=${Boolean(expectedMd5)} hasTopLevelAesKey=${Boolean(fileItem.aeskey)} ciphertextBytes=${ciphertext?.length ?? 0} cipherMod16=${ciphertext ? ciphertext.length % 16 : -1} cachedKeysTried=${cachedKeysTried}`;
      logger.error(`${label} file ${code}: ${diagnostic} err=${String(err)}`);
      errLog(`weixin ${label} file ${code}: ${diagnostic} err=${String(err)}`);
      if (fileName) result.fileName = fileName;
      result.fileDownloadFailure = {
        code,
        ...(fileName ? { fileName } : {}),
        message:
          code === "decrypt_failed"
            ? "WeChat CDN file decryption failed (key mismatch, commonly triggered when forwarding or resending a previously uploaded file)."
            : "WeChat file attachment download failed.",
      };
    }
  } else if (item.type === MessageItemType.VIDEO) {
    const videoItem = item.video_item;
    if (
      (!videoItem?.media?.encrypt_query_param && !videoItem?.media?.full_url) ||
      !videoItem?.media?.aes_key
    )
      return result;
    try {
      const buf = await downloadAndDecryptBuffer(
        videoItem.media.encrypt_query_param ?? "",
        videoItem.media.aes_key,
        cdnBaseUrl,
        `${label} video`,
        videoItem.media.full_url,
      );
      const saved = await saveMedia(buf, "video/mp4", mediaSubdir, WEIXIN_MEDIA_MAX_BYTES);
      result.decryptedVideoPath = saved.path;
      logger.debug(`${label} video: saved to ${saved.path}`);
    } catch (err) {
      logger.error(`${label} video download failed: ${String(err)}`);
      errLog(`weixin ${label} video download failed: ${String(err)}`);
    }
  }

  return result;
}
