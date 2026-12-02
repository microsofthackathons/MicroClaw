import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { BundledWindowsNodeFolder } from "./bundled-windows-node-host";

export const WINDOWS_NODE_MXC_INGRESS_RELEASE_CONTRACT = "microclaw.windows-ingress-release.v1";
export const WINDOWS_NODE_MXC_WEIXIN_MEDIA_POLICY_CONTRACT = "microclaw.windows-weixin-media.v1";
export const WINDOWS_NODE_MXC_WEIXIN_ENVIRONMENT_KEYS = [
  "MICROCLAW_MXC_INGRESS_RELEASE_PATH",
  "MICROCLAW_MXC_INGRESS_RELEASE_TOKEN",
  "MICROCLAW_MXC_WEIXIN_MEDIA_POLICY",
  "MICROCLAW_MXC_WEIXIN_REMOTE_APPROVAL_PIPE",
  "MICROCLAW_MXC_WEIXIN_REMOTE_APPROVAL_TOKEN",
] as const;

export function clearInheritedWindowsNodeMxcWeixinEnvironment(
  environment: Record<string, string>,
): void {
  for (const key of WINDOWS_NODE_MXC_WEIXIN_ENVIRONMENT_KEYS) delete environment[key];
}

export interface WindowsNodeMxcWeixinContext {
  gatewayGeneration: string;
  policyFingerprint: string;
  releasePath: string;
  releaseToken: string;
  inboundRoot: string;
  outboundTempRoot: string;
  mediaPolicyBase64: string;
  remoteApprovalPipe: string | null;
  remoteApprovalToken: string | null;
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function readJsonRecord(filePath: string): JsonRecord | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as JsonRecord)
      : null;
  } catch {
    return null;
  }
}

export function resolveStoredWindowsNodeMxcWeixinAccountPath(
  stateDir: string,
  accountId: string,
): string {
  const accountsDir = path.join(stateDir, "openclaw-weixin", "accounts");
  const primary = path.join(accountsDir, `${accountId}.json`);
  if (fs.existsSync(primary)) return primary;
  if (accountId.endsWith("-im-bot")) {
    return path.join(accountsDir, `${accountId.slice(0, -7)}@im.bot.json`);
  }
  if (accountId.endsWith("-im-wechat")) {
    return path.join(accountsDir, `${accountId.slice(0, -10)}@im.wechat.json`);
  }
  return primary;
}

/** Callers supply the native store reader; legacy credential JSON is never consulted. */
export async function readWindowsNodeMxcWeixinAllowedSenders(params: {
  accountId: string;
  readAllowFromStore(accountId: string): Promise<string[]>;
}): Promise<string[]> {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(params.accountId))
    throw new Error("Invalid native WeChat account");
  return [
    ...new Set(
      (await params.readAllowFromStore(params.accountId)).filter(
        (entry) => typeof entry === "string" && entry.trim(),
      ),
    ),
  ];
}

export async function preflightWindowsNodeMxcWeixinAuthorization(params: {
  stateDir: string;
  config: unknown;
  readAllowFromStore(accountId: string): Promise<string[]>;
}): Promise<{ migratedAccountIds: string[] }> {
  const root = asRecord(params.config);
  if (asRecord(asRecord(asRecord(root.plugins).entries)["openclaw-weixin"]).enabled !== true)
    return { migratedAccountIds: [] };
  const channel = asRecord(asRecord(root.channels)["openclaw-weixin"]);
  if (
    channel.accounts !== undefined &&
    (!channel.accounts || typeof channel.accounts !== "object" || Array.isArray(channel.accounts))
  )
    throw new Error("Invalid native WeChat account configuration");
  if (fs.existsSync(path.join(params.stateDir, "openclaw-weixin", "account-transition.json")))
    throw new Error("Native WeChat account recovery remains incomplete");
  const accounts = asRecord(channel.accounts);
  for (const [id, value] of Object.entries(accounts)) {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("Invalid native WeChat account entry");
    if (!/^[a-z0-9._-]{1,160}$/.test(id) || id.includes(".."))
      throw new Error("Invalid native WeChat account");
    if (channel.enabled === false || asRecord(value).enabled === false) continue;
    const allowed = await readWindowsNodeMxcWeixinAllowedSenders({
      accountId: id,
      readAllowFromStore: params.readAllowFromStore,
    });
    const account = readJsonRecord(
      resolveStoredWindowsNodeMxcWeixinAccountPath(params.stateDir, id),
    );
    const owner = typeof account?.userId === "string" ? account.userId.trim() : "";
    if (!owner || !allowed.includes(owner))
      throw new Error(
        "Native WeChat owner authorization is missing; sign in through the trusted account flow",
      );
  }
  return { migratedAccountIds: [] };
}

