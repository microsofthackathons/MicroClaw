import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createCipheriv } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  prepareWeixinPluginResource,
  WEIXIN_RUNTIME_MANIFEST_CONTRACT,
  WEIXIN_VENDOR_ARCHIVE_NAME,
  WEIXIN_VENDOR_ARCHIVE_SHA256,
} from "./prepare-weixin-plugin-resource.mjs";
import { stageWeixinRuntime } from "./stage-weixin-runtime.mjs";

const sourceDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "plugins",
  "openclaw-weixin",
);
const retiredSdkPaths = new Set([
  "infra-runtime",
  "config-runtime",
  "channel-runtime",
  "command-auth",
]);
const supportedSdkPaths = new Set([
  "plugin-entry",
  "channel-config-schema",
  "account-id",
  "temp-path",
  "channel-ingress-runtime",
  "command-auth-native",
  "config-mutation",
  "file-lock",
  "cli-state-owner",
  "process-runtime",
  "hook-runtime",
  "plugin-runtime",
  "channel-outbound",
  "reply-runtime",
]);
let tempDir;
let stageDir;
let compiledCount;
let nativeRuntime;
const previousStateDir = process.env.OPENCLAW_STATE_DIR;
const gbkBill = Buffer.from(
  "d6a7b8b6b1a6bdbbd2d7c3f7cfb80ac9ccc6b72cbdf0b6ee0ab2e2cad42c31322e30300a",
  "hex",
);

test("attachment encoding preserves UTF encodings and recognizes GBK bills without guessing other CSVs", async () => {
  const { resolveTextFileMime } = await stagedImport("dist/src/media/file-metadata.js");
  assert.equal(resolveTextFileMime(gbkBill, "text/csv"), "text/csv; charset=gb18030");
  assert.equal(
    resolveTextFileMime(Buffer.from("商品,金额\n测试,12\n"), "text/csv"),
    "text/csv; charset=utf-8",
  );
  assert.equal(
    resolveTextFileMime(
      Buffer.concat([Buffer.from([255, 254]), Buffer.from("商品,金额", "utf16le")]),
      "text/csv",
    ),
    "text/csv; charset=utf-16le",
  );
  assert.equal(
    resolveTextFileMime(Buffer.from([254, 255, 0, 65]), "text/csv"),
    "text/csv; charset=utf-16be",
  );
  assert.equal(
    resolveTextFileMime(Buffer.from([239, 187, 191, 65]), "text/csv"),
    "text/csv; charset=utf-8",
  );
  assert.equal(resolveTextFileMime(Buffer.from("caf\xe9,12", "latin1"), "text/csv"), "text/csv");
  assert.equal(resolveTextFileMime(Buffer.from([0x81]), "text/csv"), "text/csv");
  assert.equal(
    resolveTextFileMime(gbkBill, "text/csv; charset=windows-1252"),
    "text/csv; charset=windows-1252",
  );
  assert.equal(
    resolveTextFileMime(
      gbkBill,
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ),
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  );
  const boundary = Buffer.concat([Buffer.alloc(65535, 65), Buffer.from("中文")]);
  assert.equal(resolveTextFileMime(boundary, "text/csv"), "text/csv; charset=utf-8");
  assert.equal(
    resolveTextFileMime(Buffer.concat([Buffer.alloc(65536, 65), Buffer.from([0x81])]), "text/csv"),
    "text/csv",
  );
});

test("downloaded files retain original bytes, filenames and sizes with a separate encoding declaration", async (context) => {
  const { downloadMediaFromItem } = await stagedImport("dist/src/media/media-download.js");
  const { MessageItemType } = await stagedImport("dist/src/api/types.js");
  const key = Buffer.alloc(16, 7);
  const cipher = createCipheriv("aes-128-ecb", key, null);
  const encrypted = Buffer.concat([cipher.update(gbkBill), cipher.final()]);
  context.mock.method(globalThis, "fetch", async () => new Response(encrypted));
  const result = await downloadMediaFromItem(
    {
      type: MessageItemType.FILE,
      file_item: {
        file_name: "账单.csv",
        media: { full_url: "https://example.test/file", aes_key: key.toString("base64") },
      },
    },
    {
      cdnBaseUrl: "https://example.test",
      label: "test",
      log: () => {},
      errLog: () => {},
      saveMedia: async (bytes, mime, subdir, _limit, name) => {
        assert.deepEqual(bytes, gbkBill);
        assert.equal(mime, "text/csv");
        assert.equal(name, "账单.csv");
        assert.equal(subdir, "inbound");
        return { path: path.join(tempDir, "bill.csv") };
      },
    },
  );
  assert.equal(result.fileName, "账单.csv");
  assert.equal(result.fileSize, gbkBill.length);
  assert.equal(result.fileMediaType, "text/csv; charset=gb18030");
});

test("cached attachment quotes repair legacy MIME and retain current-file metadata", async () => {
  const { weixinMessageToMsgContext, resolveStoredQuoteContext } = await stagedImport(
    "dist/src/messaging/inbound.js",
  );
  const { MessageItemType } = await stagedImport("dist/src/api/types.js");
  const cachedFile = path.join(tempDir, "quoted-bill.csv");
  fs.writeFileSync(cachedFile, gbkBill);
  const msg = {
    from_user_id: "sender",
    item_list: [
      { type: MessageItemType.TEXT, text_item: { text: "核对" }, ref_msg: { svr_id: "quoted-id" } },
    ],
  };
  const ctx = weixinMessageToMsgContext(msg, "account", {
    decryptedFilePath: path.join(tempDir, "current.csv"),
    fileMediaType: "text/csv; charset=utf-8",
    fileName: "当前.csv",
    fileSize: 12,
  });
  resolveStoredQuoteContext(ctx, msg, "account", {
    find: () => ({
      body: "[文件]",
      mediaPath: cachedFile,
      mediaMime: "text/csv",
      mediaName: "旧账单.csv",
    }),
  });
  assert.equal(ctx.media[0].fileName, "当前.csv");
  assert.equal(ctx.media[0].sizeBytes, 12);
  assert.equal(ctx.media[1].fileName, "旧账单.csv");
  assert.equal(ctx.media[1].sizeBytes, gbkBill.length);
  assert.equal(ctx.media[1].contentType, "text/csv; charset=gb18030");
  assert.deepEqual(fs.readFileSync(cachedFile), gbkBill);
  assert.deepEqual(ctx.MediaTypes, ["text/csv; charset=utf-8", "text/csv; charset=gb18030"]);
  const image = weixinMessageToMsgContext(msg, "account", {
    decryptedPicPath: "image.png",
    decryptedFilePath: "ignored.csv",
    fileName: "ignored.csv",
  });
  assert.equal(image.MediaPath, "image.png");
  assert.equal(image.media, undefined, "canonical file metadata must not override image priority");
});

