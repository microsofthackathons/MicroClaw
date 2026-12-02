import { createPinia } from "pinia";
import { config as testUtilsConfig, flushPromises, shallowMount } from "@vue/test-utils";
import { createMemoryHistory, createRouter } from "vue-router";
import { defineComponent, h, inject, isProxy } from "vue";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ElMessage, ElMessageBox, ElSwitch } from "element-plus";
import App from "./App.vue";
import SettingsView from "@/views/SettingsView.vue";
import GatewayLoading from "@/components/GatewayLoading.vue";
import PermissionDialog from "@/components/PermissionDialog.vue";
import ChatMessageList from "@/components/chat/ChatMessageList.vue";
import ChatView from "@/views/ChatView.vue";
import { createBrowserOpenClawMock } from "@/browser-openclaw";
import { useGatewayStore } from "@/stores/gateway";
import { useChatStore } from "@/stores/chat";
import { agentRunLifecycleEvent } from "../../src/chat-run-lifecycle";
import { GatewayClient } from "../../src/gateway-client";
import { GatewaySessionObserver } from "../../src/gateway-session-observer";
import {
  forwardGatewaySessionUpdate,
  CHAT_SESSION_UPDATE_CHANNEL,
} from "../../src/chat-session-update";
// @ts-expect-error The pinned Gateway fixture executes external ESM in a separate Node process.
import { runPinnedSessionFixture } from "../../integration/pinned-session-fixture.mjs";
// @ts-expect-error The pinned runtime fixture executes the actual SDK constructors in isolated Node.
import { runPinnedChatRuntimeFixture } from "../../integration/pinned-chat-runtime-fixture.mjs";
import { planWeixinRemoteApprovalNativeTransition } from "../../src/windows-node-mxc-weixin-remote-approval-consent";
import type { WeixinRemoteApprovalActivationOptions } from "../../src/windows-node-mxc-weixin-remote-approval-activation";
import { windowsNodeMxcLifecycleStateKey } from "@/windows-node-mxc-lifecycle";

type MxcStatus = Awaited<ReturnType<OpenClawAPI["windowsNodeMxc"]["getStatus"]>>;
type LifecycleState = MxcStatus["lifecycleState"];
const LifecycleConsumer = defineComponent({
  setup() {
    const state = inject(windowsNodeMxcLifecycleStateKey);
    return () => h("span", { "data-testid": "lifecycle-consumer" }, state?.value?.phase ?? "");
  },
});