export function resolveWindowsNodeMxcWeixinMediaRoots(userDataPath: string): {
  inboundRoot: string;
  outboundTempRoot: string;
} {
  const mediaRoot = path.join(userDataPath, "mxc-weixin-media");
  return {
    inboundRoot: path.join(mediaRoot, "inbound"),
    outboundTempRoot: path.join(mediaRoot, "outbound-temp"),
  };
}

export function prepareWindowsNodeMxcWeixinContext(
  userDataPath: string,
  gatewayGeneration: string,
  policyFingerprint: string,
  folders: BundledWindowsNodeFolder[],
  provisionRemoteApprovalTransport = false,
): WindowsNodeMxcWeixinContext {
  if (!gatewayGeneration.trim()) throw new Error("Gateway generation is required");
  if (!/^[a-f0-9]{64}$/i.test(policyFingerprint)) {
    throw new Error("MXC policy fingerprint is invalid");
  }
  const { inboundRoot, outboundTempRoot } = resolveWindowsNodeMxcWeixinMediaRoots(userDataPath);
  fs.mkdirSync(inboundRoot, { recursive: true });
  fs.mkdirSync(outboundTempRoot, { recursive: true });
  const releasePath = path.join(userDataPath, "windows-node", "ingress-release.json");
  fs.rmSync(releasePath, { force: true });
  const releaseToken = randomBytes(32).toString("base64url");
  const approvedRoots = [
    ...folders.map((folder) => ({
      path: path.resolve(folder.path),
      access: folder.access,
      purpose: "selected-folder",
    })),
    {
      path: path.resolve(inboundRoot),
      access: "ro" as const,
      purpose: "weixin-inbound",
    },
  ];
  const mediaPolicyBase64 = Buffer.from(
    JSON.stringify({
      contract: WINDOWS_NODE_MXC_WEIXIN_MEDIA_POLICY_CONTRACT,
      gatewayGeneration,
      policyFingerprint: policyFingerprint.toLowerCase(),
      strictNoHostFallback: true,
      approvedRoots,
      inboundRoot: path.resolve(inboundRoot),
      outboundTempRoot: path.resolve(outboundTempRoot),
    }),
    "utf8",
  ).toString("base64");
  return {
    gatewayGeneration,
    policyFingerprint: policyFingerprint.toLowerCase(),
    releasePath,
    releaseToken,
    inboundRoot,
    outboundTempRoot,
    mediaPolicyBase64,
    remoteApprovalPipe: provisionRemoteApprovalTransport
      ? `\\\\.\\pipe\\microclaw-weixin-remote-approval-${process.pid}-${randomBytes(12).toString("hex")}`
      : null,
    remoteApprovalToken: provisionRemoteApprovalTransport
      ? randomBytes(32).toString("base64url")
      : null,
  };
}

export function getWindowsNodeMxcWeixinEnvironment(
  context: WindowsNodeMxcWeixinContext,
): Record<string, string> {
  const environment: Record<string, string> = {
    MICROCLAW_MXC_INGRESS_RELEASE_PATH: context.releasePath,
    MICROCLAW_MXC_INGRESS_RELEASE_TOKEN: context.releaseToken,
    MICROCLAW_MXC_WEIXIN_MEDIA_POLICY: context.mediaPolicyBase64,
  };
  if (context.remoteApprovalPipe && context.remoteApprovalToken) {
    environment.MICROCLAW_MXC_WEIXIN_REMOTE_APPROVAL_PIPE = context.remoteApprovalPipe;
    environment.MICROCLAW_MXC_WEIXIN_REMOTE_APPROVAL_TOKEN = context.remoteApprovalToken;
  }
  return environment;
}

export function releaseWindowsNodeMxcWeixinIngress(context: WindowsNodeMxcWeixinContext): void {
  const record = {
    contract: WINDOWS_NODE_MXC_INGRESS_RELEASE_CONTRACT,
    gatewayGeneration: context.gatewayGeneration,
    policyFingerprint: context.policyFingerprint,
    token: context.releaseToken,
    releasedAtUnixMs: Date.now(),
  };
  fs.mkdirSync(path.dirname(context.releasePath), { recursive: true });
  const temporary = `${context.releasePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(record), { encoding: "utf8", flag: "wx" });
  fs.renameSync(temporary, context.releasePath);
}

export function revokeWindowsNodeMxcWeixinIngress(
  context: WindowsNodeMxcWeixinContext | null,
): void {
  if (context) fs.rmSync(context.releasePath, { force: true });
}