test("re-sent or forwarded FILE recovers from WeChat CDN dedup bad decrypt within the same conversation only", async (context) => {
  const { downloadMediaFromItem } = await stagedImport("dist/src/media/media-download.js");
  const { QuoteStore, resolveQuoteMediaSubdir } = await stagedImport(
    "dist/src/messaging/quote-store.js",
  );
  const { MessageItemType } = await stagedImport("dist/src/api/types.js");

  const rootDir = path.join(tempDir, "dedup-store");
  const mediaRoot = path.join(tempDir, "dedup-media");
  const store = await QuoteStore.open({
    rootDir,
    mediaRoot,
    policy: {
      enabled: true,
      retentionMs: 30 * 24 * 60 * 60 * 1000,
      maxMessagesPerAccount: 100,
      mediaRetentionMs: 7 * 24 * 60 * 60 * 1000,
      maxMediaBytesPerAccount: 10 * 1024 * 1024,
      maxSingleMediaBytes: 1024 * 1024,
    },
  });
  assert.ok(store);

  try {
    const key1 = Buffer.alloc(16, 0x11);
    const key2 = Buffer.alloc(16, 0x22);
    const cipher = createCipheriv("aes-128-ecb", key1, null);
    const encrypted = Buffer.concat([cipher.update(gbkBill), cipher.final()]);
    const fileMd5 = createHash("md5").update(gbkBill).digest("hex");

    context.mock.method(globalThis, "fetch", async () => new Response(encrypted));

    const savedFiles = [];
    const saveMedia = async (bytes, _mime, subdir, _limit, name) => {
      const targetDir = path.join(mediaRoot, path.basename(subdir));
      fs.mkdirSync(targetDir, { recursive: true });
      const filePath = path.join(targetDir, `${savedFiles.length}-${name ?? "file.bin"}`);
      fs.writeFileSync(filePath, bytes);
      savedFiles.push({ filePath, bytes: Buffer.from(bytes) });
      return { path: filePath };
    };

    const acct = "acct-1";
    const conv = "user-a@im.wechat";
    const subdir = resolveQuoteMediaSubdir(acct);

    // 1. Initial upload with matching key1 (WeChat FILE encoding: base64(hex(key))) succeeds and caches key1.
    const first = await downloadMediaFromItem(
      {
        type: MessageItemType.FILE,
        file_item: {
          file_name: "支付宝交易明细.csv",
          md5: fileMd5,
          len: String(gbkBill.length),
          media: {
            full_url: "https://example.test/dedup-blob",
            aes_key: Buffer.from(key1.toString("hex"), "ascii").toString("base64"),
          },
        },
      },
      {
        cdnBaseUrl: "https://example.test",
        mediaSubdir: subdir,
        accountId: acct,
        conversationId: conv,
        fileKeyStore: store,
        label: "inbound",
        log: () => {},
        errLog: () => {},
        saveMedia,
      },
    );
    assert.equal(first.fileDownloadFailure, undefined);
    assert.equal(first.fileSize, gbkBill.length);
    assert.equal(first.fileMediaType, "text/csv; charset=gb18030");

    // 2. Re-forward of same blob with mismatched key2 (Tencent/openclaw-weixin#193) recovers via cached key1.
    const second = await downloadMediaFromItem(
      {
        type: MessageItemType.FILE,
        file_item: {
          file_name: "支付宝交易明细.csv",
          md5: fileMd5,
          len: String(gbkBill.length),
          media: {
            full_url: "https://example.test/dedup-blob-2",
            aes_key: Buffer.from(key2.toString("hex"), "ascii").toString("base64"),
          },
        },
      },
      {
        cdnBaseUrl: "https://example.test",
        mediaSubdir: subdir,
        accountId: acct,
        conversationId: conv,
        fileKeyStore: store,
        label: "inbound",
        log: () => {},
        errLog: () => {},
        saveMedia,
      },
    );
    assert.equal(second.fileDownloadFailure, undefined);
    assert.equal(second.fileSize, gbkBill.length);
    assert.equal(second.fileMediaType, "text/csv; charset=gb18030");
    assert.deepEqual(savedFiles[1].bytes, gbkBill);

    // 3. Another conversation MUST NOT reuse user-a's cached key and must surface decrypt_failed.
    const otherConv = await downloadMediaFromItem(
      {
        type: MessageItemType.FILE,
        file_item: {
          file_name: "支付宝交易明细.csv",
          md5: fileMd5,
          len: String(gbkBill.length),
          media: {
            full_url: "https://example.test/dedup-blob-3",
            aes_key: Buffer.from(key2.toString("hex"), "ascii").toString("base64"),
          },
        },
      },
      {
        cdnBaseUrl: "https://example.test",
        mediaSubdir: subdir,
        accountId: acct,
        conversationId: "user-b@im.wechat",
        fileKeyStore: store,
        label: "inbound",
        log: () => {},
        errLog: () => {},
        saveMedia,
      },
    );
    assert.equal(otherConv.decryptedFilePath, undefined);
    assert.equal(otherConv.fileDownloadFailure?.code, "decrypt_failed");
    assert.equal(otherConv.fileDownloadFailure?.fileName, "支付宝交易明细.csv");

    // 4. Top-level file_item.aeskey (forward-compatible) overrides mismatched media.aes_key.
    const topLevel = await downloadMediaFromItem(
      {
        type: MessageItemType.FILE,
        file_item: {
          file_name: "支付宝交易明细.csv",
          md5: fileMd5,
          len: String(gbkBill.length),
          aeskey: key1.toString("hex"),
          media: {
            full_url: "https://example.test/dedup-blob-4",
            aes_key: Buffer.from(key2.toString("hex"), "ascii").toString("base64"),
          },
        },
      },
      {
        cdnBaseUrl: "https://example.test",
        mediaSubdir: subdir,
        accountId: acct,
        conversationId: "user-c@im.wechat",
        fileKeyStore: store,
        label: "inbound",
        log: () => {},
        errLog: () => {},
        saveMedia,
      },
    );
    assert.equal(topLevel.fileDownloadFailure, undefined);
    assert.equal(topLevel.fileSize, gbkBill.length);

    // 5. Legacy pre-patch fallback: file exists in quote_messages on disk without a file_decrypt_keys entry.
    store.deleteAccount(acct);
    assert.deepEqual(
      store.findFileDecryptKeys({
        accountId: acct,
        conversationId: conv,
        ciphertextSha256: createHash("sha256").update(encrypted).digest("hex"),
        fileMd5,
      }),
      [],
    );
    const legacyDir = path.join(mediaRoot, path.basename(subdir));
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacyFile = path.join(legacyDir, "legacy-bill.csv");
    fs.writeFileSync(legacyFile, gbkBill);
    await store.put({
      accountId: acct,
      conversationId: conv,
      messageId: "legacy-msg-1",
      direction: "inbound",
      body: "[文件]",
      sourceMediaPath: legacyFile,
      mediaMime: "text/csv",
      mediaName: "支付宝交易明细.csv",
      createdAt: Date.now(),
    });
    const recoveredFromLegacy = await downloadMediaFromItem(
      {
        type: MessageItemType.FILE,
        file_item: {
          file_name: "支付宝交易明细.csv",
          md5: fileMd5,
          len: String(gbkBill.length),
          media: {
            full_url: "https://example.test/dedup-blob-legacy",
            aes_key: Buffer.from(key2.toString("hex"), "ascii").toString("base64"),
          },
        },
      },
      {
        cdnBaseUrl: "https://example.test",
        mediaSubdir: subdir,
        accountId: acct,
        conversationId: conv,
        fileKeyStore: store,
        label: "inbound",
        log: () => {},
        errLog: () => {},
        saveMedia,
      },
    );
    assert.equal(recoveredFromLegacy.fileDownloadFailure, undefined);
    assert.equal(recoveredFromLegacy.fileSize, gbkBill.length);
  } finally {
    store.close();
  }
});

