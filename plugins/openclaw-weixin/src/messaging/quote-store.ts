import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import type { OpenClawConfig } from "openclaw/plugin-sdk/core";

import { resolveStateDir } from "../storage/state-dir.js";
import { logger } from "../util/logger.js";

const DEFAULT_RETENTION_DAYS = 30;
const DEFAULT_MAX_MESSAGES_PER_ACCOUNT = 10_000;
const DEFAULT_MAX_FILE_KEYS_PER_ACCOUNT = 2_000;
const DEFAULT_MEDIA_RETENTION_DAYS = 7;
const DEFAULT_MAX_MEDIA_BYTES_PER_ACCOUNT = 256 * 1024 * 1024;
const DEFAULT_MAX_SINGLE_MEDIA_BYTES = 25 * 1024 * 1024;
const GC_WRITE_INTERVAL = 100;
const GC_TIMER_MS = 60 * 60 * 1000;
const QUOTE_MEDIA_SUBDIR = "inbound/openclaw-weixin-quotes";
const MAX_MD5_FILE_KEY_CANDIDATES = 8;
const MAX_MANAGED_MD5_FILE_CANDIDATES = 20;
const HEX_32_RE = /^[0-9a-fA-F]{32}$/;
const HEX_64_RE = /^[0-9a-fA-F]{64}$/;

type SqliteStatement = {
  run: (...params: unknown[]) => unknown;
  get: (...params: unknown[]) => unknown;
  all: (...params: unknown[]) => unknown[];
};

type SqliteDatabase = {
  exec: (sql: string) => void;
  prepare: (sql: string) => SqliteStatement;
  close: () => void;
};

type DatabaseSyncConstructor = new (filePath: string) => SqliteDatabase;

export type QuoteCachePolicy = {
  enabled: boolean;
  retentionMs: number;
  maxMessagesPerAccount: number;
  mediaRetentionMs: number;
  maxMediaBytesPerAccount: number;
  maxSingleMediaBytes: number;
};

export type QuoteMessageRecord = {
  accountId: string;
  conversationId: string;
  messageId: string;
  direction: "inbound" | "outbound";
  body: string;
  mediaPath?: string;
  mediaMime?: string;
  mediaName?: string;
  mediaSize?: number;
  createdAt: number;
};

export type QuoteMessageInput = Omit<QuoteMessageRecord, "mediaPath" | "mediaSize"> & {
  sourceMediaPath?: string;
};

export type FileDecryptKeyRecord = {
  aesKeyHex: string;
  matchedBy: "ciphertext" | "md5";
  fileSize: number;
  fileMd5: string;
};

export type FileDecryptKeyInput = {
  accountId: string;
  conversationId: string;
  ciphertextSha256: string;
  fileMd5?: string;
  fileSize: number;
  aesKeyHex: string;
  updatedAt?: number;
};

type QuoteCacheConfig = {
  enabled?: boolean;
  retentionDays?: number;
  maxMessagesPerAccount?: number;
  mediaRetentionDays?: number;
  maxMediaBytesPerAccount?: number;
  maxSingleMediaBytes?: number;
};

type WeixinChannelConfig = {
  quoteCache?: QuoteCacheConfig;
};

type StoredRow = {
  account_id: string;
  conversation_id: string;
  message_id: string;
  direction: "inbound" | "outbound";
  body: string;
  media_path: string | null;
  media_mime: string | null;
  media_name: string | null;
  media_size: number | null;
  created_at: number;
};

type MediaRow = {
  media_path: string;
  media_size: number;
  newest_at: number;
};

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function positiveInteger(value: unknown, fallback: number): number {
  return Math.max(1, Math.floor(positiveNumber(value, fallback)));
}

