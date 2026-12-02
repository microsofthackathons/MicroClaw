import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { buildChannelConfigSchema } from "openclaw/plugin-sdk/channel-config-schema";

import { weixinPlugin, weixinNativeQrLogin, cancelNativeWeixinQrLogin } from "./src/channel.js";
import { assertHostCompatibility } from "./src/compat.js";
import { WeixinConfigSchema } from "./src/config/config-schema.js";
import {
  listConfiguredWeixinAccountIds,
  isActiveWeixinAccount,
  replaceWeixinAccount,
  disconnectWeixinAccount,
} from "./src/auth/accounts.js";
import { clearContextTokensForAccount } from "./src/messaging/inbound.js";
import { bindWeixinNativeState, createWeixinNativeState } from "./src/auth/native-state.js";
import { recoverWeixinAccountTransition } from "./src/auth/account-transition.js";

export default {
  id: "openclaw-weixin",
  name: "Weixin",
  description: "Weixin channel (getUpdates long-poll + sendMessage)",
  configSchema: buildChannelConfigSchema(WeixinConfigSchema),
  register(api: OpenClawPluginApi) {
    // Fail-fast: reject incompatible host versions before any side-effects.
    if (api.registrationMode !== "cli-metadata") {
      assertHostCompatibility(api.runtime?.version);
      bindWeixinNativeState(createWeixinNativeState(api.runtime));
    }

    api.registerChannel({ plugin: weixinPlugin });
    const qrHandler =
      (phase: "start" | "wait"): Parameters<OpenClawPluginApi["registerGatewayMethod"]>[1] =>
      async ({
        params,
        context,
        signal,
        assertHandlerCurrent,
        hasCurrentClientAuthority,
        respond,
      }) => {
        const allowed =
          phase === "start"
            ? ["channel", "accountId", "force", "verbose", "timeoutMs"]
            : ["channel", "accountId", "sessionKey", "timeoutMs"];
        if (
          Object.keys(params).some((key) => !allowed.includes(key)) ||
          (params.channel !== undefined && params.channel !== "openclaw-weixin") ||
          (params.accountId !== undefined && typeof params.accountId !== "string") ||
          (params.force !== undefined && typeof params.force !== "boolean") ||
          (params.verbose !== undefined && typeof params.verbose !== "boolean") ||
          (params.timeoutMs !== undefined &&
            (!Number.isInteger(params.timeoutMs) ||
              Number(params.timeoutMs) < 0 ||
              Number(params.timeoutMs) > 120_000)) ||
          (phase === "wait" && (typeof params.sessionKey !== "string" || !params.sessionKey.trim()))
        ) {
          respond(false, undefined, {
            code: "INVALID_REQUEST",
            message: "Invalid native WeChat login request",
          });
          return;
        }
        await recoverWeixinAccountTransition();
        const config = context.getRuntimeConfig();
        const registry = context.getGatewayMethodRegistry?.();
        const assertCurrent = () => {
          signal?.throwIfAborted();
          assertHandlerCurrent?.();
          if (
            hasCurrentClientAuthority?.() === false ||
            context.getRuntimeConfig() !== config ||
            context.getGatewayMethodRegistry?.() !== registry ||
            !context.isConfigReloadSettled()
          )
            throw new Error("Configuration changed during WeChat login; start a new login");
        };
        const request = {
          ...(typeof params.accountId === "string" ? { accountId: params.accountId } : {}),
          ...(typeof params.sessionKey === "string" ? { sessionKey: params.sessionKey } : {}),
          ...(typeof params.timeoutMs === "number" ? { timeoutMs: params.timeoutMs } : {}),
          ...(typeof params.force === "boolean" ? { force: params.force } : {}),
          ...(typeof params.verbose === "boolean" ? { verbose: params.verbose } : {}),
          assertCurrent,
        };
        try {
          assertCurrent();
          return phase === "start"
            ? await weixinNativeQrLogin.loginWithQrStart(request)
            : await weixinNativeQrLogin.loginWithQrWait(request);
        } catch (error) {
          if (
            error instanceof Error &&
            error.message.startsWith("Configuration changed during WeChat login")
          ) {
            respond(false, undefined, { code: "INVALID_REQUEST", message: error.message });
            return;
          }
          throw error;
        }
      };
    api.registerGatewayMethod("weixin.login.start", qrHandler("start"), {
      scope: "operator.admin",
      profileAccess: "independent",
    });
    api.registerGatewayMethod("weixin.login.wait", qrHandler("wait"), {
      scope: "operator.admin",
      profileAccess: "independent",
    });
    api.registerGatewayMethod(
      "weixin.account.replace",
      async ({ params }) => {
        if (
          typeof params.accountId !== "string" ||
          typeof params.token !== "string" ||
          typeof params.userId !== "string" ||
          (params.baseUrl !== undefined && typeof params.baseUrl !== "string") ||
          (params.expectedConfigHash !== undefined &&
            params.expectedConfigHash !== null &&
            typeof params.expectedConfigHash !== "string") ||
          Object.keys(params).some(
            (key) =>
              !["accountId", "token", "userId", "baseUrl", "expectedConfigHash"].includes(key),
          )
        )
          throw new Error("Invalid verified WeChat account payload");
        return replaceWeixinAccount(
          {
            accountId: params.accountId,
            token: params.token,
            userId: params.userId,
            ...(typeof params.baseUrl === "string" ? { baseUrl: params.baseUrl } : {}),
            ...(params.expectedConfigHash === null || typeof params.expectedConfigHash === "string"
              ? { expectedConfigHash: params.expectedConfigHash }
              : {}),
          },
          clearContextTokensForAccount,
        );
      },
      { scope: "operator.admin", profileAccess: "independent" },
    );
    api.registerGatewayMethod(
      "weixin.account.disconnect",
      async ({ params, context }) => {
        if (
          typeof params.accountId !== "string" ||
          Object.keys(params).some((key) => key !== "accountId")
        )
          throw new Error("Invalid WeChat account identity");
        const result = await disconnectWeixinAccount(
          params.accountId,
          clearContextTokensForAccount,
        );
        await context.stopChannel("openclaw-weixin", params.accountId);
        context.markChannelLoggedOut("openclaw-weixin", result.cleared, params.accountId);
        return result;
      },
      { scope: "operator.admin", profileAccess: "independent" },
    );
    api.registerGatewayMethod(
      "weixin.account.recover",
      async () => {
        await recoverWeixinAccountTransition();
        return { recovered: true };
      },
      { scope: "operator.admin", profileAccess: "independent" },
    );
    api.registerGatewayMethod(
      "weixin.login.resume",
      async ({ context, respond }) => {
        await recoverWeixinAccountTransition();
        const accountIds = listConfiguredWeixinAccountIds();
        if (accountIds.length === 0) {
          respond(true, { resumed: true });
          return;
        }
        if (accountIds.length !== 1 || !isActiveWeixinAccount(accountIds[0])) {
          respond(false, undefined, {
            code: "INVALID_REQUEST",
            message: "No single authenticated WeChat account to resume",
          });
          return;
        }
        try {
          const outcomes = await context.startChannel("openclaw-weixin", accountIds[0]);
          const running =
            context.getRuntimeSnapshot().channelAccounts?.["openclaw-weixin"]?.[accountIds[0]]
              ?.running === true;
          if (outcomes.get(accountIds[0])?.status !== "handed-off" && !running)
            throw new Error("WeChat channel did not accept the resume request");
          respond(true, { resumed: true });
        } catch (error) {
          respond(false, undefined, {
            code: "UNAVAILABLE",
            message: error instanceof Error ? error.message : String(error),
          });
        }
      },
      { scope: "operator.admin" },
    );
    api.registerGatewayMethod(
      "weixin.login.cancel",
      ({ params, respond }) => {
        if (typeof params.sessionKey !== "string" || !params.sessionKey.trim()) {
          respond(false, undefined, {
            code: "INVALID_REQUEST",
            message: "A QR session key is required",
          });
          return;
        }
        cancelNativeWeixinQrLogin(params.sessionKey);
        respond(true, { cancelled: true });
      },
      { scope: "operator.admin" },
    );
  },
};