test("undecryptable or failed WeChat FILE attachments surface explicit failure labels and prompt context", async (context) => {
  const { downloadMediaFromItem } = await stagedImport("dist/src/media/media-download.js");
  const { weixinMessageToMsgContext } = await stagedImport("dist/src/messaging/inbound.js");
  const { MessageItemType } = await stagedImport("dist/src/api/types.js");

  // 1. Decryption failure (wrong key, no cache) replaces bare [文件] with explicit failure + prompt context.
  const key1 = Buffer.alloc(16, 0x33);
  const key2 = Buffer.alloc(16, 0x44);
  const cipher = createCipheriv("aes-128-ecb", key1, null);
  const encrypted = Buffer.concat([cipher.update(gbkBill), cipher.final()]);
  context.mock.method(globalThis, "fetch", async () => new Response(encrypted));

  const decryptFailed = await downloadMediaFromItem(
    {
      type: MessageItemType.FILE,
      file_item: {
        file_name: "账单\n2026.csv",
        md5: createHash("md5").update(gbkBill).digest("hex"),
        len: String(gbkBill.length),
        media: { full_url: "https://example.test/bad", aes_key: key2.toString("base64") },
      },
    },
    {
      cdnBaseUrl: "https://example.test",
      label: "inbound",
      log: () => {},
      errLog: () => {},
      saveMedia: async () => {
        throw new Error("saveMedia must not run when decryption fails");
      },
    },
  );
  assert.equal(decryptFailed.fileDownloadFailure?.code, "decrypt_failed");

  const fileMsg = {
    from_user_id: "sender",
    item_list: [{ type: MessageItemType.FILE, file_item: { file_name: "账单\n2026.csv" } }],
  };
  const ctx = weixinMessageToMsgContext(fileMsg, "acct", decryptFailed);
  assert.equal(ctx.Body, "[文件解密失败: 账单 2026.csv]");
  assert.ok(ctx.ChannelPromptContext?.some((entry) => entry.includes("decrypt_failed")));
  assert.ok(ctx.ChannelPromptContext?.some((entry) => entry.includes("Do NOT tell the user")));

  // 2. Quoted media failure preserves the user's caption text while adding failure prompt context.
  const quoteMsg = {
    from_user_id: "sender",
    item_list: [{ type: MessageItemType.TEXT, text_item: { text: "帮我核对这个账单" } }],
  };
  const quoteCtx = weixinMessageToMsgContext(quoteMsg, "acct", {
    ...decryptFailed,
    referencedMedia: true,
  });
  assert.equal(quoteCtx.Body, "帮我核对这个账单");
  assert.ok(
    quoteCtx.ChannelPromptContext?.some((entry) => entry.includes('"referenced_media":true')),
  );

  // 3. HTTP download failure surfaces download_failed (distinct from decrypt_failed).
  context.mock.method(globalThis, "fetch", async () => new Response("error", { status: 502 }));
  const httpFailed = await downloadMediaFromItem(
    {
      type: MessageItemType.FILE,
      file_item: {
        file_name: "账单.xlsx",
        media: { full_url: "https://example.test/502", aes_key: key1.toString("base64") },
      },
    },
    {
      cdnBaseUrl: "https://example.test",
      label: "inbound",
      log: () => {},
      errLog: () => {},
      saveMedia: async () => ({ path: "unused" }),
    },
  );
  assert.equal(httpFailed.fileDownloadFailure?.code, "download_failed");
  const httpCtx = weixinMessageToMsgContext(fileMsg, "acct", httpFailed);
  assert.equal(httpCtx.Body, "[文件下载失败: 账单.xlsx]");

  // 4. processOneMessage checks sender authorization before downloading CDN media or touching fileKeyStore.
  const processSource = fs.readFileSync(
    path.join(stageDir, "dist", "src", "messaging", "process-message.js"),
    "utf8",
  );
  const authIdx = processSource.indexOf("resolveWeixinInboundAuthorization(");
  const downloadIdx = processSource.indexOf("downloadMediaFromItem(");
  assert.ok(authIdx > 0 && downloadIdx > authIdx, "authorization must precede media download");
});

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "microclaw-weixin-sdk-"));
  process.env.OPENCLAW_STATE_DIR = path.join(tempDir, "state");
  stageDir = path.join(tempDir, "plugin");
  fs.mkdirSync(stageDir);
  const archive = path.join(sourceDir, "vendor", WEIXIN_VENDOR_ARCHIVE_NAME);
  assert.equal(
    createHash("sha256").update(fs.readFileSync(archive)).digest("hex"),
    WEIXIN_VENDOR_ARCHIVE_SHA256,
  );
  execFileSync("tar", ["-xzf", archive, "-C", stageDir, "--strip-components=1"]);
  compiledCount = stageWeixinRuntime(sourceDir, stageDir);

  // These narrow SDK test doubles exercise the emitted plugin modules without
  // starting a Gateway, accessing the user's state, or depending on a registry.
  const sdkDir = path.join(stageDir, "node_modules", "openclaw");
  fs.mkdirSync(sdkDir, { recursive: true });
  const modules = {
    "channel-config-schema": "export const buildChannelConfigSchema = (schema) => schema;",
    "account-id":
      "export const normalizeAccountId = (id) => id.trim().replace(/@im[.]bot$/i, '-im-bot').toLowerCase();",
    "temp-path": `export const resolvePreferredOpenClawTmpDir = () => ${JSON.stringify(path.join(tempDir, "logs"))};`,
    "channel-ingress-runtime": `
      export async function resolveChannelMessageIngress(params) {
        const entries = await params.readStoreAllowFrom();
        const allowed = entries.includes(params.subject.stableId);
        return {senderAccess: {allowed}, commandAccess: {authorized: allowed}};
      }
    `,
    "command-auth-native": `
      export const shouldComputeCommandAuthorized = (body) => body.startsWith("/");
      export const resolveCommandAuthorizedFromAuthorizers = ({useAccessGroups, authorizers}) =>
        !useAccessGroups || authorizers.some((entry) => entry.configured && entry.allowed);
    `,
    "file-lock": "export const withFileLock = async (_path, _options, run) => run();",
    "plugin-runtime": `export const getGlobalHookRunner = () => undefined; export const getPluginRuntimeGatewayRequestScope = () => ({client:{connect:{scopes:["operator.admin"]}},hasCurrentClientAuthority:()=>true});`,
    "cli-state-owner": `
      let request;
      export const setRequestOwner = (value) => {request=value;};
      export async function runWithLocalStateOwner(params) {
        params.assertTargetCurrent?.();
        if (typeof params.onForeignOwner === 'function') return params.onForeignOwner({requestOwner:request});
        return request(params.method, {...params.params, expectedOwnerId:'fixture-owner'});
      }
    `,
    "config-mutation": `
      import {createHash} from 'node:crypto';
      export let config = {};
      let runtimeView;
      const configHash = () => createHash('sha256').update(JSON.stringify(config)).digest('hex');
      export async function readConfigFileSnapshotForWrite() {
        return {snapshot: {valid: true, hash:configHash(), config: structuredClone(runtimeView ?? config), sourceConfig: structuredClone(config)}};
      }
      export let failure;
      export const reset = (value, error, runtimeValue) => { config = value; failure = error; runtimeView = runtimeValue; };
      export async function mutateConfigFile({mutate,baseHash}) {
        if (failure) throw failure;
        const previousHash = configHash();
        if(baseHash !== undefined && baseHash !== previousHash) throw new Error('configuration changed');
        const draft = structuredClone(config);
        await mutate(draft, {attempt: 1,previousHash});
        config = draft;
      }
    `,
  };
  const exports = {};
  for (const [name, content] of Object.entries(modules)) {
    exports[`./plugin-sdk/${name}`] = `./${name}.js`;
    fs.writeFileSync(path.join(sdkDir, `${name}.js`), content);
  }
  fs.writeFileSync(
    path.join(sdkDir, "package.json"),
    JSON.stringify({ name: "openclaw", type: "module", exports }),
  );
  nativeRuntime = await createNativeRuntimeMock(stageDir);
  const native = await stagedImport("dist/src/auth/native-state.js");
  native.bindWeixinNativeState(native.createWeixinNativeState(nativeRuntime));
});