export function resolveQuoteCachePolicy(cfg: OpenClawConfig): QuoteCachePolicy {
  const section = cfg.channels?.["openclaw-weixin"] as WeixinChannelConfig | undefined;
  const quote = section?.quoteCache;
  return {
    enabled: quote?.enabled !== false,
    retentionMs: positiveNumber(quote?.retentionDays, DEFAULT_RETENTION_DAYS) * 24 * 60 * 60 * 1000,
    maxMessagesPerAccount: positiveInteger(
      quote?.maxMessagesPerAccount,
      DEFAULT_MAX_MESSAGES_PER_ACCOUNT,
    ),
    mediaRetentionMs:
      positiveNumber(quote?.mediaRetentionDays, DEFAULT_MEDIA_RETENTION_DAYS) * 24 * 60 * 60 * 1000,
    maxMediaBytesPerAccount: positiveInteger(
      quote?.maxMediaBytesPerAccount,
      DEFAULT_MAX_MEDIA_BYTES_PER_ACCOUNT,
    ),
    maxSingleMediaBytes: positiveInteger(
      quote?.maxSingleMediaBytes,
      DEFAULT_MAX_SINGLE_MEDIA_BYTES,
    ),
  };
}

function safePathSegment(raw: string): string {
  const safe = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "_")
    .replace(/\.\.+/g, "_");
  return safe && safe !== "." && safe !== ".." ? safe : "default";
}

function accountMediaDirName(accountId: string): string {
  const readable = safePathSegment(accountId).slice(0, 48);
  const digest = crypto.createHash("sha256").update(accountId, "utf8").digest("hex").slice(0, 16);
  return `${readable}-${digest}`;
}

/** OpenClaw media-store subdirectory owned and garbage-collected by this plugin. */
export function resolveQuoteMediaSubdir(accountId: string): string {
  return path.posix.join(QUOTE_MEDIA_SUBDIR, accountMediaDirName(accountId));
}

function resolveQuoteMediaRoot(): string {
  return path.join(resolveStateDir(), "media", ...QUOTE_MEDIA_SUBDIR.split("/"));
}

function asStoredRow(value: unknown): StoredRow | null {
  if (!value || typeof value !== "object") return null;
  return value as StoredRow;
}

export class QuoteStore {
  private readonly db: SqliteDatabase;
  private readonly rootDir: string;
  private readonly mediaRoot: string;
  private policy: QuoteCachePolicy;
  private writesSinceGc = 0;
  private gcRunning = false;
  private gcRequested = false;
  private gcScheduled = false;
  private closed = false;
  private readonly gcTimer: ReturnType<typeof setInterval>;

  private constructor(
    db: SqliteDatabase,
    rootDir: string,
    mediaRoot: string,
    policy: QuoteCachePolicy,
  ) {
    this.db = db;
    this.rootDir = rootDir;
    this.mediaRoot = mediaRoot;
    this.policy = policy;
    this.initializeSchema();
    this.migrateLegacyMedia();
    this.gcTimer = setInterval(() => this.requestGc(), GC_TIMER_MS);
    this.gcTimer.unref();
    this.runGc();
  }