describe("App MXC loading gate with the real Gateway store", () => {
  let lifecycle: (state: LifecycleState) => void;
  let serviceReady: () => void;
  let gatewayStatus: Parameters<OpenClawAPI["gateway"]["onStatus"]>[0];
  let status: MxcStatus;
  let sequence: number;
  let displayStatus: Parameters<OpenClawAPI["windowsNodeMxc"]["onDisplayStatus"]>[0];
  let wrapper: ReturnType<typeof shallowMount>;
  let nativeOptions: WeixinRemoteApprovalActivationOptions;
  let approvalRequest: Parameters<OpenClawAPI["windowsNodeMxc"]["onApprovalRequest"]>[0];
  let approvalResolved: Parameters<OpenClawAPI["windowsNodeMxc"]["onApprovalResolved"]>[0];
  let approvalProcessing: Parameters<OpenClawAPI["windowsNodeMxc"]["onApprovalProcessing"]>[0];
  const persist = vi.fn();
  let chatEvent: Parameters<OpenClawAPI["chat"]["onEvent"]>[0];
  let toolEvent: Parameters<OpenClawAPI["chat"]["onToolEvent"]>[0];
  let activityWrapper: ReturnType<typeof shallowMount> | undefined;

  beforeEach(async () => {
    vi.spyOn(ElMessageBox, "confirm").mockResolvedValue("confirm" as never);
    testUtilsConfig.global.components.ElSwitch = ElSwitch;
    vi.useFakeTimers();
    activityWrapper = undefined;
    window.matchMedia = vi.fn().mockReturnValue({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    window.openclaw = createBrowserOpenClawMock();
    vi.spyOn(window.openclaw.windowsNodeMxc, "onApprovalProcessing").mockImplementation(
      (callback) => {
        approvalProcessing = callback;
        return vi.fn();
      },
    );
    vi.spyOn(window.openclaw.chat, "onEvent").mockImplementation((callback) => {
      chatEvent = callback;
      return vi.fn();
    });
    vi.spyOn(window.openclaw.chat, "onToolEvent").mockImplementation((callback) => {
      toolEvent = callback;
      return vi.fn();
    });
    vi.spyOn(window.openclaw.chat, "onSessionUpdate").mockReturnValue(vi.fn());
    vi.spyOn(window.openclaw.windowsNodeMxc, "respondApproval").mockResolvedValue(undefined);
    status = await window.openclaw.windowsNodeMxc.getStatus();
    status.fullAvailability = {
      available: true,
      summary: "Available",
      blockers: [],
      remediation: [],
    };
    if (!status.probe) throw new Error("Expected a verified browser fixture probe");
    status.probe = {
      ...status.probe,
      outcome: "supported",
      tier: "base-container",
      degraded: false,
      reason: null,
    };
    sequence = 0;
    vi.spyOn(window.openclaw.windowsNodeMxc, "getStatus").mockImplementation(async () => status);
    vi.spyOn(window.openclaw.windowsNodeMxc, "onLifecycleState").mockImplementation((callback) => {
      lifecycle = callback;
      return vi.fn();
    });
    const displayListeners = new Set<typeof displayStatus>();
    displayStatus = (snapshot) => {
      for (const listener of displayListeners) listener(snapshot);
    };
    vi.spyOn(window.openclaw.windowsNodeMxc, "onDisplayStatus").mockImplementation((callback) => {
      displayListeners.add(callback);
      return () => displayListeners.delete(callback);
    });
    vi.spyOn(window.openclaw.gateway, "onServiceReady").mockImplementation((callback) => {
      serviceReady = callback;
      return vi.fn();
    });
    vi.spyOn(window.openclaw.gateway, "onStatus").mockImplementation((callback) => {
      gatewayStatus = callback;
      return vi.fn();
    });
    vi.spyOn(window.openclaw.windowsNodeMxc, "onApprovalRequest").mockImplementation((callback) => {
      approvalRequest = callback;
      return vi.fn();
    });
    vi.spyOn(window.openclaw.windowsNodeMxc, "onApprovalResolved").mockImplementation(
      (callback) => {
        approvalResolved = callback;
        return vi.fn();
      },
    );
    vi.spyOn(window.openclaw.settings, "get").mockResolvedValue({
      ...(await window.openclaw.settings.get()),
      language: "en-US",
    });
    nativeOptions = {
      weixinEnabled: true,
      linkedAccountCount: 1,
      authenticatedAccountCount: 1,
      invariantState: "single",
      account: { accountId: "exact-bot", userId: "exact-user@im.wechat" },
      enableAvailable: true,
      unavailableReason: null,
    };
    persist.mockReset();
  });

  afterEach(() => {
    delete testUtilsConfig.global.components.ElSwitch;
    wrapper?.unmount();
    activityWrapper?.unmount();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("opens initial setup instead of waiting for a Gateway when no configuration exists", async () => {
    vi.spyOn(window.openclaw.config, "initialSetupRequired").mockResolvedValue(true);
    vi.spyOn(window.openclaw.gateway, "isServiceReady").mockResolvedValue(false);
    const SetupFixture = defineComponent({
      name: "SetupFixture",
      render: () => h("div", { "data-testid": "initial-setup" }, "Initial setup"),
    });
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/chat", component: defineComponent({ render: () => h("div") }) },
        { path: "/setup", component: SetupFixture },
      ],
    });
    await router.push("/chat");
    wrapper = shallowMount(App, {
      global: {
        plugins: [createPinia(), router],
        stubs: { RouterView: false, SetupFixture: false, GatewayLoading: false },
      },
    });
    await flushPromises();
    expect(router.currentRoute.value.path).toBe("/setup");
    expect(wrapper.find('[data-testid="initial-setup"]').exists()).toBe(true);
    expect(wrapper.findComponent(GatewayLoading).exists()).toBe(false);
  });

  async function mountReadyApp(realPermissionDialog = false) {
    const pinia = createPinia();
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/settings/:section", name: "settings", component: SettingsView }],
    });
    await router.push("/settings/security");
    wrapper = shallowMount(App, {
      global: {
        plugins: [pinia, router],
        stubs: {
          SidePanel: LifecycleConsumer,
          PermissionDialog: !realPermissionDialog,
          RouterView: false,
          SettingsView: false,
          GatewayLoading: false,
          ElSwitch: {
            name: "ElSwitch",
            props: ["modelValue", "loading", "disabled"],
            emits: ["update:modelValue"],
            template:
              '<button :disabled="disabled" @click="$emit(\'update:modelValue\', !modelValue)"/>',
          },
          ElRadio: true,
          ElRadioGroup: true,
          ElButton: {
            props: ["disabled", "loading"],
            emits: ["click"],
            template: '<button :disabled="disabled" @click="$emit(\'click\')"><slot/></button>',
          },
          ElOption: true,
          ElSelect: true,
          ElInput: true,
          ElDialog: {
            props: ["modelValue"],
            template: '<div v-if="modelValue"><slot/><slot name="footer"/></div>',
          },
        },
      },
    });
    await flushPromises();
    await vi.advanceTimersByTimeAsync(650);
    await flushPromises();
    const gateway = useGatewayStore(pinia);
    const chat = useChatStore(pinia);
    chat.wsConnected = true;
    expect(gateway.ready).toBe(true);
    expect(wrapper.find(".app-layout").exists()).toBe(true);
    return { gateway, chat, pinia, router };
  }

  async function requestFullActivation() {
    const settings = wrapper.findComponent(SettingsView);
    if (!settings.findComponent({ name: "ElSwitch" }).props("modelValue")) {
      await settings.get('[data-testid="mxc-sandbox-toggle"]').trigger("click");
    }
    await settings.get('[data-testid="mxc-apply-changes"]').trigger("click");
    await flushPromises();
    expect(settings.text()).not.toContain("Remote command approval");
  }

  it.each([
    "updating-folders",
    "updating-consent",
    "updating-model",
    "connecting-weixin",
    "disconnecting-weixin",
  ] as const)("keeps the connected app visible during %s", async (phase) => {
    const { gateway, chat } = await mountReadyApp();
    const epoch = gateway.readinessEpoch;
    status.lifecycleState = {
      phase,
      detail: null,
      updatedAt: new Date().toISOString(),
    };
    lifecycle(status.lifecycleState);
    await flushPromises();
    expect(gateway.readinessEpoch).toBe(epoch);
    expect(chat.wsConnected).toBe(true);
    expect(wrapper.find(".app-layout").exists()).toBe(true);
  });

  it("shows loading only while enabling MXC and invalidates stale approvals", async () => {
    const { gateway, chat } = await mountReadyApp();
    const epoch = gateway.readinessEpoch;
    const settingsInstance = wrapper.findComponent(SettingsView).vm.$.uid;
    status = { ...status, requestedMode: "full", desiredEnabled: true };
    emitPhase("active");
    await approvalRequest(permission("before-switch"));
    await flushPromises();
    expect(wrapper.findComponent(PermissionDialog).props("request")?.requestId).toBe(
      "before-switch",
    );

    for (const phase of ["disabling", "starting-standard"] as const) {
      emitPhase(phase);
      await flushPromises();
      expect(wrapper.findComponent(GatewayLoading).exists()).toBe(false);
      expect(wrapper.find(".app-layout").attributes("style") ?? "").not.toContain("display: none");
      expect(gateway.ready).toBe(true);
      expect(chat.wsConnected).toBe(true);
    }
    expect(wrapper.findComponent(PermissionDialog).props("request")).toBeNull();
    await approvalRequest(permission("late-old-approval"));
    await flushPromises();
    expect(wrapper.findComponent(PermissionDialog).props("request")).toBeNull();

    status = { ...status, requestedMode: "off", desiredEnabled: false };
    emitPhase("idle");
    await approvalRequest(permission("off-approval"));
    await flushPromises();
    expect(wrapper.findComponent(PermissionDialog).props("request")?.requestId).toBe(
      "off-approval",
    );
    for (const phase of ["validating", "locking", "starting-locked", "promoting-active"] as const) {
      emitPhase(phase);
      await flushPromises();
      expect(wrapper.findComponent(SettingsView).exists()).toBe(true);
      expect(wrapper.findComponent(SettingsView).vm.$.uid).toBe(settingsInstance);
      expect(wrapper.findComponent(GatewayLoading).exists()).toBe(true);
      expect(wrapper.find(".app-layout").attributes("style")).toContain("display: none");
      expect(gateway.ready).toBe(true);
      expect(chat.wsConnected).toBe(true);
    }
    expect(wrapper.findComponent(PermissionDialog).props("request")).toBeNull();
    status = { ...status, requestedMode: "full", desiredEnabled: true };
    emitPhase("active");
    await flushPromises();
    expect(gateway.readinessEpoch).toBe(epoch);
    expect(wrapper.findComponent(GatewayLoading).exists()).toBe(false);
    expect(wrapper.find(".app-layout").attributes("style") ?? "").not.toContain("display: none");
    expect(wrapper.findComponent(SettingsView).vm.$.uid).toBe(settingsInstance);
  });

  it("does not reopen loading for a stale activation event after returning to Off", async () => {
    const { gateway } = await mountReadyApp();
    emitPhase("validating");
    await flushPromises();
    expect(wrapper.findComponent(GatewayLoading).exists()).toBe(true);
    emitPhase("idle");
    await flushPromises();
    lifecycle({
      phase: "validating",
      detail: null,
      updatedAt: new Date(500).toISOString(),
    });
    await flushPromises();
    expect(gateway.ready).toBe(true);
    expect(wrapper.findComponent(GatewayLoading).exists()).toBe(false);
    expect(wrapper.find(".app-layout").attributes("style") ?? "").not.toContain("display: none");
  });

  it("still shows the startup page for a genuine Gateway restart", async () => {
    const { gateway, chat } = await mountReadyApp();
    gateway.status = "running";
    gatewayStatus("restarting");
    await flushPromises();
    expect(gateway.ready).toBe(false);
    expect(chat.wsConnected).toBe(false);
    expect(wrapper.findComponent(GatewayLoading).exists()).toBe(true);
  });

  it("finishes initial startup when service readiness arrived during a mode transition", async () => {
    status.lifecycleState = {
      phase: "starting-locked",
      detail: null,
      updatedAt: new Date(0).toISOString(),
    };
    vi.spyOn(window.openclaw.gateway, "isServiceReady").mockResolvedValue(true);
    const pinia = createPinia();
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/chat", component: defineComponent({ render: () => h("div") }) }],
    });
    await router.push("/chat");
    wrapper = shallowMount(App, {
      global: { plugins: [pinia, router], stubs: { GatewayLoading: false } },
    });
    await flushPromises();
    await vi.advanceTimersByTimeAsync(650);
    expect(useGatewayStore(pinia).ready).toBe(false);

    emitPhase("active");
    await flushPromises();
    await vi.advanceTimersByTimeAsync(650);
    await flushPromises();
    expect(useGatewayStore(pinia).ready).toBe(true);
  });

  it("provides lifecycle events to descendants without accepting stale status snapshots", async () => {
    await mountReadyApp();
    lifecycle({
      phase: "connecting-weixin",
      detail: null,
      updatedAt: new Date(1_000).toISOString(),
    });
    await flushPromises();
    expect(wrapper.get('[data-testid="lifecycle-consumer"]').text()).toBe("connecting-weixin");

    lifecycle({
      phase: "active",
      detail: null,
      updatedAt: new Date(2_000).toISOString(),
    });
    await flushPromises();
    expect(wrapper.get('[data-testid="lifecycle-consumer"]').text()).toBe("active");
  });

  it("uses display snapshots instead of fresh inspections for transient lifecycle phases", async () => {
    await mountReadyApp();
    const calls = vi.mocked(window.openclaw.windowsNodeMxc.getStatus).mock.calls.length;
    emitPhase("disabling");
    emitPhase("starting-standard");
    await flushPromises();
    expect(window.openclaw.windowsNodeMxc.getStatus).toHaveBeenCalledTimes(calls);
  });

  it("keeps the current page visible across Off transitions and pending status refreshes", async () => {
    const { gateway, chat } = await mountReadyApp();
    status = { ...status, requestedMode: "full", desiredEnabled: true };
    emitPhase("active");
    await flushPromises();
    emitPhase("disabling");
    await flushPromises();
    expect(gateway.ready).toBe(true);
    expect(chat.wsConnected).toBe(true);
    expect(wrapper.findComponent(SettingsView).exists()).toBe(true);

    displayStatus({ status: null, verifiedAt: null, refreshing: false, error: "Status failed" });
    await flushPromises();
    expect(gateway.lastError).toContain("MXC status: Status failed");
    expect(gateway.ready).toBe(true);

    status = { ...status, requestedMode: "off", desiredEnabled: false };
    emitPhase("idle");
    displayStatus({
      status,
      verifiedAt: 200,
      refreshing: false,
      error: null,
    });
    serviceReady();
    await flushPromises();
    await vi.advanceTimersByTimeAsync(650);
    await flushPromises();
    expect(gateway.ready).toBe(true);
    expect(wrapper.find(".app-layout").exists()).toBe(true);
  });

  it.skipIf(!process.env.MICROCLAW_OPENCLAW_TEST_PACKAGE_DIR)(
    "shows actual pinned session events through GatewayClient and main notifications before the terminal reply",
    async () => {
      const fixture = runPinnedSessionFixture();
      const ipc = new EventEmitter();
      vi.mocked(window.openclaw.chat.onSessionUpdate).mockImplementation((callback) => {
        const handler = (_event: unknown, payload: { sessionKey: string }) => callback(payload);
        ipc.on(CHAT_SESSION_UPDATE_CHANNEL, handler);
        return () => {
          ipc.removeListener(CHAT_SESSION_UPDATE_CHANNEL, handler);
        };
      });
      const observer = new GatewaySessionObserver(async (method, params) => {
        if (method === "sessions.subscribe") return fixture.catalog.payload;
        expect(method).toBe("sessions.messages.subscribe");
        expect(params).toEqual(fixture.params);
        return fixture.ack.payload;
      });
      await observer.select(fixture.params.key);
      await observer.connect();
      const client = Object.create(GatewayClient.prototype) as GatewayClient;
      Object.assign(client, {
        sessionObserver: observer,
        sessionTitleWaiters: new Map(),
        opts: {
          onEvent: (event: { event: string; payload?: unknown }) =>
            forwardGatewaySessionUpdate(event, (channel, payload) =>
              ipc.emit(channel, {}, payload),
            ),
        },
      });
      const receive = (event: unknown) => client["handleMessage"](JSON.stringify(event));
      const key = "agent:main:main";
      const runId = "external-phone-run";
      const history = vi.spyOn(window.openclaw.chat, "loadHistory").mockResolvedValue({
        sessionKey: key,
        messages: [],
        sessionInfo: { key, hasActiveRun: false, activeRunIds: [] },
      });
      const observe = vi.spyOn(window.openclaw.chat, "observeSession");
      const { gateway, chat } = await mountReadyApp();
      await flushPromises();
      const epoch = gateway.readinessEpoch;
      expect(observe).toHaveBeenCalledWith(key);
      history.mockResolvedValue(fixture.history);
      receive(fixture.events[0]);
      await flushPromises();
      expect(chat.messages).toHaveLength(1);
      expect(chat.messages[0].role).toBe("user");
      expect(chat.streaming).toBe(true);
      expect(chat.chatRunId).toBe(runId);
      approvalRequest(permission("phone-approval-wait"));
      await flushPromises();
      expect(chat.streaming).toBe(true);
      expect(chat.messages.some((message) => message.role === "assistant")).toBe(false);
      receive(fixture.events[1]);
      await flushPromises();
      expect(chat.messages).toHaveLength(1);
      const calls = history.mock.calls.length;
      receive({
        ...fixture.events[0],
        payload: { ...fixture.events[0].payload, sessionKey: "agent:other:main", agentId: "other" },
      });
      await flushPromises();
      expect(history).toHaveBeenCalledTimes(calls);
      expect(gateway.ready).toBe(true);
      expect(gateway.readinessEpoch).toBe(epoch);
      expect(wrapper.findComponent(GatewayLoading).exists()).toBe(false);
      history.mockResolvedValue({
        sessionKey: key,
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: "Phone folder request" }],
            timestamp: 1000,
          },
          { role: "assistant", content: [{ type: "text", text: "Completed" }], timestamp: 2000 },
        ],
        sessionInfo: { key, hasActiveRun: false, activeRunIds: [] },
      });
      receive(fixture.events[1]);
      await flushPromises();
      expect(chat.messages).toHaveLength(2);
      expect(chat.streaming).toBe(false);
    },
    45_000,
  );

  it.skipIf(!process.env.MICROCLAW_OPENCLAW_TEST_PACKAGE_DIR)(
    "hydrates the inbound user before final output for actual SDK unknown-ID histories through App and the main event bridge",
    async () => {
      const fixture = runPinnedChatRuntimeFixture();
      const ipc = new EventEmitter();
      vi.mocked(window.openclaw.chat.onSessionUpdate).mockImplementation((callback) => {
        const handler = (_event: unknown, payload: { sessionKey: string }) => callback(payload);
        ipc.on(CHAT_SESSION_UPDATE_CHANNEL, handler);
        return () => {
          ipc.removeListener(CHAT_SESSION_UPDATE_CHANNEL, handler);
        };
      });
      const observer = new GatewaySessionObserver(async (method) =>
        method === "sessions.subscribe"
          ? { subscribed: true }
          : { subscribed: true, key: fixture.key, agentId: "main" },
      );
      await observer.select(fixture.key);
      await observer.connect();
      const client = Object.create(GatewayClient.prototype) as GatewayClient;
      Object.assign(client, {
        sessionObserver: observer,
        sessionTitleWaiters: new Map(),
        opts: {
          onEvent: (event: { event: string; payload?: unknown }) =>
            forwardGatewaySessionUpdate(event, (channel, payload) =>
              ipc.emit(channel, {}, payload),
            ),
        },
      });
      const receive = (event: unknown) => client["handleMessage"](JSON.stringify(event));
      const idle = fixture.records.find((record: { name: string }) => record.name === "idle");
      const history = vi.spyOn(window.openclaw.chat, "loadHistory").mockResolvedValue(idle.history);
      const { gateway, chat } = await mountReadyApp();
      await flushPromises();
      const epoch = gateway.readinessEpoch;
      for (const record of fixture.records) {
        if (
          !record.history.sessionInfo.hasActiveRun ||
          Object.hasOwn(record.history.sessionInfo, "activeRunIds")
        )
          continue;
        history.mockResolvedValue(record.history);
        receive(record.event);
        await flushPromises();
        expect(chat.lastError).toBeNull();
        expect(chat.messages).toHaveLength(1);
        expect(chat.messages[0].role).toBe("user");
        expect(chat.messages.some((message) => message.role === "assistant")).toBe(false);
        expect(chat.streaming).toBe(true);
        expect(chat.chatRunId).toBeNull();
        expect(gateway.ready).toBe(true);
        expect(gateway.readinessEpoch).toBe(epoch);
        expect(wrapper.findComponent(GatewayLoading).exists()).toBe(false);
        history.mockResolvedValue(idle.history);
        await chat.recoverAfterReconnect();
        expect(chat.streaming).toBe(false);
        expect(chat.lastError).toBeNull();
      }
    },
    45_000,
  );

  it("routes actual external lifecycle through App+Pinia without a renderer send or global loader", async () => {
    const { gateway, chat } = await mountReadyApp();
    const key = "agent:main:main";
    chat.setMainSessionKey(key);
    const start = agentRunLifecycleEvent({
      stream: "lifecycle",
      sessionKey: key,
      runId: "wechat-run",
      data: { phase: "start" },
    });
    const end = agentRunLifecycleEvent({
      stream: "lifecycle",
      sessionKey: key,
      runId: "wechat-run",
      data: { phase: "end" },
    });
    if (!start || !end) throw new Error("Invalid lifecycle fixture");
    chatEvent(start);
    expect(chat.streaming).toBe(true);
    expect(chat.chatRunId).toBe("wechat-run");
    expect(chat.messages).toEqual([]);
    expect(gateway.ready).toBe(true);
    expect(wrapper.findComponent(GatewayLoading).exists()).toBe(false);
    chatEvent(end);
    await flushPromises();
    expect(chat.streaming).toBe(false);
    expect(chat.lastError).toBeNull();
    expect(gateway.ready).toBe(true);
  });

  function useNativeMainBridge(readOptions = () => nativeOptions) {
    return vi
      .spyOn(window.openclaw.windowsNodeMxc, "setEnabled")
      .mockImplementation(async (params) => {
        expect(isProxy(params)).toBe(false);
        const request = structuredClone(params);
        const requestedMode = request.enabled ? "full" : "off";
        const transition = await planWeixinRemoteApprovalNativeTransition({
          request,
          currentMode: status.requestedMode,
          requestedMode,
          currentConfiguration: { enabled: false, owner: null },
          readOptions,
        });
        persist(transition.plan);
        status = { ...status, requestedMode, desiredEnabled: request.enabled };
        return status;
      });
  }

  function emitPhase(phase: LifecycleState["phase"], detail: string | null = null) {
    status = {
      ...status,
      lifecycleState: { phase, detail, updatedAt: new Date(++sequence * 1000).toISOString() },
    };
    lifecycle(status.lifecycleState);
  }

  it.each(["retry", "disable-mxc"] as const)(
    "does not optimistically change readiness after a loading-screen %s request",
    async (action) => {
      const { gateway, chat } = await mountReadyApp();
      gateway.resetReady();
      chat.wsConnected = false;
      status = { ...status, requestedMode: "full", desiredEnabled: true };
      emitPhase("locking");
      await flushPromises();
      emitPhase("failed", "Protection needs recovery");
      await flushPromises();
      const epoch = gateway.readinessEpoch;
      const connected = chat.wsConnected;
      const setEnabled = vi
        .spyOn(window.openclaw.windowsNodeMxc, "setEnabled")
        .mockResolvedValue(status);
      const restart = vi.spyOn(window.openclaw.gateway, "restart").mockResolvedValue(undefined);
      wrapper.findComponent(GatewayLoading).vm.$emit(action);
      await flushPromises();
      if (action === "retry") {
        expect(restart).toHaveBeenCalledExactlyOnceWith({ reason: "startup-retry" });
        expect(setEnabled).not.toHaveBeenCalled();
      } else {
        expect(setEnabled).toHaveBeenCalledExactlyOnceWith({ enabled: false });
        expect(restart).not.toHaveBeenCalled();
      }
      expect(gateway.readinessEpoch).toBe(epoch);
      expect(chat.wsConnected).toBe(connected);
      expect(gateway.ready).toBe(false);
      expect(wrapper.findComponent(GatewayLoading).exists()).toBe(true);
    },
  );

  it("retries a stopped locked Gateway without changing the configured containment mode", async () => {
    const { gateway, chat } = await mountReadyApp();
    gateway.resetReady();
    chat.wsConnected = false;
    status = { ...status, requestedMode: "full", desiredEnabled: true, effectiveEnabled: false };
    emitPhase("locked", "Contained smoke timed out");
    await flushPromises();
    const setEnabled = vi
      .spyOn(window.openclaw.windowsNodeMxc, "setEnabled")
      .mockRejectedValue(
        new Error("Wait for the managed Gateway and Windows node to become ready"),
      );
    const restart = vi
      .spyOn(window.openclaw.gateway, "restart")
      .mockRejectedValueOnce(new Error("Readiness still unavailable"))
      .mockResolvedValue(undefined);
    wrapper.findComponent(GatewayLoading).vm.$emit("retry");
    await flushPromises();
    expect(restart).toHaveBeenCalledExactlyOnceWith({ reason: "startup-retry" });
    expect(setEnabled).not.toHaveBeenCalled();
    expect(gateway.ready).toBe(false);
    expect(chat.wsConnected).toBe(false);
    expect(gateway.lastError).toContain("Readiness still unavailable");
    expect(status.requestedMode).toBe("full");
    wrapper.findComponent(GatewayLoading).vm.$emit("retry");
    await flushPromises();
    expect(restart).toHaveBeenCalledTimes(2);
    expect(gateway.ready).toBe(false);
  });

  it.each([
    "Wait for the managed Gateway startup or restart to finish",
    "Another Windows Node + MXC lifecycle operation is already in progress",
  ])(
    "keeps the live ordinary route ready before mutation and on early rejection: %s",
    async (reason) => {
      let reject!: (error: Error) => void;
      const setEnabled = vi
        .spyOn(window.openclaw.windowsNodeMxc, "setEnabled")
        .mockImplementation((params) => {
          structuredClone(params);
          return new Promise((_, rejectPromise) => {
            reject = rejectPromise;
          });
        });
      const errorMessage = vi.spyOn(ElMessage, "error");
      const { gateway, chat } = await mountReadyApp();
      const epoch = gateway.readinessEpoch;
      await requestFullActivation();
      expect(setEnabled).toHaveBeenCalledOnce();
      expect(gateway.ready).toBe(true);
      expect(chat.wsConnected).toBe(true);
      expect(gateway.readinessEpoch).toBe(epoch);
      expect(wrapper.findComponent(GatewayLoading).exists()).toBe(false);
      reject(new Error(reason));
      await flushPromises();
      expect(errorMessage).toHaveBeenCalledWith(reason);
      expect(gateway.ready).toBe(true);
      expect(chat.wsConnected).toBe(true);
      expect(wrapper.findComponent(SettingsView).exists()).toBe(true);
      await requestFullActivation();
      expect(setEnabled).toHaveBeenCalledTimes(2);
    },
  );

  it("applies without a popup and auto-enrolls the eligible owner without durable consent", async () => {
    const confirmation = vi.spyOn(ElMessageBox, "confirm");
    const bridge = useNativeMainBridge();
    await mountReadyApp();
    await requestFullActivation();
    expect(bridge).toHaveBeenCalledExactlyOnceWith({ enabled: true });
    expect(confirmation).not.toHaveBeenCalled();
    expect(persist).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        action: "persist",
        configuration: {
          enabled: true,
          owner: expect.objectContaining({
            accountId: "exact-bot",
            userId: "exact-user@im.wechat",
            boundAt: expect.any(String),
          }),
        },
      }),
    );
  });

  it.each(["none", "multiple", "invalid", "disabled"] as const)(
    "applies sandboxing and persists remote approvals disabled for %s canonical state",
    async (state) => {
      nativeOptions = {
        ...nativeOptions,
        weixinEnabled: state !== "disabled",
        invariantState: state === "disabled" ? "single" : state,
        account: null,
        enableAvailable: false,
      };
      useNativeMainBridge();
      await mountReadyApp();
      await requestFullActivation();
      expect(persist).toHaveBeenCalledExactlyOnceWith({
        action: "persist",
        configuration: { enabled: false, owner: null },
      });
    },
  );

  it("does not enroll a replacement identity or reset readiness before lifecycle mutation", async () => {
    useNativeMainBridge(
      vi
        .fn()
        .mockReturnValueOnce(nativeOptions)
        .mockReturnValue({
          ...nativeOptions,
          account: { accountId: "replacement-bot", userId: "replacement-user" },
        }),
    );
    const errorMessage = vi.spyOn(ElMessage, "error");
    const { gateway, chat } = await mountReadyApp();
    const epoch = gateway.readinessEpoch;
    await requestFullActivation();
    expect(errorMessage).not.toHaveBeenCalled();
    expect(persist).toHaveBeenCalledExactlyOnceWith({
      action: "persist",
      configuration: { enabled: false, owner: null },
    });
    expect(gateway.readinessEpoch).toBe(epoch);
    expect(gateway.ready).toBe(true);
    expect(chat.wsConnected).toBe(true);
    expect(wrapper.findComponent(GatewayLoading).exists()).toBe(false);
    expect(wrapper.findComponent(SettingsView).exists()).toBe(true);
  });

  it("rejects a spoofed renderer owner instead of skipping native authority", async () => {
    useNativeMainBridge();
    const request = {
      enabled: true,
      remoteApproval: { enabled: true, owner: { accountId: "spoof", userId: "spoof" } },
    };
    await expect(window.openclaw.windowsNodeMxc.setEnabled(request)).rejects.toThrow(
      "Renderer-supplied",
    );
    expect(persist).not.toHaveBeenCalled();
  });

  it("restores the page and surfaces an activation failure even while the selected mode is Off", async () => {
    let reject!: (error: Error) => void;
    vi.spyOn(window.openclaw.windowsNodeMxc, "setEnabled").mockImplementation((params) => {
      structuredClone(params);
      return new Promise((_, rejectPromise) => {
        reject = rejectPromise;
      });
    });
    const errorMessage = vi.spyOn(ElMessage, "error");
    const { gateway, chat } = await mountReadyApp();
    await requestFullActivation();
    emitPhase("validating", "Checking MXC availability");
    emitPhase("locking");
    await flushPromises();
    expect(status.requestedMode).toBe("off");
    expect(gateway.ready).toBe(true);
    expect(chat.wsConnected).toBe(true);
    expect(wrapper.findComponent(GatewayLoading).exists()).toBe(true);
    expect(wrapper.find(".app-layout").attributes("style")).toContain("display: none");
    expect(wrapper.findComponent(SettingsView).exists()).toBe(true);
    emitPhase("failed", "MXC activation failed before the mode was saved");
    await flushPromises();
    expect(wrapper.findComponent(GatewayLoading).exists()).toBe(false);
    expect(wrapper.find(".app-layout").attributes("style") ?? "").not.toContain("display: none");
    expect(gateway.lastError).toContain("MXC activation failed");
    expect(wrapper.get(".app-security-alert").text()).toContain("MXC activation failed");
    emitPhase("idle");
    await flushPromises();
    expect(gateway.ready).toBe(true);
    serviceReady();
    await flushPromises();
    await vi.advanceTimersByTimeAsync(650);
    await flushPromises();
    expect(gateway.ready).toBe(true);
    expect(wrapper.findComponent(SettingsView).exists()).toBe(true);
    reject(new Error("MXC activation failed before the mode was saved"));
    await flushPromises();
    expect(errorMessage).toHaveBeenCalledWith("MXC activation failed before the mode was saved");
    expect(wrapper.findComponent(GatewayLoading).exists()).toBe(false);
  });

  it("returns to the existing page if activation preflight fails before locking", async () => {
    const { gateway, chat } = await mountReadyApp();
    const epoch = gateway.readinessEpoch;
    const settingsInstance = wrapper.findComponent(SettingsView).vm.$.uid;
    emitPhase("validating");
    await flushPromises();
    expect(wrapper.findComponent(GatewayLoading).exists()).toBe(true);
    emitPhase("idle");
    await flushPromises();
    expect(wrapper.findComponent(GatewayLoading).exists()).toBe(false);
    expect(wrapper.find(".app-layout").attributes("style") ?? "").not.toContain("display: none");
    expect(wrapper.findComponent(SettingsView).vm.$.uid).toBe(settingsInstance);
    expect(gateway.readinessEpoch).toBe(epoch);
    expect(chat.wsConnected).toBe(true);
  });

  it("keeps the page visible while the Off mode snapshot is still refreshing", async () => {
    const { gateway, chat } = await mountReadyApp();
    status = { ...status, requestedMode: "full", desiredEnabled: true };
    emitPhase("active");
    await flushPromises();
    emitPhase("disabling");
    await flushPromises();
    expect(gateway.ready).toBe(true);
    expect(chat.wsConnected).toBe(true);
    expect(wrapper.findComponent(GatewayLoading).exists()).toBe(false);
    expect(wrapper.findComponent(SettingsView).exists()).toBe(true);
    emitPhase("starting-standard");
    await flushPromises();
    expect(wrapper.findComponent(SettingsView).exists()).toBe(true);
    status = { ...status, requestedMode: "off", desiredEnabled: false };
    emitPhase("idle");
    await flushPromises();
    expect(gateway.ready).toBe(true);
    serviceReady();
    await flushPromises();
    await vi.advanceTimersByTimeAsync(650);
    await flushPromises();
    expect(gateway.ready).toBe(true);
  });

  function permission(
    id: string,
  ): NonNullable<Awaited<ReturnType<OpenClawAPI["windowsNodeMxc"]["getPendingApproval"]>>> {
    return {
      id,
      commandText: "hostname.exe",
      approvalLayer: "gateway",
      executable: "hostname.exe",
      arguments: [],
      canonicalCwd: "isolated-scratch:v1",
      agent: "main",
      declaredAccess: [],
      allowedDecisions: ["deny", "allow-once", "allow-always"],
      expiresAtUnixMs: Date.now() + 60_000,
    };
  }

  it.each(["wechat", "timeout"] as const)(
    "does not resurrect an approval resolved by %s while status is loading",
    async (origin) => {
      let finish!: (value: MxcStatus) => void;
      vi.mocked(window.openclaw.windowsNodeMxc.getStatus).mockImplementation(
        () =>
          new Promise<MxcStatus>((resolve) => {
            finish = resolve;
          }),
      );

      const { gateway } = await mountReadyApp();
      const epoch = gateway.readinessEpoch;
      approvalRequest(permission("status-race"));
      await flushPromises();
      approvalResolved({
        requestId: "status-race",
        approvalLayer: "gateway",
        status: "accepted",
        decision: "deny",
        origin,
      });
      finish(status);
      await flushPromises();
      expect(wrapper.findComponent(PermissionDialog).props("request")).toBeNull();
      expect(gateway.ready).toBe(true);
      expect(gateway.readinessEpoch).toBe(epoch);
    },
  );

  it("forwards prepared provider metadata and full command into one ready prompt", async () => {
    const { gateway } = await mountReadyApp();
    const command =
      "[void]'microclaw.powershell-filesystem-scope.v1';exact-initialization;Remove-Item";
    const metadata = {
      contract: "microclaw.powershell-filesystem-scope.v1" as const,
      form: "direct" as const,
      originalArgv: ["powershell.exe", "-NoProfile", "-Command", "Remove-Item"],
      originalCommandPreview: "Remove-Item",
      finalArgv: ["powershell.exe", "-NoProfile", "-Command", command],
    };
    await approvalRequest({
      ...permission("initialized"),
      commandText: command,
      providerInitialization: metadata,
    });
    await flushPromises();
    const prompts = wrapper.findAllComponents(PermissionDialog);
    expect(prompts).toHaveLength(1);
    expect(prompts[0].props("request")).toMatchObject({
      command,
      providerInitialization: metadata,
    });
    expect(gateway.ready).toBe(true);
    expect(wrapper.findComponent(GatewayLoading).exists()).toBe(false);
  });

  it("uses one permission dialog for system and command queues without crossing decision protocols", async () => {
    let systemChanged!: Parameters<OpenClawAPI["systemApprovals"]["onChanged"]>[0];
    vi.spyOn(window.openclaw.systemApprovals, "onChanged").mockImplementation((callback) => {
      systemChanged = callback;
      return vi.fn();
    });
    const systemRespond = vi
      .spyOn(window.openclaw.systemApprovals, "respond")
      .mockResolvedValue(undefined);
    await mountReadyApp();
    systemChanged({
      revision: 1,
      connected: true,
      unavailable: false,
      requests: [
        {
          id: "system-agent:bookkeeper",
          reviewToken: "review-bookkeeper",
          description: "创建账房先生",
          proposalHash: "a".repeat(64),
          agentId: "main",
          state: "pending",
          createdAtMs: Date.now(),
          expiresAtMs: Date.now() + 600_000,
        },
      ],
    });
    await flushPromises();
    expect(wrapper.findAllComponents(PermissionDialog)).toHaveLength(1);
    expect(wrapper.getComponent(PermissionDialog).props("request")?.type).toBe("system-approval");
    await approvalRequest(permission("command-first"));
    await flushPromises();
    expect(wrapper.findAllComponents(PermissionDialog)).toHaveLength(1);
    expect(wrapper.getComponent(PermissionDialog).props("request")?.type).toBe("mxc-approval");
    wrapper.getComponent(PermissionDialog).vm.$emit("respond", "deny");
    await flushPromises();
    expect(window.openclaw.windowsNodeMxc.respondApproval).toHaveBeenCalledWith({
      requestId: "command-first",
      decision: "deny",
    });
    expect(systemRespond).not.toHaveBeenCalled();
    expect(wrapper.getComponent(PermissionDialog).props("request")?.type).toBe("system-approval");
    wrapper.getComponent(PermissionDialog).vm.$emit("systemRespond", {
      id: "system-agent:bookkeeper",
      reviewToken: "review-bookkeeper",
      decision: "allow-once",
    });
    await flushPromises();
    expect(systemRespond).toHaveBeenCalledExactlyOnceWith({
      id: "system-agent:bookkeeper",
      reviewToken: "review-bookkeeper",
      decision: "allow-once",
    });
    expect(window.openclaw.windowsNodeMxc.respondApproval).toHaveBeenCalledTimes(1);
  });

  it("does not attach another conversation's global approval to the selected live tool list", async () => {
    status.gatewayGeneration = "activity-generation";
    const { chat } = await mountReadyApp();
    chat.setMainSessionKey("agent:main:main");
    chatEvent({
      sessionKey: "agent:main:main",
      runId: "selected-run",
      state: "status",
      lifecyclePhase: "start",
    });
    const originalTools = chat.streamToolCalls;
    approvalRequest({
      ...permission("other-chat"),
      activity: {
        gatewayGeneration: "activity-generation",
        sessionKey: "agent:main:other",
        runId: "other-run",
        toolCallId: "other-tool",
      },
    });
    await flushPromises();
    expect(wrapper.findComponent(PermissionDialog).props("request")?.requestId).toBe("other-chat");
    expect(chat.streamToolCalls).toEqual([]);
    expect(chat.streamToolCalls).toBe(originalTools);
    expect(chat.chatRunId).toBe("selected-run");
    expect(chat.streaming).toBe(true);
  });

  it.each(["before", "after"] as const)(
    "binds a phone approval %s run discovery and separates its decision from actual execution",
    async (order) => {
      const key = "agent:main:main";
      status.gatewayGeneration = "activity-generation";
      const { chat, pinia } = await mountReadyApp(true);
      chat.setMainSessionKey(key);
      await flushPromises();
      activityWrapper = shallowMount(ChatMessageList, {
        global: { plugins: [pinia], stubs: { PermissionDialog: false } },
      });
      const run = { sessionKey: key, runId: "phone-run" };
      if (order === "after") chatEvent({ ...run, state: "status", lifecyclePhase: "start" });
      const request = {
        ...permission("phone-activity"),
        commandText: "full exact Desktop command",
        activity: { gatewayGeneration: "activity-generation", ...run, toolCallId: "real-tool" },
      };
      approvalRequest(request);
      await flushPromises();
      expect(activityWrapper.get('[data-testid="chat-activity"]').text()).toBe(
        "Waiting for approval",
      );
      expect(wrapper.findComponent(PermissionDialog).get(".perm-command-code").text()).toBe(
        request.commandText,
      );
      if (order === "before") {
        expect(chat.streaming).toBe(false);
        expect(chat.chatRunId).toBeNull();
        expect(chat.streamStartedAt).toBeNull();
        chatEvent({ ...run, state: "status", lifecyclePhase: "start" });
      }
      toolEvent({
        ...run,
        stream: "tool",
        data: { phase: "start", name: "exec", toolCallId: "real-tool" },
      });
      await flushPromises();
      expect(chat.streamToolCalls).toContainEqual(
        expect.objectContaining({
          id: "mxc-approval:gateway:phone-activity",
          kind: "approval",
          waitingPermission: true,
          done: false,
        }),
      );
      approvalResolved({
        requestId: request.id,
        status: "accepted",
        decision: "allow-once",
        origin: "wechat",
      });
      await flushPromises();
      expect(wrapper.findComponent(PermissionDialog).props("request")).toBeNull();
      expect(chat.streamToolCalls.find((tool) => tool.id === "real-tool")?.done).toBe(false);
      expect(chat.streaming).toBe(true);
      expect(activityWrapper.get('[data-testid="chat-activity"]').text()).toBe("Running tool");
      toolEvent({
        ...run,
        stream: "tool",
        data: { phase: "result", name: "exec", toolCallId: "real-tool" },
      });
      await flushPromises();
      expect(activityWrapper.get('[data-testid="chat-activity"]').text()).toBe("Working");
      chatEvent({ ...run, state: "status", lifecyclePhase: "end" });
      await flushPromises();
      expect(activityWrapper.find('[data-testid="chat-activity"]').exists()).toBe(false);
    },
  );

  it("keeps unbound node and stale-generation popups usable without attributing them to the selected run", async () => {
    status.gatewayGeneration = "activity-generation";
    const { chat } = await mountReadyApp();
    chat.setMainSessionKey("agent:main:main");
    chatEvent({
      sessionKey: "agent:main:main",
      runId: "selected-run",
      state: "status",
      lifecyclePhase: "start",
    });
    approvalRequest({
      ...permission("stale-origin"),
      activity: {
        gatewayGeneration: "old-generation",
        sessionKey: "agent:main:main",
        runId: "selected-run",
        toolCallId: "tool",
      },
    });
    approvalRequest({ ...permission("native-only"), approvalLayer: "node" });
    await flushPromises();
    expect(chat.activityStatus).toBe("working");
    expect(chat.streamToolCalls).toEqual([]);
    wrapper.findComponent(PermissionDialog).vm.$emit("respond", "deny");
    await flushPromises();
    expect(window.openclaw.windowsNodeMxc.respondApproval).toHaveBeenCalledWith({
      requestId: "stale-origin",
      decision: "deny",
    });
    expect(wrapper.findComponent(PermissionDialog).props("request")?.requestId).toBe("native-only");
    expect(chat.chatRunId).toBe("selected-run");
    expect(chat.streaming).toBe(true);
  });

  it("shows the actual empty ChatView wait and preserves generic activity after a decision before run discovery", async () => {
    const key = "agent:main:main";
    status.gatewayGeneration = "activity-generation";
    const { chat, pinia, router } = await mountReadyApp();
    chat.setMainSessionKey(key);
    await flushPromises();
    activityWrapper = shallowMount(ChatView, {
      global: {
        plugins: [pinia, router],
        stubs: {
          PermissionDialog: false,
          ChatMessageList: false,
          ChatModelPicker: true,
          ChatWelcome: true,
          ChatAttachments: true,
          ModelSetupDialog: true,
        },
      },
    });
    approvalRequest({
      ...permission("before-discovery"),
      activity: {
        gatewayGeneration: "activity-generation",
        sessionKey: key,
        runId: "phone-run",
        toolCallId: "tool",
      },
    });
    await flushPromises();
    expect(activityWrapper.find(".chat-welcome-area").exists()).toBe(false);
    expect(activityWrapper.find(".chat-empty").exists()).toBe(false);
    expect(activityWrapper.get('[data-testid="chat-activity"]').text()).toBe(
      "Waiting for approval",
    );
    await activityWrapper.get("textarea").setValue("Do not send another command");
    expect(activityWrapper.get(".home-input-send").attributes("disabled")).toBeDefined();
    approvalResolved({
      requestId: "before-discovery",
      status: "accepted",
      decision: "allow-once",
      origin: "wechat",
    });
    await flushPromises();
    expect(activityWrapper.get('[data-testid="chat-activity"]').text()).toBe("Working");
    expect(activityWrapper.get(".home-input-send").attributes("disabled")).toBeDefined();
    expect(chat.streaming).toBe(false);
    expect(chat.chatRunId).toBeNull();
    expect(chat.streamStartedAt).toBeNull();
    expect(await chat.sendMessage("Do not send another command")).toBe(false);
    vi.spyOn(window.openclaw.chat, "loadHistory").mockResolvedValue({
      sessionKey: key,
      messages: [],
      sessionInfo: { key, hasActiveRun: false, activeRunIds: [] },
    });
    await chat.loadHistory({ passive: true });
    await flushPromises();
    expect(activityWrapper.find('[data-testid="chat-activity"]').exists()).toBe(false);
    expect(activityWrapper.get(".home-input-send").attributes("disabled")).toBeUndefined();
  });

  it("keeps a same-ID native decision separate and labels a Gateway timeout without completing its command", async () => {
    const key = "agent:main:main";
    status.gatewayGeneration = "activity-generation";
    const { chat } = await mountReadyApp();
    chat.setMainSessionKey(key);
    toolEvent({
      sessionKey: key,
      runId: "run",
      stream: "tool",
      data: { phase: "start", name: "exec", toolCallId: "real-tool" },
    });
    approvalRequest({
      ...permission("shared-activity-id"),
      activity: {
        gatewayGeneration: "activity-generation",
        sessionKey: key,
        runId: "run",
        toolCallId: "real-tool",
      },
    });
    await flushPromises();
    approvalResolved({
      requestId: "shared-activity-id",
      approvalLayer: "node",
      status: "accepted",
      decision: "deny",
      origin: "desktop",
    });
    await flushPromises();
    expect(chat.activityStatus).toBe("waiting-approval");
    approvalResolved({
      requestId: "shared-activity-id",
      approvalLayer: "gateway",
      status: "accepted",
      decision: "deny",
      origin: "timeout",
    });
    await flushPromises();
    expect(chat.activityStatus).toBe("running-tool");
    expect(chat.streamToolCalls.find((tool) => tool.kind === "approval")?.result).toBe(
      "Expired — no decision",
    );
    expect(chat.streamToolCalls.find((tool) => tool.id === "real-tool")?.done).toBe(false);
    expect(chat.streaming).toBe(true);
  });

  it("reconciles an active phone run on the existing five-second poll with one coalesced read and no terminal packet", async () => {
    const key = "agent:main:main";
    const { chat, pinia } = await mountReadyApp();
    chat.setMainSessionKey(key);
    chatEvent({ sessionKey: key, runId: "phone-run", state: "status", lifecyclePhase: "start" });
    await flushPromises();
    activityWrapper = shallowMount(ChatMessageList, { global: { plugins: [pinia] } });
    let complete!: (result: Awaited<ReturnType<OpenClawAPI["chat"]["loadHistory"]>>) => void;
    const read = vi.spyOn(window.openclaw.chat, "loadHistory").mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    await vi.advanceTimersByTimeAsync(20_000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(key);
    expect(activityWrapper.get('[data-testid="chat-activity"]').text()).toBe("Working");
    complete({
      sessionKey: key,
      messages: [{ role: "assistant", content: "persisted final reply" }],
      sessionInfo: { key, hasActiveRun: false, activeRunIds: [] },
    });
    await flushPromises();
    expect(chat.streaming).toBe(false);
    expect(chat.messages.at(-1)?.content).toBe("persisted final reply");
    expect(activityWrapper.find('[data-testid="chat-activity"]').exists()).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("keeps a persisted final response busy until a later authoritative idle poll", async () => {
    const key = "agent:main:main";
    const { chat, pinia } = await mountReadyApp();
    chat.setMainSessionKey(key);
    await flushPromises();
    activityWrapper = shallowMount(ChatMessageList, { global: { plugins: [pinia] } });
    const read = vi.spyOn(window.openclaw.chat, "loadHistory").mockResolvedValue({
      sessionKey: key,
      messages: [{ role: "assistant", content: "already persisted" }],
      sessionInfo: { key, hasActiveRun: true },
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(chat.streaming).toBe(true);
    expect(chat.chatRunId).toBeNull();
    expect(chat.messages.at(-1)?.content).toBe("already persisted");
    expect(activityWrapper.get('[data-testid="chat-activity"]').text()).toBe("Working");
    read.mockResolvedValue({
      sessionKey: key,
      messages: [{ role: "assistant", content: "already persisted" }],
      sessionInfo: { key, hasActiveRun: false, activeRunIds: [] },
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(chat.streaming).toBe(false);
    expect(activityWrapper.find('[data-testid="chat-activity"]').exists()).toBe(false);
  });

  it.each(["resolved", "null", "generation"] as const)(
    "ignores a late initial %s snapshot without hiding a newer request",
    async (kind) => {
      let finish!: (value: ReturnType<typeof permission> | null) => void;
      vi.spyOn(window.openclaw.windowsNodeMxc, "getPendingApproval").mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const { gateway } = await mountReadyApp();
      const epoch = gateway.readinessEpoch;
      if (kind === "resolved")
        approvalResolved({
          requestId: "snapshot-race",
          status: "accepted",
          decision: "deny",
          origin: "timeout",
        });
      if (kind === "generation") {
        gateway.resetReady();
        serviceReady();
        await flushPromises();
      }
      approvalRequest(permission("newer"));
      await flushPromises();
      finish(kind === "null" ? null : permission("snapshot-race"));
      await flushPromises();
      expect(wrapper.findComponent(PermissionDialog).props("request")?.requestId).toBe("newer");
      wrapper.findComponent(PermissionDialog).vm.$emit("respond", "deny");
      await flushPromises();
      expect(wrapper.findComponent(PermissionDialog).props("request")).toBeNull();
      if (kind !== "generation") expect(gateway.readinessEpoch).toBe(epoch);
    },
  );

  it("targets closed requests by layer as well as ID and rejects late delivery updates", async () => {
    await mountReadyApp();
    approvalRequest(permission("shared-id"));
    approvalRequest({ ...permission("shared-id"), approvalLayer: "node" });
    await flushPromises();
    approvalResolved({
      requestId: "shared-id",
      approvalLayer: "gateway",
      status: "accepted",
      decision: "deny",
      origin: "timeout",
    });
    approvalRequest({
      ...permission("shared-id"),
      remoteDelivery: {
        state: "sent",
        reason: null,
        replyMode: "simple-current-prompt",
        revision: 100,
      },
    });
    await flushPromises();
    expect(wrapper.findComponent(PermissionDialog).props("request")).toMatchObject({
      requestId: "shared-id",
      approvalLayer: "node",
    });
    wrapper.findComponent(PermissionDialog).vm.$emit("respond", "deny");
    await flushPromises();
    approvalRequest({ ...permission("shared-id"), approvalLayer: "node" });
    await flushPromises();
    expect(wrapper.findComponent(PermissionDialog).props("request")).toBeNull();
  });

  it("updates one pending request and dismisses only the exact remotely resolved request without resetting readiness", async () => {
    const { gateway } = await mountReadyApp(true);
    const epoch = gateway.readinessEpoch;
    const first = {
      ...permission("first"),
      commandText:
        "powershell.exe -NoProfile -Command \"New-Item -ItemType Directory -Path 'C:\\Approved\\folder' -Force\"",
      executable: "powershell.exe",
      arguments: [
        "-NoProfile",
        "-Command",
        "New-Item -ItemType Directory -Path 'C:\\Approved\\folder' -Force",
      ],
      declaredAccess: [{ access: "rw" as const, path: String.raw`C:\Approved` }],
    };
    await approvalRequest(first);
    await approvalRequest(permission("second"));
    await flushPromises();
    expect(wrapper.findComponent(PermissionDialog).props("request")?.requestId).toBe("first");
    await approvalRequest({
      ...first,
      remoteDelivery: {
        state: "sent",
        reason: null,
        replyMode: "simple-current-prompt",
        revision: 2,
      },
    });
    await flushPromises();
    expect(wrapper.findComponent(PermissionDialog).props("request")).toMatchObject({
      requestId: "first",
      expiresAtUnixMs: first.expiresAtUnixMs,
      command: first.commandText,
      dirPath: first.canonicalCwd,
      declaredAccess: first.declaredAccess,
      remoteDelivery: { state: "sent", replyMode: "simple-current-prompt", revision: 2 },
    });
    const dialog = wrapper.findComponent(PermissionDialog);
    expect(dialog.find('[data-testid="mxc-phone-delivery"]').exists()).toBe(false);
    expect(dialog.get(".perm-command-code").text()).toBe(first.commandText);
    expect(dialog.find(".perm-mxc-value").exists()).toBe(false);
    expect(dialog.find(".perm-mxc-access").exists()).toBe(false);
    approvalResolved({
      requestId: "first",
      status: "accepted",
      decision: "allow-once",
      origin: "wechat",
    });
    await flushPromises();
    expect(wrapper.findComponent(PermissionDialog).props("request")?.requestId).toBe("second");
    approvalResolved({
      requestId: "first",
      status: "accepted",
      decision: "deny",
      origin: "timeout",
    });
    await flushPromises();
    expect(wrapper.findComponent(PermissionDialog).props("request")?.requestId).toBe("second");
    expect(gateway.ready).toBe(true);
    expect(gateway.readinessEpoch).toBe(epoch);
  });

  it("hides an acknowledged decision until its terminal result without submitting the next prompt", async () => {
    await mountReadyApp(true);
    await approvalRequest(permission("applying-first"));
    await approvalRequest(permission("queued-next"));
    let finish!: () => void;
    const respond = vi
      .mocked(window.openclaw.windowsNodeMxc.respondApproval)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
    const dialog = wrapper.findComponent(PermissionDialog);
    dialog.vm.$emit("respond", "allow-once");
    await flushPromises();
    expect(dialog.props("request")?.requestId).toBe("applying-first");
    approvalProcessing({
      requestId: "applying-first",
      approvalLayer: "gateway",
      applyingFolders: true,
    });
    await flushPromises();
    expect(dialog.props("request")).toBeNull();
    expect(respond).toHaveBeenCalledOnce();
    approvalResolved({
      requestId: "applying-first",
      status: "accepted",
      decision: "allow-once",
      origin: "desktop",
    });
    finish();
    await flushPromises();
    expect(dialog.props("request")?.requestId).toBe("queued-next");
    expect(respond).toHaveBeenCalledOnce();
  });

  it("does not reopen or replay a processing approval whose IPC completion fails", async () => {
    await mountReadyApp(true);
    await approvalRequest(permission("unconfirmed"));
    await approvalRequest(permission("next-independent"));
    let fail!: (error: Error) => void;
    const respond = vi
      .mocked(window.openclaw.windowsNodeMxc.respondApproval)
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            fail = reject;
          }),
      );
    const dialog = wrapper.findComponent(PermissionDialog);
    dialog.vm.$emit("respond", "allow-once");
    await flushPromises();
    approvalProcessing({
      requestId: "unconfirmed",
      approvalLayer: "gateway",
      applyingFolders: true,
    });
    await flushPromises();
    expect(dialog.props("request")).toBeNull();
    fail(new Error("Native policy acknowledgement failed"));
    await flushPromises();
    expect(dialog.props("request")?.requestId).toBe("next-independent");
    await approvalRequest(permission("unconfirmed"));
    expect(dialog.props("request")?.requestId).toBe("next-independent");
    expect(respond).toHaveBeenCalledOnce();
  });

  it("submits a pending decision only once and keeps the next request independent", async () => {
    await mountReadyApp(true);
    await approvalRequest(permission("busy-first"));
    await approvalRequest(permission("busy-second"));
    let finish!: () => void;
    const respond = vi
      .mocked(window.openclaw.windowsNodeMxc.respondApproval)
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      );
    const dialog = wrapper.findComponent(PermissionDialog);
    dialog.vm.$emit("respond", "allow-once");
    dialog.vm.$emit("respond", "deny");
    await flushPromises();
    expect(respond).toHaveBeenCalledTimes(1);
    expect(dialog.props("responding")).toBe(true);
    expect(
      dialog.findAll("button").every((button) => button.attributes("disabled") !== undefined),
    ).toBe(true);
    approvalResolved({
      requestId: "busy-first",
      status: "accepted",
      decision: "allow-once",
      origin: "desktop",
    });
    await flushPromises();
    expect(dialog.props("request")?.requestId).toBe("busy-second");
    expect(dialog.props("responding")).toBe(false);
    finish();
    await flushPromises();
    expect(dialog.props("request")?.requestId).toBe("busy-second");
  });

  it("disables pending command decisions during a live folder update without dismissing the prompt", async () => {
    await mountReadyApp();
    await approvalRequest(permission("live-update"));
    status.lifecycleState = {
      phase: "updating-folders",
      detail: null,
      updatedAt: new Date().toISOString(),
    };
    lifecycle(status.lifecycleState);
    displayStatus({ status: null, verifiedAt: null, refreshing: true, error: null });
    await flushPromises();
    const dialog = wrapper.findComponent(PermissionDialog);
    expect(dialog.props("responding")).toBe(true);
    dialog.vm.$emit("respond", "deny");
    await flushPromises();
    expect(window.openclaw.windowsNodeMxc.respondApproval).not.toHaveBeenCalled();
    expect(dialog.props("request")?.requestId).toBe("live-update");
  });

  it("keeps approvals during a pending display refresh but invalidates them on a new Gateway generation", async () => {
    status.gatewayGeneration = "generation-before";
    await mountReadyApp();
    await approvalRequest(permission("pending-refresh"));
    await flushPromises();
    displayStatus({ status: null, verifiedAt: null, refreshing: true, error: null });
    await flushPromises();
    const dialog = wrapper.findComponent(PermissionDialog);
    expect(dialog.props("request")?.requestId).toBe("pending-refresh");

    status = { ...status, gatewayGeneration: "generation-after" };
    displayStatus({ status, verifiedAt: 200, refreshing: false, error: null });
    await flushPromises();
    expect(dialog.props("request")).toBeNull();
  });

  it("does not discard a new Gateway approval when readiness already invalidated the previous generation", async () => {
    status.gatewayGeneration = "generation-before";
    const { gateway } = await mountReadyApp();
    displayStatus({ status: null, verifiedAt: null, refreshing: true, error: null });
    gateway.resetReady();
    displayStatus({ status, verifiedAt: 100, refreshing: false, error: null });
    displayStatus({ status: null, verifiedAt: null, refreshing: true, error: null });
    status = { ...status, gatewayGeneration: "generation-after" };
    approvalRequest(permission("new-generation"));
    await flushPromises();
    expect(wrapper.findComponent(PermissionDialog).props("request")?.requestId).toBe(
      "new-generation",
    );
  });

  it("invalidates approvals added after readiness resets if their Gateway generation changes", async () => {
    status.gatewayGeneration = "generation-before";
    const { gateway } = await mountReadyApp();
    gateway.resetReady();
    displayStatus({ status, verifiedAt: 100, refreshing: false, error: null });
    approvalRequest(permission("old-generation"));
    await flushPromises();
    expect(wrapper.findComponent(PermissionDialog).props("request")?.requestId).toBe(
      "old-generation",
    );
    displayStatus({
      status: { ...status, gatewayGeneration: "generation-after" },
      verifiedAt: 200,
      refreshing: false,
      error: null,
    });
    await flushPromises();
    expect(wrapper.findComponent(PermissionDialog).props("request")).toBeNull();
  });

  it("does not pop the next permission or show a stale IPC error when main resolution wins the Desktop response race", async () => {
    await mountReadyApp();
    const error = vi.spyOn(ElMessage, "error");
    await approvalRequest(permission("race-first"));
    await approvalRequest(permission("race-second"));
    const respond = vi
      .spyOn(window.openclaw.windowsNodeMxc, "respondApproval")
      .mockImplementation(async () => {
        approvalResolved({
          requestId: "race-first",
          status: "accepted",
          decision: "deny",
          origin: "timeout",
        });
        throw new Error("This approval is no longer pending");
      });
    wrapper.findComponent(PermissionDialog).vm.$emit("respond", "allow-once");
    await flushPromises();
    expect(respond).toHaveBeenCalledExactlyOnceWith({
      requestId: "race-first",
      decision: "allow-once",
    });
    expect(wrapper.findComponent(PermissionDialog).props("request")?.requestId).toBe("race-second");
    expect(error).not.toHaveBeenCalledWith("This approval is no longer pending");
  });
});