after(() => {
  if (previousStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
  else process.env.OPENCLAW_STATE_DIR = previousStateDir;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

function stagedImport(relative) {
  return import(pathToFileURL(path.join(stageDir, relative)).href);
}

async function createNativeRuntimeMock(root) {
  const config = await import(
    pathToFileURL(path.join(root, "node_modules/openclaw/config-mutation.js")).href
  );
  const grants = new Map();
  const requests = new Map();
  const runtime = {
    version: "2026.11.13",
    config: { current: () => config.config, mutateConfigFile: config.mutateConfigFile },
    channel: {
      pairing: {
        readAllowFromStore: async ({ accountId }) => [...(grants.get(accountId) ?? [])],
        removeAllowFromStoreEntry: async ({ accountId, entry }) => {
          const values = (grants.get(accountId) ?? []).filter((value) => value !== entry);
          grants.set(accountId, values);
          return { changed: true, allowFrom: values };
        },
        upsertPairingRequest: async ({ accountId, id }) => {
          const code = `${accountId}:${id}`;
          requests.set(code, { accountId, id });
          return { code, created: true };
        },
      },
    },
    gateway: {
      isAvailable: async () => true,
      async request(method, params) {
        if (method === "channels.start") return { started: true };
        assert.equal(method, "channels.pairing.approve");
        const entry = requests.get(params.code);
        assert.equal(entry.accountId, params.accountId);
        grants.set(
          entry.accountId,
          [...new Set([...(grants.get(entry.accountId) ?? []), entry.id])].sort(),
        );
        return { id: entry.id };
      },
    },
  };
  const owner = await import(
    pathToFileURL(path.join(root, "node_modules/openclaw/cli-state-owner.js")).href
  );
  owner.setRequestOwner(runtime.gateway.request);
  return runtime;
}

test("hook runtimes are not imported during registration and load only for outbound work", async () => {
  const hooks = await stagedImport("dist/src/messaging/outbound-hooks.js");
  assert.equal(typeof hooks.emitWeixinMessageSent, "function");
  assert.deepEqual(await hooks.applyWeixinMessageSendingHook({ to: "owner", text: "hello" }), {
    cancelled: false,
    text: "hello",
  });
  const source = fs.readFileSync(
    path.join(stageDir, "dist/src/messaging/outbound-hooks.js"),
    "utf8",
  );
  assert.doesNotMatch(source, /from ["']openclaw\/plugin-sdk\/(?:hook-runtime|plugin-runtime)["']/);
  assert.match(source, /await import\("openclaw\/plugin-sdk\/plugin-runtime"\)/);
});

test("native logout clears all account artifacts and the index without touching another channel", async () => {
  const accounts = await stagedImport("dist/src/auth/accounts.js");
  await accounts.replaceWeixinAccount({
    accountId: "owner",
    token: "fake-token",
    userId: "owner@im.wechat",
  });
  const stateDir = process.env.OPENCLAW_STATE_DIR;
  const accountDir = path.join(stateDir, "openclaw-weixin/accounts");
  fs.writeFileSync(path.join(accountDir, "owner.sync.json"), "sync");
  fs.writeFileSync(path.join(accountDir, "owner.context-tokens.json"), "context");
  const other = path.join(stateDir, "credentials/another-channel.json");
  fs.mkdirSync(path.dirname(other), { recursive: true });
  fs.writeFileSync(other, "untouched");
  const cleared = [];
  assert.deepEqual(
    await accounts.disconnectWeixinAccount("owner", (accountId) => cleared.push(accountId)),
    {
      cleared: true,
      loggedOut: true,
    },
  );
  assert.deepEqual(accounts.listConfiguredWeixinAccountIds(), []);
  assert.equal(fs.existsSync(path.join(accountDir, "owner.json")), false);
  assert.equal(fs.existsSync(path.join(accountDir, "owner.sync.json")), false);
  assert.equal(fs.existsSync(path.join(accountDir, "owner.context-tokens.json")), false);
  assert.equal(
    fs.existsSync(path.join(stateDir, "credentials/openclaw-weixin-owner-allowFrom.json")),
    false,
  );
  assert.deepEqual(cleared, ["owner"]);
  assert.equal(fs.readFileSync(other, "utf8"), "untouched");
  await assert.rejects(() => accounts.disconnectWeixinAccount("../outside"), /WeChat account ID/);
});

test("logout restores the token and index if artifact cleanup fails", async (context) => {
  const accounts = await stagedImport("dist/src/auth/accounts.js");
  await accounts.replaceWeixinAccount({
    accountId: "owner",
    token: "fake-token",
    userId: "owner@im.wechat",
  });
  const accountDir = path.join(process.env.OPENCLAW_STATE_DIR, "openclaw-weixin/accounts");
  fs.writeFileSync(path.join(accountDir, "owner.sync.json"), "sync");
  const unlink = fs.unlinkSync;
  const mock = context.mock.method(fs, "unlinkSync", (target) => {
    if (target === path.join(accountDir, "owner.sync.json")) throw new Error("Cleanup denied");
    return unlink(target);
  });
  try {
    await assert.rejects(() => accounts.disconnectWeixinAccount("owner"), /Cleanup denied/);
    assert.equal(accounts.loadWeixinAccount("owner").token, "fake-token");
    assert.deepEqual(accounts.listConfiguredWeixinAccountIds(), ["owner"]);
  } finally {
    mock.mock.restore();
  }
});

test("a short QR wait returns pending and the same session can subsequently confirm", async (context) => {
  const login = await stagedImport("dist/src/auth/login-qr.js");
  let now = 1_000;
  let polls = 0;
  context.mock.method(Date, "now", () => now);
  context.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).includes("get_bot_qrcode")) {
      return new Response(
        JSON.stringify({ qrcode: "fake-code", qrcode_img_content: "https://example.test/qr" }),
      );
    }
    polls++;
    now += 1_100;
    return new Response(
      JSON.stringify(
        polls === 1
          ? { status: "wait" }
          : {
              status: "confirmed",
              bot_token: "fake-token",
              ilink_bot_id: "owner",
              ilink_user_id: "owner@im.wechat",
            },
      ),
    );
  });
  const start = await login.startWeixinLoginWithQr({ apiBaseUrl: "https://example.test" });
  const first = await login.waitForWeixinLogin({
    sessionKey: start.sessionKey,
    apiBaseUrl: "https://example.test",
    timeoutMs: 1_000,
    polling: true,
  });
  assert.equal(first.pending, true);
  assert.equal(first.qrDataUrl, "https://example.test/qr");
  const second = await login.waitForWeixinLogin({
    sessionKey: start.sessionKey,
    apiBaseUrl: "https://example.test",
    timeoutMs: 1_000,
    polling: true,
  });
  assert.equal(second.connected, true);
  assert.equal(second.accountId, "owner");
  assert.equal(polls, 2);
});

test("desktop expiry stops at the first QR and waits for an explicit new start", async (context) => {
  const login = await stagedImport("dist/src/auth/login-qr.js");
  let starts = 0;
  let polls = 0;
  context.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).includes("get_bot_qrcode")) {
      starts++;
      return new Response(
        JSON.stringify({
          qrcode: `code-${starts}`,
          qrcode_img_content: `https://example.test/qr-${starts}`,
        }),
      );
    }
    polls++;
    return new Response(JSON.stringify({ status: "expired" }));
  });
  const start = await login.startWeixinLoginWithQr({ apiBaseUrl: "https://example.test" });
  const expired = await login.waitForWeixinLogin({
    sessionKey: start.sessionKey,
    apiBaseUrl: "https://example.test",
    polling: true,
  });
  assert.equal(expired.expired, true);
  assert.equal(expired.pending, undefined);
  assert.equal(expired.qrDataUrl, "https://example.test/qr-1");
  assert.equal(starts, 1);
  const stopped = await login.waitForWeixinLogin({
    sessionKey: start.sessionKey,
    apiBaseUrl: "https://example.test",
    polling: true,
  });
  assert.equal(stopped.connected, false);
  assert.equal(polls, 1);
  const refreshed = await login.startWeixinLoginWithQr({ apiBaseUrl: "https://example.test" });
  assert.equal(starts, 2);
  assert.notEqual(refreshed.sessionKey, start.sessionKey);
  login.cancelWeixinLogin(refreshed.sessionKey);
});