  static async open(params: {
    policy: QuoteCachePolicy;
    rootDir?: string;
    mediaRoot?: string;
  }): Promise<QuoteStore | null> {
    if (!params.policy.enabled) return null;
    try {
      const sqlite = (await import("node:sqlite")) as unknown as {
        DatabaseSync: DatabaseSyncConstructor;
      };
      const rootDir = params.rootDir ?? path.join(resolveStateDir(), "openclaw-weixin");
      const mediaRoot = params.mediaRoot ?? resolveQuoteMediaRoot();
      fs.mkdirSync(rootDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(mediaRoot, { recursive: true, mode: 0o700 });
      try {
        fs.chmodSync(rootDir, 0o700);
      } catch {
        // best-effort on filesystems without POSIX permissions
      }
      const dbPath = path.join(rootDir, "ref-messages.sqlite");
      const db = new sqlite.DatabaseSync(dbPath);
      try {
        fs.chmodSync(dbPath, 0o600);
      } catch {
        // best-effort
      }
      return new QuoteStore(db, rootDir, mediaRoot, params.policy);
    } catch (err) {
      logger.warn(
        `quote cache disabled: node:sqlite is unavailable or the database could not be opened: ${String(err)}`,
      );
      return null;
    }
  }

  updatePolicy(policy: QuoteCachePolicy): void {
    this.policy = policy;
    this.requestGc();
  }

  private initializeSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS quote_messages (
        account_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        direction TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        media_path TEXT,
        media_mime TEXT,
        media_name TEXT,
        media_size INTEGER,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, conversation_id, message_id)
      );
      CREATE INDEX IF NOT EXISTS quote_messages_account_created
        ON quote_messages (account_id, created_at);
      CREATE INDEX IF NOT EXISTS quote_messages_media_path
        ON quote_messages (media_path);
      CREATE TABLE IF NOT EXISTS file_decrypt_keys (
        account_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        ciphertext_sha256 TEXT NOT NULL,
        file_md5 TEXT NOT NULL DEFAULT '',
        file_size INTEGER NOT NULL,
        aes_key_hex TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, conversation_id, ciphertext_sha256)
      );
      CREATE INDEX IF NOT EXISTS file_decrypt_keys_md5
        ON file_decrypt_keys (account_id, conversation_id, file_md5, updated_at DESC);
      CREATE INDEX IF NOT EXISTS file_decrypt_keys_account_updated
        ON file_decrypt_keys (account_id, updated_at);
    `);
  }

  /** Move media written by pre-managed-root builds without duplicating file contents. */
  private migrateLegacyMedia(): void {
    const legacyRoots = [
      path.join(this.rootDir, "ref-media"),
      // A short-lived local build accidentally omitted the media/ segment.
      path.join(path.dirname(this.rootDir), ...QUOTE_MEDIA_SUBDIR.split("/")),
    ];
    for (const legacyRoot of new Set(legacyRoots)) {
      this.migrateLegacyMediaRoot(legacyRoot);
    }
  }

  private migrateLegacyMediaRoot(legacyRoot: string): void {
    if (path.resolve(legacyRoot) === path.resolve(this.mediaRoot) || !fs.existsSync(legacyRoot)) {
      return;
    }
    const rows = this.db
      .prepare(`
        SELECT account_id, media_path
        FROM quote_messages
        WHERE media_path IS NOT NULL
      `)
      .all() as Array<{ account_id: string; media_path: string }>;
    const canonicalLegacyRoot = fs.realpathSync(legacyRoot);
    const migrated = new Map<string, string>();
    for (const row of rows) {
      if (migrated.has(row.media_path)) continue;
      if (!fs.existsSync(row.media_path)) continue;
      const canonicalLegacyPath = fs.realpathSync(row.media_path);
      const relative = path.relative(canonicalLegacyRoot, canonicalLegacyPath);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) continue;
      const destinationDir = path.join(this.mediaRoot, accountMediaDirName(row.account_id));
      const destination = path.join(destinationDir, path.basename(row.media_path));
      try {
        fs.mkdirSync(destinationDir, { recursive: true, mode: 0o700 });
        if (!fs.existsSync(destination)) {
          try {
            fs.renameSync(row.media_path, destination);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
            fs.copyFileSync(row.media_path, destination, fs.constants.COPYFILE_EXCL);
            fs.unlinkSync(row.media_path);
          }
        } else {
          fs.unlinkSync(row.media_path);
        }
        migrated.set(row.media_path, destination);
      } catch (err) {
        logger.warn(`quote cache: failed to migrate media path=${row.media_path}: ${String(err)}`);
      }
    }
    for (const [legacyPath, managedPath] of migrated) {
      this.db
        .prepare("UPDATE quote_messages SET media_path = ? WHERE media_path = ?")
        .run(managedPath, legacyPath);
    }
  }

  find(accountId: string, conversationId: string, messageId: string): QuoteMessageRecord | null {
    if (this.closed || !messageId) return null;
    const row = asStoredRow(
      this.db
        .prepare(`
          SELECT account_id, conversation_id, message_id, direction, body,
                 media_path, media_mime, media_name, media_size, created_at
          FROM quote_messages
          WHERE account_id = ? AND conversation_id = ? AND message_id = ?
        `)
        .get(accountId, conversationId, messageId),
    );
    if (!row) return null;
    if (Date.now() - row.created_at > this.policy.retentionMs) {
      this.deleteMessage(accountId, conversationId, messageId);
      return null;
    }
    return {
      accountId: row.account_id,
      conversationId: row.conversation_id,
      messageId: row.message_id,
      direction: row.direction,
      body: row.body,
      ...(row.media_path ? { mediaPath: row.media_path } : {}),
      ...(row.media_mime ? { mediaMime: row.media_mime } : {}),
      ...(row.media_name ? { mediaName: row.media_name } : {}),
      ...(typeof row.media_size === "number" ? { mediaSize: row.media_size } : {}),
      createdAt: row.created_at,
    };
  }

  async put(input: QuoteMessageInput): Promise<void> {
    if (this.closed || !input.messageId || (!input.body && !input.sourceMediaPath)) return;
    const media = input.sourceMediaPath
      ? await this.registerManagedMedia(input.accountId, input.sourceMediaPath, input.mediaMime)
      : null;
    this.db
      .prepare(`
        INSERT INTO quote_messages (
          account_id, conversation_id, message_id, direction, body,
          media_path, media_mime, media_name, media_size, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, conversation_id, message_id) DO UPDATE SET
          direction = excluded.direction,
          body = excluded.body,
          media_path = COALESCE(excluded.media_path, quote_messages.media_path),
          media_mime = COALESCE(excluded.media_mime, quote_messages.media_mime),
          media_name = COALESCE(excluded.media_name, quote_messages.media_name),
          media_size = COALESCE(excluded.media_size, quote_messages.media_size),
          created_at = excluded.created_at
      `)
      .run(
        input.accountId,
        input.conversationId,
        input.messageId,
        input.direction,
        input.body,
        media?.path ?? null,
        input.mediaMime ?? media?.mime ?? null,
        input.mediaName ?? media?.name ?? null,
        media?.size ?? null,
        Number.isFinite(input.createdAt) && input.createdAt > 0 ? input.createdAt : Date.now(),
      );

    this.writesSinceGc += 1;
    if (media) {
      this.enforceMediaBudget(input.accountId);
    }
    if (this.writesSinceGc >= GC_WRITE_INTERVAL) {
      this.writesSinceGc = 0;
      this.requestGc();
    }
  }

  recordFileDecryptKey(input: FileDecryptKeyInput): void {
    if (
      this.closed ||
      !input.accountId ||
      !input.conversationId ||
      !HEX_64_RE.test(input.ciphertextSha256) ||
      !HEX_32_RE.test(input.aesKeyHex) ||
      !Number.isSafeInteger(input.fileSize) ||
      input.fileSize < 0
    ) {
      return;
    }
    const ciphertextSha256 = input.ciphertextSha256.toLowerCase();
    const aesKeyHex = input.aesKeyHex.toLowerCase();
    const fileMd5 = input.fileMd5 && HEX_32_RE.test(input.fileMd5) ? input.fileMd5.toLowerCase() : "";
    const updatedAt =
      typeof input.updatedAt === "number" &&
      Number.isFinite(input.updatedAt) &&
      input.updatedAt > 0
        ? Math.floor(input.updatedAt)
        : Date.now();
    this.db
      .prepare(`
        INSERT INTO file_decrypt_keys (
          account_id, conversation_id, ciphertext_sha256, file_md5, file_size, aes_key_hex, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, conversation_id, ciphertext_sha256) DO UPDATE SET
          file_md5 = CASE WHEN excluded.file_md5 != '' THEN excluded.file_md5 ELSE file_decrypt_keys.file_md5 END,
          file_size = excluded.file_size,
          aes_key_hex = excluded.aes_key_hex,
          updated_at = excluded.updated_at
      `)
      .run(
        input.accountId,
        input.conversationId,
        ciphertextSha256,
        fileMd5,
        input.fileSize,
        aesKeyHex,
        updatedAt,
      );
    this.writesSinceGc += 1;
    if (this.writesSinceGc >= GC_WRITE_INTERVAL) {
      this.writesSinceGc = 0;
      this.requestGc();
    }
  }

  findFileDecryptKeys(params: {
    accountId: string;
    conversationId: string;
    ciphertextSha256: string;
    fileMd5?: string;
  }): FileDecryptKeyRecord[] {
    if (this.closed || !params.accountId || !params.conversationId) return [];
    const results: FileDecryptKeyRecord[] = [];
    const seenKeys = new Set<string>();
    const addRow = (
      row: { aes_key_hex?: unknown; file_size?: unknown; file_md5?: unknown } | undefined,
      matchedBy: "ciphertext" | "md5",
    ) => {
      if (
        !row ||
        typeof row.aes_key_hex !== "string" ||
        !HEX_32_RE.test(row.aes_key_hex) ||
        typeof row.file_size !== "number" ||
        !Number.isSafeInteger(row.file_size) ||
        row.file_size < 0
      ) {
        return;
      }
      const aesKeyHex = row.aes_key_hex.toLowerCase();
      if (seenKeys.has(aesKeyHex)) return;
      seenKeys.add(aesKeyHex);
      results.push({
        aesKeyHex,
        matchedBy,
        fileSize: row.file_size,
        fileMd5: typeof row.file_md5 === "string" ? row.file_md5.toLowerCase() : "",
      });
    };

    if (HEX_64_RE.test(params.ciphertextSha256)) {
      const exact = this.db
        .prepare(`
          SELECT aes_key_hex, file_size, file_md5
          FROM file_decrypt_keys
          WHERE account_id = ? AND conversation_id = ? AND ciphertext_sha256 = ?
          LIMIT 1
        `)
        .get(params.accountId, params.conversationId, params.ciphertextSha256.toLowerCase()) as
        | { aes_key_hex?: unknown; file_size?: unknown; file_md5?: unknown }
        | undefined;
      addRow(exact, "ciphertext");
    }

    if (params.fileMd5 && HEX_32_RE.test(params.fileMd5)) {
      const rows = this.db
        .prepare(`
          SELECT aes_key_hex, file_size, file_md5
          FROM file_decrypt_keys
          WHERE account_id = ? AND conversation_id = ? AND file_md5 = ?
          ORDER BY updated_at DESC, rowid DESC
          LIMIT ?
        `)
        .all(
          params.accountId,
          params.conversationId,
          params.fileMd5.toLowerCase(),
          MAX_MD5_FILE_KEY_CANDIDATES,
        ) as Array<{ aes_key_hex?: unknown; file_size?: unknown; file_md5?: unknown }>;
      for (const row of rows) {
        addRow(row, "md5");
      }
    }

    return results;
  }

  /**
   * Locate a previously stored managed file in the same (accountId, conversationId) whose exact MD5
   * matches `fileMd5`. Used only as a verified fallback when WeChat CDN dedup sends an unworkable
   * AES key for a file that was saved before `file_decrypt_keys` existed.
   */
  findManagedFileByMd5(params: {
    accountId: string;
    conversationId: string;
    fileMd5: string;
    expectedSize?: number;
  }): Buffer | null {
    if (
      this.closed ||
      !params.accountId ||
      !params.conversationId ||
      !HEX_32_RE.test(params.fileMd5)
    ) {
      return null;
    }
    const targetMd5 = params.fileMd5.toLowerCase();
    const expectedSize =
      typeof params.expectedSize === "number" &&
      Number.isSafeInteger(params.expectedSize) &&
      params.expectedSize >= 0
        ? params.expectedSize
        : undefined;
    const rows = (
      expectedSize !== undefined
        ? this.db
            .prepare(`
              SELECT DISTINCT media_path
              FROM quote_messages
              WHERE account_id = ? AND conversation_id = ? AND media_path IS NOT NULL
                AND (media_size = ? OR media_size IS NULL)
              ORDER BY created_at DESC, rowid DESC
              LIMIT ?
            `)
            .all(
              params.accountId,
              params.conversationId,
              expectedSize,
              MAX_MANAGED_MD5_FILE_CANDIDATES,
            )
        : this.db
            .prepare(`
              SELECT DISTINCT media_path
              FROM quote_messages
              WHERE account_id = ? AND conversation_id = ? AND media_path IS NOT NULL
              ORDER BY created_at DESC, rowid DESC
              LIMIT ?
            `)
            .all(params.accountId, params.conversationId, MAX_MANAGED_MD5_FILE_CANDIDATES)
    ) as Array<{ media_path?: unknown }>;

    const accountDir = path.join(this.mediaRoot, accountMediaDirName(params.accountId));
    let canonicalRoot: string;
    try {
      canonicalRoot = fs.realpathSync(accountDir);
    } catch {
      return null;
    }

    for (const row of rows) {
      if (typeof row.media_path !== "string" || !row.media_path) continue;
      try {
        const lstat = fs.lstatSync(row.media_path);
        if (!lstat.isFile() || lstat.isSymbolicLink() || lstat.size > this.policy.maxSingleMediaBytes) {
          continue;
        }
        if (expectedSize !== undefined && lstat.size !== expectedSize) continue;
        const canonicalPath = fs.realpathSync(row.media_path);
        const relative = path.relative(canonicalRoot, canonicalPath);
        if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) continue;
        const bytes = fs.readFileSync(canonicalPath);
        if (expectedSize !== undefined && bytes.length !== expectedSize) continue;
        const actualMd5 = crypto.createHash("md5").update(bytes).digest("hex");
        if (actualMd5 === targetMd5) return bytes;
      } catch {
        // Ignore missing/unreadable candidate and continue checking others.
      }
    }
    return null;
  }

  deleteAccount(accountId: string): void {
    if (this.closed) return;
    this.db.prepare("DELETE FROM quote_messages WHERE account_id = ?").run(accountId);
    this.db.prepare("DELETE FROM file_decrypt_keys WHERE account_id = ?").run(accountId);
    const accountMediaDir = path.join(this.mediaRoot, accountMediaDirName(accountId));
    try {
      fs.rmSync(accountMediaDir, { recursive: true, force: true });
    } catch (err) {
      logger.warn(`quote cache: failed to remove media for account=${accountId}: ${String(err)}`);
    }
  }

  private deleteMessage(accountId: string, conversationId: string, messageId: string): void {
    const existing = this.findMediaPath(accountId, conversationId, messageId);
    this.db
      .prepare(
        "DELETE FROM quote_messages WHERE account_id = ? AND conversation_id = ? AND message_id = ?",
      )
      .run(accountId, conversationId, messageId);
    if (existing) this.removeMediaIfOrphaned(existing);
  }

  private findMediaPath(
    accountId: string,
    conversationId: string,
    messageId: string,
  ): string | null {
    const row = this.db
      .prepare(
        "SELECT media_path FROM quote_messages WHERE account_id = ? AND conversation_id = ? AND message_id = ?",
      )
      .get(accountId, conversationId, messageId) as { media_path?: unknown } | undefined;
    return typeof row?.media_path === "string" ? row.media_path : null;
  }

  private async registerManagedMedia(
    accountId: string,
    sourcePath: string,
    mime?: string,
  ): Promise<{ path: string; mime?: string; name: string; size: number } | null> {
    try {
      const accountDir = path.join(this.mediaRoot, accountMediaDirName(accountId));
      const canonicalRoot = await fs.promises
        .realpath(accountDir)
        .catch(() => path.resolve(accountDir));
      const canonicalSource = await fs.promises.realpath(sourcePath);
      const relative = path.relative(canonicalRoot, canonicalSource);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
        logger.warn(`quote cache: refusing unmanaged media path=${sourcePath}`);
        return null;
      }
      const stat = await fs.promises.stat(canonicalSource);
      if (!stat.isFile() || stat.size > this.policy.maxSingleMediaBytes) return null;
      return {
        path: path.resolve(sourcePath),
        ...(mime ? { mime } : {}),
        name: path.basename(canonicalSource),
        size: stat.size,
      };
    } catch (err) {
      logger.warn(`quote cache: failed to register media path=${sourcePath}: ${String(err)}`);
      return null;
    }
  }

  private requestGc(): void {
    if (this.closed) return;
    if (this.gcRunning) {
      this.gcRequested = true;
      return;
    }
    if (this.gcScheduled) return;
    this.gcScheduled = true;
    queueMicrotask(() => {
      this.gcScheduled = false;
      this.runGc();
    });
  }

  runGc(now = Date.now()): void {
    if (this.closed || this.gcRunning) {
      this.gcRequested = true;
      return;
    }
    this.gcRunning = true;
    try {
      const messageCutoff = now - this.policy.retentionMs;
      this.db.prepare("DELETE FROM quote_messages WHERE created_at < ?").run(messageCutoff);
      this.db.prepare("DELETE FROM file_decrypt_keys WHERE updated_at < ?").run(messageCutoff);

      const accounts = this.db
        .prepare("SELECT DISTINCT account_id FROM quote_messages")
        .all() as Array<{ account_id: string }>;
      for (const { account_id: accountId } of accounts) {
        this.db
          .prepare(`
            DELETE FROM quote_messages
            WHERE rowid IN (
              SELECT rowid FROM quote_messages
              WHERE account_id = ?
              ORDER BY created_at DESC, rowid DESC
              LIMIT -1 OFFSET ?
            )
          `)
          .run(accountId, this.policy.maxMessagesPerAccount);
        this.expireOldMedia(accountId, now - this.policy.mediaRetentionMs);
        this.enforceMediaBudget(accountId);
      }
      const keyAccounts = this.db
        .prepare("SELECT DISTINCT account_id FROM file_decrypt_keys")
        .all() as Array<{ account_id: string }>;
      const maxKeysPerAccount = Math.min(
        this.policy.maxMessagesPerAccount,
        DEFAULT_MAX_FILE_KEYS_PER_ACCOUNT,
      );
      for (const { account_id: accountId } of keyAccounts) {
        this.db
          .prepare(`
            DELETE FROM file_decrypt_keys
            WHERE rowid IN (
              SELECT rowid FROM file_decrypt_keys
              WHERE account_id = ?
              ORDER BY updated_at DESC, rowid DESC
              LIMIT -1 OFFSET ?
            )
          `)
          .run(accountId, maxKeysPerAccount);
      }
      this.pruneOrphanMediaFiles();
    } catch (err) {
      logger.warn(`quote cache GC failed: ${String(err)}`);
    } finally {
      this.gcRunning = false;
      if (this.gcRequested) {
        this.gcRequested = false;
        this.requestGc();
      }
    }
  }

  private listMedia(accountId: string): MediaRow[] {
    return this.db
      .prepare(`
        SELECT media_path, MAX(COALESCE(media_size, 0)) AS media_size,
               MAX(created_at) AS newest_at
        FROM quote_messages
        WHERE account_id = ? AND media_path IS NOT NULL
        GROUP BY media_path
        ORDER BY newest_at ASC
      `)
      .all(accountId) as MediaRow[];
  }

  private expireOldMedia(accountId: string, cutoff: number): void {
    for (const media of this.listMedia(accountId)) {
      if (media.newest_at >= cutoff) continue;
      this.detachMedia(media.media_path);
    }
  }

  private enforceMediaBudget(accountId: string): void {
    const rows = this.listMedia(accountId);
    let total = rows.reduce((sum, row) => sum + Math.max(0, row.media_size), 0);
    for (const row of rows) {
      if (total <= this.policy.maxMediaBytesPerAccount) break;
      this.detachMedia(row.media_path);
      total -= Math.max(0, row.media_size);
    }
  }

  private detachMedia(mediaPath: string): void {
    this.db
      .prepare("UPDATE quote_messages SET media_path = NULL WHERE media_path = ?")
      .run(mediaPath);
    this.removeMediaIfOrphaned(mediaPath);
  }

  private removeMediaIfOrphaned(mediaPath: string): void {
    const row = this.db
      .prepare("SELECT 1 AS found FROM quote_messages WHERE media_path = ? LIMIT 1")
      .get(mediaPath) as { found?: number } | undefined;
    if (row?.found) return;
    try {
      fs.unlinkSync(mediaPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        logger.warn(`quote cache: failed to remove media path=${mediaPath}: ${String(err)}`);
      }
    }
  }

  private pruneOrphanMediaFiles(): void {
    if (!fs.existsSync(this.mediaRoot)) return;
    const known = new Set(
      (
        this.db
          .prepare("SELECT DISTINCT media_path FROM quote_messages WHERE media_path IS NOT NULL")
          .all() as Array<{ media_path: string }>
      ).map((row) => row.media_path),
    );
    const visit = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) visit(fullPath);
        else if (entry.isFile() && !known.has(fullPath)) {
          try {
            fs.unlinkSync(fullPath);
          } catch {
            // retry during the next GC pass
          }
        }
      }
    };
    visit(this.mediaRoot);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.gcTimer);
    this.db.close();
  }
}

let activeStore: QuoteStore | null = null;
let initialization: Promise<QuoteStore | null> | null = null;
const activeAccounts = new Set<string>();

export async function initializeQuoteStore(
  cfg: OpenClawConfig,
  accountId?: string,
): Promise<QuoteStore | null> {
  if (accountId) activeAccounts.add(accountId);
  const policy = resolveQuoteCachePolicy(cfg);
  if (!policy.enabled) {
    activeStore?.close();
    activeStore = null;
    initialization = null;
    return null;
  }
  if (activeStore) {
    activeStore.updatePolicy(policy);
    return activeStore;
  }
  if (!initialization) {
    initialization = QuoteStore.open({ policy }).then((store) => {
      activeStore = store;
      return store;
    });
  }
  return initialization;
}

export function getQuoteStore(): QuoteStore | null {
  return activeStore;
}

export function getActiveQuoteMediaSubdir(accountId: string): string | undefined {
  return activeStore ? resolveQuoteMediaSubdir(accountId) : undefined;
}

export function closeQuoteStore(): void {
  activeStore?.close();
  activeStore = null;
  initialization = null;
  activeAccounts.clear();
}

export function deleteQuoteCacheForAccount(accountId: string): void {
  if (activeStore) {
    activeStore.deleteAccount(accountId);
    return;
  }

  const rootDir = path.join(resolveStateDir(), "openclaw-weixin");
  const mediaRoot = resolveQuoteMediaRoot();
  const dbPath = path.join(rootDir, "ref-messages.sqlite");
  if (!fs.existsSync(dbPath)) return;
  try {
    const require = createRequire(import.meta.url);
    const sqlite = require("node:sqlite") as { DatabaseSync: DatabaseSyncConstructor };
    const db = new sqlite.DatabaseSync(dbPath);
    db.prepare("DELETE FROM quote_messages WHERE account_id = ?").run(accountId);
    const hasFileKeysTable = db
      .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'file_decrypt_keys'")
      .get() as { found?: number } | undefined;
    if (hasFileKeysTable?.found) {
      db.prepare("DELETE FROM file_decrypt_keys WHERE account_id = ?").run(accountId);
    }
    db.close();
    fs.rmSync(path.join(mediaRoot, accountMediaDirName(accountId)), {
      recursive: true,
      force: true,
    });
    fs.rmSync(path.join(rootDir, "ref-media", accountMediaDirName(accountId)), {
      recursive: true,
      force: true,
    });
  } catch (err) {
    logger.warn(`quote cache: failed to delete account=${accountId}: ${String(err)}`);
  }
}

export function deactivateQuoteStoreAccount(accountId: string): void {
  activeAccounts.delete(accountId);
  if (activeAccounts.size === 0) closeQuoteStore();
}
