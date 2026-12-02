import { resolveChannelMessageIngress } from "openclaw/plugin-sdk/channel-ingress-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/core";

export async function resolveWeixinInboundAuthorization(params: {
  accountId: string;
  senderId: string;
  rawBody: string;
  config: OpenClawConfig;
  commands: {
    shouldComputeCommandAuthorized: (body: string, config: OpenClawConfig) => boolean;
  };
  allowFrom: string[];
}): Promise<{ senderAllowed: boolean; commandAuthorized: boolean | undefined }> {
  const shouldComputeCommand = params.commands.shouldComputeCommandAuthorized(
    params.rawBody,
    params.config,
  );

  // Keep MicroClaw's explicit sender authorization, including when the account
  // owner is known. Missing or revoked allowlists must never admit a message.
  if (!params.allowFrom.includes(params.senderId)) {
    return { senderAllowed: false, commandAuthorized: shouldComputeCommand ? false : undefined };
  }

  const ingress = await resolveChannelMessageIngress({
    channelId: "openclaw-weixin",
    accountId: params.accountId,
    identity: { primary: { normalize: (value) => value, sensitivity: "pii" } },
    subject: { stableId: params.senderId },
    conversation: { kind: "direct", id: params.senderId },
    event: { kind: "message", authMode: "inbound", mayPair: true },
    policy: { dmPolicy: "pairing", groupPolicy: "disabled" },
    readStoreAllowFrom: async () => params.allowFrom,
    ...(shouldComputeCommand
      ? { command: { allowTextCommands: true, hasControlCommand: true } }
      : {}),
  });

  return {
    senderAllowed: ingress.senderAccess.allowed,
    commandAuthorized: shouldComputeCommand ? ingress.commandAccess.authorized : undefined,
  };
}