test("cancelling a QR aborts its network long poll immediately", async (context) => {
  const login = await stagedImport("dist/src/auth/login-qr.js");
  let pollingSignal;
  context.mock.method(globalThis, "fetch", async (url, options) => {
    if (String(url).includes("get_bot_qrcode")) {
      return new Response(
        JSON.stringify({
          qrcode: "cancel-code",
          qrcode_img_content: "https://example.test/cancel",
        }),
      );
    }
    pollingSignal = options.signal;
    return new Promise((_resolve, reject) => {
      options.signal.addEventListener(
        "abort",
        () => reject(new DOMException("Cancelled", "AbortError")),
        { once: true },
      );
    });
  });
  const start = await login.startWeixinLoginWithQr({ apiBaseUrl: "https://example.test" });
  const waiting = login.waitForWeixinLogin({
    sessionKey: start.sessionKey,
    apiBaseUrl: "https://example.test",
    polling: true,
  });
  assert.equal(pollingSignal.aborted, false);
  login.cancelWeixinLogin(start.sessionKey);
  assert.equal(pollingSignal.aborted, true);
  const result = await waiting;
  assert.equal(result.cancelled, true);
  assert.equal(result.connected, false);
});

test("a cancelled QR cannot return credentials even if the request completes late", async (context) => {
  const login = await stagedImport("dist/src/auth/login-qr.js");
  let complete;
  context.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).includes("get_bot_qrcode")) {
      return new Response(
        JSON.stringify({ qrcode: "late-code", qrcode_img_content: "https://example.test/late" }),
      );
    }
    return new Promise((resolve) => {
      complete = resolve;
    });
  });
  const start = await login.startWeixinLoginWithQr({ apiBaseUrl: "https://example.test" });
  const waiting = login.waitForWeixinLogin({
    sessionKey: start.sessionKey,
    apiBaseUrl: "https://example.test",
    polling: true,
  });
  login.cancelWeixinLogin(start.sessionKey);
  complete(
    new Response(
      JSON.stringify({ status: "confirmed", ilink_bot_id: "late-owner", bot_token: "late-token" }),
    ),
  );
  const result = await waiting;
  assert.equal(result.cancelled, true);
  assert.equal(result.connected, false);
  assert.equal(result.botToken, undefined);
});

test("an updates timeout cannot masquerade as an authenticated response", async (context) => {
  const api = await stagedImport("dist/src/api/api.js");
  context.mock.method(globalThis, "fetch", async () => {
    throw new DOMException("Timed out", "AbortError");
  });
  let timeouts = 0;
  await api.getUpdates({
    baseUrl: "https://example.test",
    onPollTimeout: () => {
      timeouts++;
    },
  });
  assert.equal(timeouts, 1);
  const abort = new AbortController();
  abort.abort();
  await api.getUpdates({
    baseUrl: "https://example.test",
    abortSignal: abort.signal,
    onPollTimeout: () => {
      timeouts++;
    },
  });
  assert.equal(timeouts, 1);
});

test("desktop QR polling never blocks on terminal-only numeric verification", async (context) => {
  const login = await stagedImport("dist/src/auth/login-qr.js");
  context.mock.method(
    globalThis,
    "fetch",
    async (url) =>
      new Response(
        JSON.stringify(
          String(url).includes("get_bot_qrcode")
            ? { qrcode: "fake-code", qrcode_img_content: "https://example.test/qr" }
            : { status: "need_verifycode" },
        ),
      ),
  );
  const start = await login.startWeixinLoginWithQr({ apiBaseUrl: "https://example.test" });
  const result = await login.waitForWeixinLogin({
    sessionKey: start.sessionKey,
    apiBaseUrl: "https://example.test",
    polling: true,
  });
  assert.equal(result.connected, false);
  assert.match(result.message, /配对数字/);
  assert.equal(result.pending, undefined);
});

test("staged source and JavaScript use only the retained 11.13 SDK subpaths", () => {
  const runtimeFiles = fs
    .readdirSync(path.join(stageDir, "dist"), { recursive: true })
    .filter((file) => /\.(?:js|mjs)$/.test(file));
  assert.equal(runtimeFiles.length, compiledCount);
  const used = new Set();
  for (const relative of runtimeFiles) {
    const runtime = fs.readFileSync(path.join(stageDir, "dist", relative), "utf8");
    for (const match of runtime.matchAll(
      /(?:from\s*|import\()\s*["']openclaw\/plugin-sdk\/([^"']+)["']/g,
    )) {
      assert.ok(!retiredSdkPaths.has(match[1]), `${relative} still imports ${match[1]}`);
      assert.ok(supportedSdkPaths.has(match[1]), `Review SDK subpath ${match[1]} in ${relative}`);
      used.add(match[1]);
    }
    const sourceRelative = relative.replace(/\.js$/, ".ts");
    assert.equal(
      fs.readFileSync(path.join(stageDir, sourceRelative), "utf8"),
      fs.readFileSync(path.join(sourceDir, sourceRelative), "utf8"),
    );
  }
  for (const required of [
    "command-auth-native",
    "config-mutation",
    "temp-path",
    "channel-ingress-runtime",
    "channel-outbound",
  ]) {
    assert.ok(used.has(required), `Missing migrated SDK import ${required}`);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(stageDir, "package.json"), "utf8"));
  assert.equal(pkg.peerDependencies.openclaw, ">=2026.11.13");
  assert.equal(pkg.microclaw.sdkCompatibility, "2026.11.13");
  assert.equal(pkg.engines.node, ">=24.16.0 <25 || >=26.1.0");
});

test("emitted authorization preserves pairing and fails closed without an allowlist", async () => {
  const { resolveWeixinCommandAuthorization: authorize } = await stagedImport(
    "dist/src/auth/authorization.js",
  );
  assert.deepEqual(authorize({}, "/status", "owner", ["owner"]), {
    senderAllowedForCommands: true,
    commandAuthorized: true,
  });

  assert.deepEqual(authorize({}, "/status", "stranger", ["owner"]), {
    senderAllowedForCommands: false,
    commandAuthorized: false,
  });
  assert.deepEqual(authorize({}, "hello", "owner", ["owner"]), {
    senderAllowedForCommands: true,
    commandAuthorized: undefined,
  });
  assert.deepEqual(authorize({}, "/status", "legacy", []), {
    senderAllowedForCommands: false,
    commandAuthorized: false,
  });
  assert.deepEqual(
    authorize({ commands: { useAccessGroups: false } }, "/status", "stranger", ["owner"]),
    {
      senderAllowedForCommands: false,
      commandAuthorized: true,
    },
  );
});

test("2.4.10 ingress requires an explicit allowlist even for a linked account", async () => {
  const { resolveWeixinInboundAuthorization } = await stagedImport(
    "dist/src/messaging/authorization.js",
  );
  const authorize = (senderId, allowFrom, rawBody = "hello") =>
    resolveWeixinInboundAuthorization({
      accountId: "owner",
      senderId,
      rawBody,
      config: { commands: { useAccessGroups: false } },
      commands: { shouldComputeCommandAuthorized: (body) => body.startsWith("/") },
      allowFrom,
    });
  assert.deepEqual(await authorize("owner", ["owner"]), {
    senderAllowed: true,
    commandAuthorized: undefined,
  });
  assert.deepEqual(await authorize("owner", []), {
    senderAllowed: false,
    commandAuthorized: undefined,
  });
  assert.deepEqual(await authorize("stranger", ["owner"], "/status"), {
    senderAllowed: false,
    commandAuthorized: false,
  });
});

test("the native backup inventory includes the new quote-cache database", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(stageDir, "openclaw.plugin.json"), "utf8"));
  assert.ok(
    manifest.backupResources.some(
      (resource) =>
        resource.scope === "state" &&
        resource.relativePath === "openclaw-weixin/ref-messages.sqlite" &&
        resource.disposition === "include",
    ),
  );
});

test("quote uint64 ids stay lossless while MXC retains the original wire metadata", async () => {
  const { parseWeixinUpdatesJson, providerMetadataShape } = await stagedImport(
    "dist/src/api/provider-metadata.js",
  );
  const response = parseWeixinUpdatesJson(
    '{"msgs":[{"message_id":18446744073709551615,"seq":9007199254740993,"item_list":[{"msg_id":18446744073709551614,"ref_msg":{"svr_id":9007199254740995}}]}]}',
  );
  const message = response.msgs[0];
  assert.equal(message.message_id, "18446744073709551615");
  assert.equal(message.seq, "9007199254740993");
  assert.equal(message.item_list[0].msg_id, "18446744073709551614");
  assert.equal(message.item_list[0].ref_msg.svr_id, "9007199254740995");
  assert.equal(providerMetadataShape(message).metadataProvenance, "wire");
  assert.equal(providerMetadataShape(message).messageId.type, "number");
  assert.equal(providerMetadataShape(message).messageId.safeInteger, false);
});

test("emitted dispatch aborts when the authenticated account generation changes", () => {
  const source = fs.readFileSync(
    path.join(stageDir, "dist", "src", "messaging", "process-message.js"),
    "utf8",
  );
  assert.match(source, /onWeixinAccountChanged/);
  assert.match(source, /watchWeixinAccountState/);
  assert.match(source, /setInterval\(abortIfAccountChanged,\s*50\)/);
  assert.match(source, /accountAbortController\.abort/);
  assert.match(source, /abortSignal:\s*accountAbortController\.signal/);
  assert.match(source, /assertAccountStillActive\(\);\s*await sendMessageWeixin/);
  assert.match(source, /assertAccountStillActive\(\);\s*await sendWeixinMediaFile/);
  assert.doesNotMatch(source, /legacyUserId/);

  const sendSource = fs.readFileSync(
    path.join(stageDir, "dist", "src", "messaging", "send.js"),
    "utf8",
  );
  assert.match(
    sendSource,
    /assertSendActive\(opts\);\s*(?:const response = )?await sendMessageApi/g,
  );

  const mediaSource = fs.readFileSync(
    path.join(stageDir, "dist", "src", "messaging", "send-media.js"),
    "utf8",
  );
  assert.match(mediaSource, /await uploadVideoToWeixin[\s\S]*assertActive\(\)/);
  assert.match(mediaSource, /await uploadFileToWeixin[\s\S]*assertActive\(\)/);
  assert.match(mediaSource, /await uploadFileAttachmentToWeixin[\s\S]*assertActive\(\)/);

  const approvalSource = fs.readFileSync(
    path.join(stageDir, "dist", "src", "security", "remote-approval.js"),
    "utf8",
  );
  assert.match(approvalSource, /if \(!this\.isActiveAccount\(\)\)/);
  assert.match(approvalSource, /isActive:\s*\(\) => this\.isActiveAccount\(to\)/);
  assert.match(
    approvalSource,
    /isActiveWeixinAccount\(this\.options\.accountId, this\.options\.token, to\)/,
  );
});

test("native account configuration preserves unrelated settings", async () => {
  const sdk = await stagedImport("node_modules/openclaw/config-mutation.js");
  const { createWeixinNativeState } = await stagedImport("dist/src/auth/native-state.js");
  sdk.reset({ gateway: { port: 18789 }, channels: { telegram: { enabled: false } } });
  const native = createWeixinNativeState(nativeRuntime);
  await native.replaceAccounts({}, { owner: {} });
  assert.equal(sdk.config.gateway.port, 18789);
  assert.deepEqual(sdk.config.channels.telegram, { enabled: false });
  assert.deepEqual(sdk.config.channels["openclaw-weixin"].accounts, { owner: {} });
  assert.ok(
    Number.isFinite(Date.parse(sdk.config.channels["openclaw-weixin"].channelConfigUpdatedAt)),
  );
  await assert.rejects(() => native.replaceAccounts({}, {}), /configuration changed/);
});

test("account writes compare source configuration without persisting runtime defaults", async () => {
  const sdk = await stagedImport("node_modules/openclaw/config-mutation.js");
  const { createWeixinNativeState } = await stagedImport("dist/src/auth/native-state.js");
  const source = { channels: { "openclaw-weixin": { accounts: { owner: {} } } } };
  const runtime = {
    channels: { "openclaw-weixin": { accounts: { owner: { baseUrl: "https://example.test" } } } },
  };
  sdk.reset(source, undefined, runtime);
  const native = createWeixinNativeState(nativeRuntime);
  assert.deepEqual(await native.snapshotAccounts(), { owner: {} });
  await native.replaceAccounts(await native.snapshotAccounts(), { owner: {} });
  assert.deepEqual(sdk.config.channels["openclaw-weixin"].accounts, { owner: {} });
  sdk.reset({});
});

test("emitted CLI login reports structured activation outcomes", () => {
  const channel = fs.readFileSync(path.join(stageDir, "dist", "src", "channel.js"), "utf8");
  assert.match(channel, /MICROCLAW_WEIXIN_LOGIN_OUTCOME_TOKEN/);
  assert.match(channel, /\[microclaw-weixin-activation:/);
  assert.match(channel, /reload-requested/);
  assert.match(channel, /already-active/);
  assert.match(channel, /reload-failed/);
  assert.match(channel, /await replaceWeixinAccount\(/);
});

test("failed native config mutation preserves configuration", async () => {
  const sdk = await stagedImport("node_modules/openclaw/config-mutation.js");
  const { createWeixinNativeState } = await stagedImport("dist/src/auth/native-state.js");
  const original = { gateway: { port: 18789 } };
  sdk.reset(original, new Error("write denied"));
  await assert.rejects(
    () => createWeixinNativeState(nativeRuntime).replaceAccounts({}, { owner: {} }),
    /write denied/,
  );
  assert.equal(sdk.config, original);
  sdk.reset({});
});

test("staging rejects mismatched upstream versions", () => {
  const mismatch = path.join(tempDir, "mismatch");
  fs.mkdirSync(mismatch);
  fs.writeFileSync(path.join(mismatch, "package.json"), JSON.stringify({ version: "0.0.0" }));
  assert.throws(() => stageWeixinRuntime(sourceDir, mismatch), /versions do not match/);
});

test("prepared package resource is provenance-pinned and excludes a nested OpenClaw core", () => {
  const destination = path.join(tempDir, "packaged-resource");
  const manifest = prepareWeixinPluginResource({ source: sourceDir, destination });
  assert.equal(manifest.contract, WEIXIN_RUNTIME_MANIFEST_CONTRACT);
  assert.equal(manifest.packageVersion, "2.4.10");
  assert.equal(manifest.sdkCompatibility, "2026.11.13");
  assert.ok(manifest.files.length > 0);
  for (const relative of ["src/monitor/monitor.ts", "dist/src/monitor/monitor.js"]) {
    const packaged = fs.readFileSync(path.join(destination, relative));
    assert.deepEqual(
      packaged,
      fs.readFileSync(path.join(stageDir, relative)),
      `Packaged ${relative} must include the current repository patches`,
    );
    assert.equal(
      manifest.files.find((file) => file.path === relative)?.sha256,
      createHash("sha256").update(packaged).digest("hex"),
    );
  }
  assert.ok(manifest.requiredOpenClawExports.includes("./plugin-sdk/command-auth-native"));
  assert.ok(manifest.requiredOpenClawExports.includes("./plugin-sdk/process-runtime"));
  assert.ok(
    manifest.files.some((file) => file.path === "dist/src/auth/native-pairing-owner-worker.mjs"),
  );
  assert.ok(!manifest.requiredOpenClawExports.includes("./plugin-sdk/infra-runtime"));
  assert.equal(fs.existsSync(path.join(destination, "node_modules", "openclaw")), false);
  assert.equal(
    JSON.parse(
      fs.readFileSync(path.join(destination, "node_modules", "qrcode-terminal", "package.json")),
    ).version,
    "0.12.0",
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(destination, "node_modules", "zod", "package.json")))
      .version,
    "4.4.3",
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(destination, "microclaw-runtime.json"), "utf8"))
      .treeSha256,
    manifest.treeSha256,
  );
});

test("packaged Zod retains its complete JavaScript runtime without development-only files", async () => {
  const destination = path.join(tempDir, "zod-runtime-resource");
  const manifest = prepareWeixinPluginResource({ source: sourceDir, destination });
  const original = path.join(tempDir, "original-zod");
  fs.mkdirSync(original);
  execFileSync("tar", [
    "-xzf",
    path.join(sourceDir, "vendor", "zod-4.4.3.tgz"),
    "-C",
    original,
    "--strip-components=1",
  ]);
  const runtime = path.join(destination, "node_modules", "zod");
  const originalFiles = fs.readdirSync(original, { recursive: true, withFileTypes: true });
  for (const entry of originalFiles) {
    if (!entry.isFile() || !/\.(?:js|cjs|json)$/.test(entry.name)) continue;
    const relative = path.relative(original, path.join(entry.parentPath, entry.name));
    if (relative === "package.json" || relative.startsWith(`src${path.sep}`)) continue;
    assert.deepEqual(
      fs.readFileSync(path.join(runtime, relative)),
      fs.readFileSync(path.join(original, relative)),
      relative,
    );
  }
  assert.equal(fs.existsSync(path.join(runtime, "src")), false);
  assert.equal(fs.existsSync(path.join(runtime, "LICENSE")), true);
  assert.ok(
    manifest.files
      .filter(({ path: file }) => file.startsWith("node_modules/zod/"))
      .every(({ path: file }) => !/\.d\.(?:cts|ts)$/.test(file)),
  );
  const pkg = JSON.parse(fs.readFileSync(path.join(runtime, "package.json"), "utf8"));
  assert.equal(pkg.types, undefined);
  const require = createRequire(path.join(destination, "package.json"));
  for (const [subpath, conditions] of Object.entries(pkg.exports)) {
    if (typeof conditions !== "object" || subpath.includes("*")) continue;
    assert.equal(conditions.types, undefined);
    assert.equal(conditions["@zod/source"], undefined);
    assert.ok(require(`zod${subpath === "." ? "" : subpath.slice(1)}`));
    assert.ok(await import(pathToFileURL(path.join(runtime, conditions.import)).href));
  }
  const { z } = await import(pathToFileURL(path.join(runtime, "index.js")).href);
  const schema = z.object({ enabled: z.boolean() });
  assert.equal(schema.safeParse({ enabled: true }).success, true);
  assert.equal(schema.safeParse({ enabled: "yes" }).success, false);
});

test("the packaged plugin registers admin-only login lifecycle RPCs without starting login", async (context) => {
  const destination = path.join(tempDir, "rpc-resource");
  prepareWeixinPluginResource({ source: sourceDir, destination });
  fs.cpSync(
    path.join(stageDir, "node_modules/openclaw"),
    path.join(destination, "node_modules/openclaw"),
    { recursive: true },
  );
  let fetches = 0;
  context.mock.method(globalThis, "fetch", async (url, options) => {
    fetches++;
    if (String(url).includes("get_bot_qrcode")) {
      return new Response(
        JSON.stringify({ qrcode: "rpc-code", qrcode_img_content: "https://example.test/rpc" }),
      );
    }
    return new Promise((_resolve, reject) => {
      options.signal.addEventListener(
        "abort",
        () => reject(new DOMException("Cancelled", "AbortError")),
        { once: true },
      );
    });
  });
  const entry = await import(pathToFileURL(path.join(destination, "dist/index.js")).href);
  const { weixinNativeQrLogin: qr } = await import(
    pathToFileURL(path.join(destination, "dist/src/channel.js")).href
  );
  let plugin;
  let cancel;
  entry.default.register({
    runtime: await createNativeRuntimeMock(destination),
    registerChannel: (registration) => {
      plugin = registration.plugin;
    },
    registerGatewayMethod: (method, handler, options) => {
      assert.ok(
        [
          "weixin.login.start",
          "weixin.login.wait",
          "weixin.login.cancel",
          "weixin.login.resume",
          "weixin.account.replace",
          "weixin.account.disconnect",
          "weixin.account.recover",
        ].includes(method),
      );
      assert.equal(options.scope, "operator.admin");
      if (method === "weixin.login.cancel") cancel = handler;
    },
  });
  assert.equal(fetches, 0);
  const invalid = [];
  cancel({ params: {}, respond: (...args) => invalid.push(args) });
  assert.equal(invalid[0][0], false);
  assert.equal(invalid[0][2].code, "INVALID_REQUEST");
  const start = await qr.loginWithQrStart({});
  const waiting = qr.loginWithQrWait({ sessionKey: start.sessionKey });
  const responses = [];
  cancel({ params: { sessionKey: start.sessionKey }, respond: (...args) => responses.push(args) });
  assert.deepEqual(responses[0], [true, { cancelled: true }]);
  const result = await waiting;
  assert.equal(result.connected, false);
  assert.equal(result.cancelled, true);
  assert.equal(fetches, 2);
});

test("packaged QR completion reports the committed canonical account and resumes after native registration", async (context) => {
  const destination = path.join(tempDir, "canonical-login-resource");
  prepareWeixinPluginResource({ source: sourceDir, destination });
  fs.cpSync(
    path.join(stageDir, "node_modules/openclaw"),
    path.join(destination, "node_modules/openclaw"),
    { recursive: true },
  );
  context.mock.method(
    globalThis,
    "fetch",
    async (url) =>
      new Response(
        JSON.stringify(
          String(url).includes("get_bot_qrcode")
            ? { qrcode: "canonical-code", qrcode_img_content: "https://example.test/qr" }
            : {
                status: "confirmed",
                bot_token: "fixture-token",
                ilink_bot_id: "CanonicalBot@im.bot",
                ilink_user_id: "fixture-owner@im.wechat",
              },
        ),
      ),
  );
  const entry = await import(pathToFileURL(path.join(destination, "dist/index.js")).href);
  const { weixinNativeQrLogin: qr } = await import(
    pathToFileURL(path.join(destination, "dist/src/channel.js")).href
  );
  const accounts = await import(
    pathToFileURL(path.join(destination, "dist/src/auth/accounts.js")).href
  );
  const config = await import(
    pathToFileURL(path.join(destination, "node_modules/openclaw/config-mutation.js")).href
  );
  config.reset({ unchanged: true });
  let plugin;
  let resume;
  const methods = new Map();
  entry.default.register({
    runtime: await createNativeRuntimeMock(destination),
    registerChannel: (registration) => {
      plugin = registration.plugin;
    },
    registerGatewayMethod: (method, handler, options) => {
      assert.equal(options.scope, "operator.admin");
      methods.set(method, handler);
      if (method === "weixin.login.resume") resume = handler;
    },
  });
  const registry = {};
  const loginContext = {
    getRuntimeConfig: () => config.config,
    getGatewayMethodRegistry: () => registry,
    isConfigReloadSettled: () => true,
  };
  const loginRequest = (params) => ({
    params,
    context: loginContext,
    hasCurrentClientAuthority: () => true,
    respond: () => assert.fail("Native QR login unexpectedly rejected its request"),
  });
  const start = await methods.get("weixin.login.start")(loginRequest({}));
  const result = await methods.get("weixin.login.wait")(
    loginRequest({ sessionKey: start.sessionKey }),
  );
  assert.equal(result.connected, true);
  assert.equal(result.accountId, "canonicalbot-im-bot");
  assert.deepEqual(accounts.listConfiguredWeixinAccountIds(), [result.accountId]);
  assert.equal(config.config.unchanged, true);
  assert.ok(Object.hasOwn(config.config.channels["openclaw-weixin"].accounts, result.accountId));
  assert.equal("botToken" in result, false);

  const calls = [];
  const replies = [];
  const gatewayContext = {
    startChannel: async (channel, accountId) => {
      calls.push({ channel, accountId });
      return new Map([[accountId, { status: "handed-off" }]]);
    },
    getRuntimeSnapshot: () => ({ channelAccounts: {} }),
  };
  await resume({ context: gatewayContext, respond: (...args) => replies.push(args) });
  assert.deepEqual(calls, [{ channel: "openclaw-weixin", accountId: result.accountId }]);
  assert.deepEqual(replies, [[true, { resumed: true }]]);

  replies.length = 0;
  gatewayContext.startChannel = async () =>
    new Map([[result.accountId, { status: "skipped", reason: "disabled" }]]);
  await resume({ context: gatewayContext, respond: (...args) => replies.push(args) });
  assert.equal(replies[0][0], false);
  assert.equal(replies[0][2].code, "UNAVAILABLE");

  replies.length = 0;
  gatewayContext.startChannel = async () =>
    new Map([[result.accountId, { status: "retry", reason: "task-owned" }]]);
  gatewayContext.getRuntimeSnapshot = () => ({
    channelAccounts: {
      "openclaw-weixin": { [result.accountId]: { accountId: result.accountId, running: true } },
    },
  });
  await resume({ context: gatewayContext, respond: (...args) => replies.push(args) });
  assert.deepEqual(replies, [[true, { resumed: true }]]);
  await accounts.disconnectWeixinAccount(result.accountId);

  replies.length = 0;
  await resume({
    context: {
      startChannel: () => {
        throw new Error("No account to start");
      },
    },
    respond: (...args) => replies.push(args),
  });
  assert.deepEqual(replies, [[true, { resumed: true }]]);

  const staleStart = await qr.loginWithQrStart({ force: true });
  await config.mutateConfigFile({
    mutate: (draft) => {
      draft.changedDuringLogin = true;
    },
  });
  await assert.rejects(
    () => qr.loginWithQrWait({ sessionKey: staleStart.sessionKey }),
    /Configuration changed/,
  );
  assert.deepEqual(accounts.listConfiguredWeixinAccountIds(), []);
});

test("the packaged channel can disconnect and create a fresh QR with native registration", async (context) => {
  const destination = path.join(tempDir, "disconnect-login-resource");
  prepareWeixinPluginResource({ source: sourceDir, destination });
  fs.cpSync(
    path.join(stageDir, "node_modules/openclaw"),
    path.join(destination, "node_modules/openclaw"),
    { recursive: true },
  );
  context.mock.method(
    globalThis,
    "fetch",
    async (url) =>
      new Response(
        JSON.stringify(
          String(url).includes("get_bot_qrcode")
            ? { qrcode: "fresh-code", qrcode_img_content: "https://example.test/fresh-qr" }
            : {
                status: "confirmed",
                bot_token: "fixture-new-token",
                ilink_bot_id: "NewBot@im.bot",
                ilink_user_id: "new-owner@im.wechat",
              },
        ),
      ),
  );
  const entry = await import(pathToFileURL(path.join(destination, "dist/index.js")).href);
  const { weixinNativeQrLogin: qr } = await import(
    pathToFileURL(path.join(destination, "dist/src/channel.js")).href
  );
  const accounts = await import(
    pathToFileURL(path.join(destination, "dist/src/auth/accounts.js")).href
  );
  const config = await import(
    pathToFileURL(path.join(destination, "node_modules/openclaw/config-mutation.js")).href
  );
  config.reset({ unchanged: true });
  let plugin;
  entry.default.register({
    runtime: await createNativeRuntimeMock(destination),
    registerChannel: (registration) => {
      plugin = registration.plugin;
    },
    registerGatewayMethod: () => undefined,
  });
  await accounts.replaceWeixinAccount({
    accountId: "old-bot",
    token: "fixture-old-token",
    userId: "old-owner@im.wechat",
  });
  assert.deepEqual(await plugin.gateway.logoutAccount({ accountId: "old-bot" }), {
    cleared: true,
    loggedOut: true,
  });
  assert.deepEqual(accounts.listConfiguredWeixinAccountIds(), []);

  const start = await qr.loginWithQrStart({ force: false });
  assert.equal(start.qrDataUrl, "https://example.test/fresh-qr");
  assert.ok(start.sessionKey);
  const result = await qr.loginWithQrWait({ sessionKey: start.sessionKey });
  assert.equal(result.connected, true);
  assert.equal(result.accountId, "newbot-im-bot");
  assert.deepEqual(accounts.listConfiguredWeixinAccountIds(), [result.accountId]);
  assert.equal(config.config.unchanged, true);
  assert.ok(Object.hasOwn(config.config.channels["openclaw-weixin"].accounts, result.accountId));
});
