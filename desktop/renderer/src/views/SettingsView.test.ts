import { createPinia } from "pinia";
import { defineComponent, h, isProxy } from "vue";
import {
  config as testUtilsConfig,
  flushPromises,
  shallowMount,
  type VueWrapper,
} from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ElInput, ElMessage, ElMessageBox, ElSelect, ElSwitch } from "element-plus";
import { setLocale, t } from "@/i18n";
import { useGatewayStore } from "@/stores/gateway";
import { useChatStore } from "@/stores/chat";
import SettingsView from "./SettingsView.vue";
import { createBrowserOpenClawMock } from "@/browser-openclaw";

const routeState = vi.hoisted(() => ({ section: "skills" }));
vi.mock("vue-router", () => ({
  useRoute: () => ({ params: { section: routeState.section } }),
}));

describe("SettingsView", () => {
  type WindowsNodeMxcStatus = Awaited<ReturnType<typeof window.openclaw.windowsNodeMxc.getStatus>>;
  const exportGatewayLogs = vi.fn();
  const openExternal = vi.fn();
  const getWindowsNodeMxcStatus = vi.fn();
  const setWindowsNodeMxcEnabled = vi.fn();
  const stageFolder = vi.fn();
  const setFolderPolicy = vi.fn();
  const validateFolderPolicy = vi.fn();
  const applyFolderPolicy = vi.fn();

  async function stageSandbox(wrapper: ReturnType<typeof shallowMount>) {
    const toggle = wrapper.findComponent(ElSwitch);
    toggle.vm.$emit("update:modelValue", !toggle.props("modelValue"));
    await wrapper.vm.$nextTick();
  }

  async function applyChanges(wrapper: ReturnType<typeof shallowMount>) {
    await wrapper.get('[data-testid="mxc-apply-changes"]').trigger("click");
    await flushPromises();
  }

  async function toggleSandbox(wrapper: ReturnType<typeof shallowMount>) {
    if (wrapper.findComponent(ElSwitch).props("disabled")) return;
    await stageSandbox(wrapper);
    await applyChanges(wrapper);
  }

  async function stageConsent(wrapper: ReturnType<typeof shallowMount>) {
    wrapper.findComponent(ElSelect).vm.$emit("update:modelValue", "allow-always");
    await wrapper.vm.$nextTick();
  }

  const localNode = {
    id: "node-local",
    displayName: "Local Windows node",
    platform: "windows",
    connected: true,
    paired: true,
    remoteIp: "127.0.0.1",
    commands: [
      "system.run",
      "system.run.readiness",
      "system.run.prepare",
      "system.which",
      "system.run.cwd-policy",
    ],
  };
  const ambientCategories: Array<
    NonNullable<WindowsNodeMxcStatus["ambientAccess"]>["entries"][number]["category"]
  > = [
    "desktop",
    "documents",
    "downloads",
    "microclaw-state",
    "openclaw-state",
    "openclaw-roaming-state",
    "ssh",
    "gnupg",
    "aws",
    "azure",
    "kube",
    "gcloud",
    "windows-credentials",
    "powershell-history",
    "browser-chrome",
    "browser-edge",
    "browser-brave",
    "browser-firefox",
  ];

  const ambientAccess = (
    overrides: Partial<
      Record<
        NonNullable<WindowsNodeMxcStatus["ambientAccess"]>["entries"][number]["category"],
        NonNullable<WindowsNodeMxcStatus["ambientAccess"]>["entries"][number]["status"]
      >
    > = {},
  ): NonNullable<WindowsNodeMxcStatus["ambientAccess"]> => ({
    contract: "microclaw.windows-node-mxc-ambient-access.v1",
    hash: "ambient-hash-1",
    checkedAt: new Date(0).toISOString(),
    entries: ambientCategories.map((category) => ({
      category,
      status: overrides[category] ?? "denied",
    })),
  });

  afterEach(() => {
    delete testUtilsConfig.global.components.ElSwitch;
    delete testUtilsConfig.global.components.ElSelect;
    delete testUtilsConfig.global.components.ElInput;
    vi.restoreAllMocks();
  });

  const status = (
    selectedNodeId: string,
    nodes = [localNode, { ...localNode, id: "node-other" }],
  ): WindowsNodeMxcStatus => ({
    requestedMode: "full",
    effectiveStrength: "off",
    effectiveTier: null,
    desiredEnabled: true,
    effectiveEnabled: false,
    hooks: {
      requestedExternalEnabled: false,
      requestedInternalEnabled: false,
      effectiveExternalEnabled: false,
      effectiveInternalEnabled: false,
      pausedByMxc: false,
    },
    lifecycleState: {
      phase: "locked",
      detail: null,
      updatedAt: new Date(0).toISOString(),
    },
    folderPolicyRecovery: null,
    durableApprovals: { records: [], invalidRecords: 0, warning: null },
    selectedNodeId,
    settingsPath: "",
    companionPath: "",
    companionInstalled: true,
    settingsLoaded: true,
    settingsFingerprint: "settings-fingerprint-1",
    nodes,
    selectedNode: nodes.find((node) => node.id === selectedNodeId) ?? null,
    helperRevision: "fc9add75eda78daf548d80a55ffb64e63b159961",
    mxcRuntimeVersion: "0.7.0",
    cwdPolicyContract: "microclaw.windows-cwd.v1",
    cwdAttestationReady: true,
    activationLeaseContract: "microclaw.windows-activation.v1",
    gatewayGeneration: "generation-1",
    activationLeaseMode: null,
    activationLeaseExpiresAt: null,
    gatewayPolicyState: "locked",
    gatewayPolicyReady: true,
    strictFallbackEffective: false,
    allowWindowsUiEffective: false,
    folders: [],
    durableApprovalsPresent: false,
    probe: {
      outcome: "supported",
      tier: "appcontainer-dacl",
      needsDaclAugmentation: true,
      degraded: true,
      warnings: [],
      probes: {
        baseContainerApiPresent: false,
        bfscfgPresent: false,
        bfsCompiledIn: false,
      },
      reason: null,
    },
    fullAvailability: {
      available: true,
      summary: "Full containment is available.",
      blockers: [],
      remediation: [],
    },
    limitedAvailability: {
      available: true,
      summary: "Limited containment is available.",
      blockers: [],
      remediation: [],
    },
    ambientAccess: null,
    smoke: null,
    blockers: [],
    warnings: [],
    remediation: [],
  });
  const offStatus = (overrides: Partial<WindowsNodeMxcStatus> = {}): WindowsNodeMxcStatus => ({
    ...status("node-local"),
    requestedMode: "off",
    desiredEnabled: false,
    lifecycleState: {
      phase: "idle",
      detail: null,
      updatedAt: new Date(0).toISOString(),
    },
    ...overrides,
  });

  beforeEach(() => {
    vi.spyOn(ElMessageBox, "confirm").mockResolvedValue("confirm" as never);
    testUtilsConfig.global.components.ElSwitch = ElSwitch;
    testUtilsConfig.global.components.ElSelect = ElSelect;
    testUtilsConfig.global.components.ElInput = ElInput;
    routeState.section = "skills";
    setLocale("en-US");
    getWindowsNodeMxcStatus.mockReset().mockResolvedValue(status("diagnostic-unpaired-local-node"));
    setWindowsNodeMxcEnabled
      .mockReset()
      .mockImplementation(async ({ enabled }: { enabled: boolean }) => ({
        ...status("node-local"),
        requestedMode: enabled ? "full" : "off",
        desiredEnabled: enabled,
      }));
    stageFolder.mockReset().mockResolvedValue({
      ok: false,
      canceled: true,
      dirs: { rw: [], ro: [] },
    });
    setFolderPolicy.mockReset().mockImplementation(async (draft) => draft);
    validateFolderPolicy.mockReset().mockImplementation(async (draft) => draft);
    applyFolderPolicy.mockReset();
    window.openclaw = {
      model: createBrowserOpenClawMock().model,
      config: {
        read: vi.fn().mockResolvedValue(null),
      },
      settings: {
        get: vi.fn().mockResolvedValue({
          language: "en-US",
          autoStart: false,
          minimizeToTray: false,
          themeMode: "light",
          privacyLevel: "basic",
        }),
        set: vi.fn().mockResolvedValue(undefined),
      },
      commandConsent: {
        setMode: vi.fn().mockImplementation(async (mode) => mode),
      },
      logs: {
        exportGateway: exportGatewayLogs,
      },
      shell: {
        openExternal,
      },
      windowsNodeMxc: {
        getStatus: getWindowsNodeMxcStatus,
        setEnabled: setWindowsNodeMxcEnabled,
        validateFolderPolicy,
        applyFolderPolicy,
        stageFolder,
        setFolderPolicy,
        getFolders: vi.fn().mockResolvedValue({ rw: [], ro: [] }),
        listDurableApprovals: vi.fn().mockResolvedValue([]),
        revokeDurableApproval: vi.fn().mockResolvedValue([]),
        revokeAllDurableApprovals: vi.fn().mockResolvedValue([]),
        respondApproval: vi.fn(),
        onApprovalRequest: vi.fn().mockReturnValue(() => undefined),
        onLifecycleState: vi.fn().mockReturnValue(() => undefined),
      },
    } as unknown as typeof window.openclaw;
    exportGatewayLogs.mockReset().mockResolvedValue({
      canceled: false,
      filePath: "C:\\Logs\\gateway.log",
    });
    openExternal.mockReset().mockResolvedValue(undefined);
  });

  it("hides the development-only Skills section by default", async () => {
    const wrapper = shallowMount(SettingsView, {
      global: {
        plugins: [createPinia()],
      },
    });

    await flushPromises();
    expect(wrapper.find(".settings-content--skills").exists()).toBe(false);
    expect(wrapper.findAll(".settings-menu-item").some((item) => item.text() === "Skills")).toBe(
      false,
    );
    expect(wrapper.find(".settings-menu-item.active").text()).toBe("General");
  });

  it.each(["en-US", "zh-CN"] as const)(
    "does not show a separate WeChat disclosure section in %s",
    async (locale) => {
      routeState.section = "security";
      setLocale(locale);
      const wrapper = shallowMount(SettingsView, { global: { plugins: [createPinia()] } });
      await flushPromises();
      expect(wrapper.find('[data-testid="weixin-disclosure-settings"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="weixin-disclosure-review"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="weixin-disclosure-revoke"]').exists()).toBe(false);
      wrapper.unmount();
    },
  );

  it.each([
    ["en-US", "General", "Connected", "Restart Gateway", "Export Gateway logs", "Export"],
    ["zh-CN", "通用", "已连接", "重启网关", "导出网关日志", "导出"],
  ] as const)(
    "shows Gateway status in the General heading and preserves log export in %s",
    async (locale, general, connected, restartLabel, exportLabel, exportAction) => {
      setLocale(locale);
      const pinia = createPinia();
      const gateway = useGatewayStore(pinia);
      gateway.addLog("[info] Gateway started");
      gateway.status = "running";
      const wrapper = shallowMount(SettingsView, { global: { plugins: [pinia] } });
      await flushPromises();

      const menuItems = wrapper.findAll(".settings-menu-item");
      await menuItems.find((item) => item.text() === general)!.trigger("click");
      expect(wrapper.get("h3.section-label").text()).toBe(t("settings.application"));
      expect(wrapper.findAll("h3.sub-label").map((heading) => heading.text())).toEqual([
        t("settings.theme"),
        t("settings.gateway"),
        t("settings.logs"),
      ]);
      expect(wrapper.get(".sub-label-row .status-indicator").text()).toBe(connected);
      expect(wrapper.find(".sub-label-row .status-indicator--ok").exists()).toBe(true);
      expect(wrapper.find(".settings-content").text()).toContain(restartLabel);
      expect(wrapper.find(".settings-content").text()).toContain(exportLabel);
      expect(menuItems.some((item) => item.text() === "Gateway")).toBe(false);

      gateway.status = "stopped";
      await wrapper.vm.$nextTick();
      expect(wrapper.get(".sub-label-row .status-indicator").text()).toBe("stopped");
      expect(wrapper.find(".sub-label-row .status-indicator--error").exists()).toBe(true);

      await wrapper
        .findAll("el-button")
        .find((button) => button.text() === exportAction)!
        .trigger("click");
      await flushPromises();
      expect(exportGatewayLogs).toHaveBeenCalledWith(["[info] Gateway started"]);
      wrapper.unmount();
    },
  );

  it("shows a verified snapshot without waiting for a background refresh", async () => {
    routeState.section = "security";
    let update!: Parameters<OpenClawAPI["windowsNodeMxc"]["onDisplayStatus"]>[0];
    window.openclaw.windowsNodeMxc.getDisplayStatus = vi.fn().mockResolvedValue({
      status: status("node-local"),
      verifiedAt: Date.now(),
      refreshing: true,
      error: null,
    });
    window.openclaw.windowsNodeMxc.onDisplayStatus = (callback) => {
      update = callback;
      return vi.fn();
    };
    const wrapper = shallowMount(SettingsView, { global: { plugins: [createPinia()] } });
    await flushPromises();
    expect(getWindowsNodeMxcStatus).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="mxc-status-verified"]').exists()).toBe(true);
    expect(wrapper.findComponent(ElSwitch).props("disabled")).toBe(false);
    update({ status: null, verifiedAt: null, refreshing: false, error: "Inspection failed" });
    await flushPromises();
    expect(wrapper.findComponent(ElSwitch).props("disabled")).toBe(true);
    expect(wrapper.text()).toContain("Inspection failed");
    wrapper.unmount();
  });

  it("does not overwrite a newer pushed failure with an older display response", async () => {
    routeState.section = "security";
    let update!: Parameters<OpenClawAPI["windowsNodeMxc"]["onDisplayStatus"]>[0];
    let finish!: (
      value: Awaited<ReturnType<OpenClawAPI["windowsNodeMxc"]["getDisplayStatus"]>>,
    ) => void;
    window.openclaw.windowsNodeMxc.getDisplayStatus = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    window.openclaw.windowsNodeMxc.onDisplayStatus = (callback) => {
      update = callback;
      return vi.fn();
    };
    const wrapper = shallowMount(SettingsView, { global: { plugins: [createPinia()] } });
    await flushPromises();
    update({ status: null, verifiedAt: null, refreshing: false, error: "Current failure" });
    finish({ status: status("node-local"), verifiedAt: 100, refreshing: false, error: null });
    await flushPromises();
    expect(wrapper.text()).toContain("Current failure");
    expect(wrapper.findComponent(ElSwitch).props("disabled")).toBe(true);
    wrapper.unmount();
  });

  it("shows pending and failed Off status honestly, then accepts the current verified snapshot", async () => {
    routeState.section = "security";
    let update!: Parameters<OpenClawAPI["windowsNodeMxc"]["onDisplayStatus"]>[0];
    window.openclaw.windowsNodeMxc.onDisplayStatus = (callback) => {
      update = callback;
      return vi.fn();
    };
    window.openclaw.windowsNodeMxc.getDisplayStatus = vi
      .fn()
      .mockResolvedValueOnce({
        status: status("node-local"),
        verifiedAt: 100,
        refreshing: false,
        error: null,
      })
      .mockResolvedValueOnce({
        status: null,
        verifiedAt: null,
        refreshing: true,
        error: null,
      });
    const errorMessage = vi.spyOn(ElMessage, "error");
    const wrapper = shallowMount(SettingsView, { global: { plugins: [createPinia()] } });
    await flushPromises();

    update({ status: null, verifiedAt: null, refreshing: true, error: null });
    await flushPromises();
    expect(setWindowsNodeMxcEnabled).not.toHaveBeenCalled();
    expect(wrapper.findComponent(ElSwitch).props("disabled")).toBe(true);
    expect(wrapper.find('[data-testid="mxc-status-loading"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="mxc-off-disclosure"]').exists()).toBe(false);
    expect(errorMessage).not.toHaveBeenCalled();

    update({ status: null, verifiedAt: null, refreshing: false, error: "Inspection failed" });
    await flushPromises();
    expect(wrapper.find('[data-testid="mxc-status-error"]').text()).toContain("Inspection failed");
    expect(wrapper.findComponent(ElSwitch).props("disabled")).toBe(true);

    update({
      status: offStatus({ probe: null, fullAvailability: null, limitedAvailability: null }),
      verifiedAt: 200,
      refreshing: false,
      error: null,
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="mxc-status-error"]').exists()).toBe(false);
    expect(wrapper.findComponent(ElSwitch).props("disabled")).toBe(false);
    expect(wrapper.find('[data-testid="mxc-availability-deferred"]').text()).toBe(
      "Sandbox availability is checked when you turn it on.",
    );
    await toggleSandbox(wrapper);
    expect(setWindowsNodeMxcEnabled).toHaveBeenLastCalledWith({ enabled: true });
    wrapper.unmount();
  });

  it("loads the sandbox switch independently of general settings without optimistic state", async () => {
    routeState.section = "security";
    vi.mocked(window.openclaw.settings.get).mockReturnValueOnce(new Promise(() => {}));
    let resolveStatus!: (value: WindowsNodeMxcStatus) => void;
    getWindowsNodeMxcStatus.mockReturnValueOnce(
      new Promise<WindowsNodeMxcStatus>((resolve) => {
        resolveStatus = resolve;
      }),
    );
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();

    expect(getWindowsNodeMxcStatus).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-testid="mxc-status-loading"]').exists()).toBe(true);
    const toggle = wrapper.findComponent(ElSwitch);
    expect(toggle.props("disabled")).toBe(true);
    expect(toggle.props("modelValue")).toBe(false);
    expect(wrapper.find('[data-testid="mxc-off-disclosure"]').exists()).toBe(false);

    resolveStatus({
      ...status("node-local"),
      requestedMode: "off",
      desiredEnabled: false,
    });
    await flushPromises();

    expect(wrapper.find('[data-testid="mxc-status-loading"]').exists()).toBe(false);
    expect(toggle.props("modelValue")).toBe(false);
    expect(toggle.props("disabled")).toBe(false);
    expect(setWindowsNodeMxcEnabled).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("shows a persistent status error and retries without hiding the mode controls", async () => {
    routeState.section = "security";
    getWindowsNodeMxcStatus
      .mockRejectedValueOnce(new Error("Native status inspection failed"))
      .mockResolvedValueOnce({
        ...status("node-local"),
        requestedMode: "off",
        desiredEnabled: false,
      });
    const errorMessage = vi.spyOn(ElMessage, "error");
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();

    expect(wrapper.find('[data-testid="mxc-status-error"]').text()).toContain(
      "Native status inspection failed",
    );
    expect(errorMessage).toHaveBeenCalledWith("Native status inspection failed");
    expect(wrapper.findComponent(ElSwitch).props("disabled")).toBe(true);
    expect(setWindowsNodeMxcEnabled).not.toHaveBeenCalled();

    await wrapper.find('[data-testid="mxc-status-retry"]').trigger("click");
    await flushPromises();

    expect(getWindowsNodeMxcStatus).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[data-testid="mxc-status-error"]').exists()).toBe(false);
    expect(wrapper.findComponent(ElSwitch).props("modelValue")).toBe(false);
    expect(setWindowsNodeMxcEnabled).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("does not expose the internal node identity or a manual selector", async () => {
    routeState.section = "security";
    getWindowsNodeMxcStatus.mockResolvedValueOnce(status("node-local"));
    const wrapper = shallowMount(SettingsView, {
      global: {
        plugins: [createPinia()],
      },
    });

    await flushPromises();
    expect(wrapper.find(".mxc-card").text()).not.toContain("Local Windows node (node-local)");
    expect(wrapper.find(".mxc-card").find("el-select").exists()).toBe(false);
    expect(setWindowsNodeMxcEnabled).not.toHaveBeenCalled();
  });

  it("does not expose a standalone WeChat remote approval settings card", async () => {
    routeState.section = "security";
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();

    expect(wrapper.find('[data-testid="weixin-remote-approval"]').exists()).toBe(false);
  });

  it("keeps Full protection controls without redundant active status or internal diagnostics", async () => {
    routeState.section = "security";
    getWindowsNodeMxcStatus.mockResolvedValueOnce({
      ...status("node-local"),
      effectiveStrength: "full",
      effectiveTier: "base-container",
      effectiveEnabled: true,
      lifecycleState: {
        phase: "active",
        detail: null,
        updatedAt: new Date(0).toISOString(),
      },
      activationLeaseMode: "active",
      gatewayPolicyState: "active",
      strictFallbackEffective: true,
    });
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });

    await flushPromises();

    expect(wrapper.find('[data-testid="mxc-technical-details-toggle"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="mxc-technical-details"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="mxc-status-summary"]').exists()).toBe(false);
    expect(wrapper.findComponent(ElSwitch).props("modelValue")).toBe(true);
    expect(wrapper.find('[data-testid="mxc-add-rw"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain("Remembered exact commands");
    expect(wrapper.find('[data-testid="command-consent-settings"]').text()).toContain(
      "Command consent",
    );
    expect(wrapper.find(".mxc-card").text()).not.toContain("Gateway generation");
  });

  it("does not claim configured hooks are paused by MXC", async () => {
    routeState.section = "security";
    getWindowsNodeMxcStatus.mockResolvedValueOnce({
      ...status("node-local"),
      hooks: {
        requestedExternalEnabled: true,
        requestedInternalEnabled: true,
        effectiveExternalEnabled: true,
        effectiveInternalEnabled: true,
        pausedByMxc: false,
      },
    });
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });

    await flushPromises();

    expect(wrapper.find('[data-testid="mxc-hooks-paused"]').exists()).toBe(false);
  });

  it.each(["off", "full", "limited-dacl"] as const)(
    "omits internal diagnostics and verbose warnings in %s mode",
    async (requestedMode) => {
      routeState.section = "security";
      const compatibility =
        "Allow Windows UI APIs is required for PowerShell under MXC 0.7. It is a compatibility relaxation, not activation of UI capabilities. MXC is the only tool execution sandbox; Off runs without sandboxing.";
      const degraded =
        "Warning: this machine uses degraded DACL-based MXC containment. Execution remains blocked unless every other proof passes.";
      const blockers = [
        "Gateway agent tool policy drifted from the diagnostic-only locked MXC policy",
        "Current Full contained execution and outside-root denial smoke proofs are required",
      ];
      const warnings = [
        "allowWindowsUi is a PowerShell compatibility relaxation; it does not enable screen, input, camera, microphone, browser, location, or speech capabilities. Canvas is separately restricted to the reviewed native A2UI subset.",
        "BaseContainer API not present or not preferred, and AppContainer + BFS is not compiled into this binary; falling back to AppContainer + DACL",
        "AppContainer + DACL tier selected: AppContainer processes may be unable to open the NUL device (`\\Device\\Null`), which the kernel resets to an AppContainer-hostile default at every boot. Run `wxc-host-prep prepare-null-device` (elevated) to reapply the documented security descriptor.",
      ];
      const remediation = [
        "Retry automatic readiness. MicroClaw authorizes only its fixed internal probes; normal commands still require approval.",
      ];
      getWindowsNodeMxcStatus.mockResolvedValueOnce({
        ...(requestedMode === "off" ? offStatus() : status("node-local")),
        requestedMode,
        blockers,
        warnings,
        remediation,
      });
      const wrapper = shallowMount(SettingsView, {
        global: { plugins: [createPinia()] },
      });
      await flushPromises();

      const section = wrapper.find(".section");
      expect(section.find('[data-testid="mxc-technical-details-toggle"]').exists()).toBe(false);
      expect(section.find('[data-testid="mxc-technical-details"]').exists()).toBe(false);
      expect(section.find(".section-footer").exists()).toBe(false);
      expect(section.findAll('[data-testid="mxc-sandbox-toggle"]')).toHaveLength(1);
      for (const message of [compatibility, degraded, ...blockers, ...warnings, ...remediation]) {
        expect(section.text()).not.toContain(message);
      }
      expect(section.text()).not.toContain("Security diagnostics");
      expect(section.text()).not.toContain("settings-fingerprint-1");
      expect(section.text()).not.toContain("microclaw.windows-cwd.v1");
      if (requestedMode !== "off") {
        expect(section.find('[data-testid="mxc-status-summary"]').text()).toContain(
          "Action required",
        );
        expect(section.find(".mxc-state").classes()).toContain("mxc-state-blocked");
      }
      expect(setWindowsNodeMxcEnabled).not.toHaveBeenCalled();
      wrapper.unmount();
    },
  );

  it("keeps activation errors and essential controls without verbose debug output", async () => {
    routeState.section = "security";
    getWindowsNodeMxcStatus.mockResolvedValueOnce({
      ...status("node-local"),
      lifecycleState: {
        phase: "failed",
        detail: "The bundled node disconnected.",
        updatedAt: new Date(0).toISOString(),
      },
      blockers: ["Reconnect the exact bundled node before retrying."],
    });
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });

    await flushPromises();

    expect(wrapper.find('[data-testid="mxc-technical-details"]').exists()).toBe(false);
    expect(wrapper.find(".mxc-card").text()).toContain("Action required");
    expect(wrapper.find(".mxc-card").text()).toContain("The bundled node disconnected.");
    expect(wrapper.find(".section").text()).not.toContain(
      "Reconnect the exact bundled node before retrying.",
    );
    expect(wrapper.find('[data-testid="mxc-add-ro"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="command-consent-settings"]').exists()).toBe(true);
  });

  it("does not expose manual readiness or activation actions", async () => {
    routeState.section = "security";
    const wrapper = shallowMount(SettingsView, {
      global: {
        plugins: [createPinia()],
      },
    });

    await flushPromises();
    const text = wrapper.find(".mxc-card").text();
    expect(text).not.toContain("Refresh readiness");
    expect(text).not.toContain("Run contained smoke");
    expect(text).not.toContain("Activate verified route");
  });

  it.each(["en-US", "zh-CN"] as const)(
    "omits normal Limited protection, Canvas, ambient-success and approval information in %s",
    async (locale) => {
      routeState.section = "security";
      setLocale(locale);
      getWindowsNodeMxcStatus.mockResolvedValueOnce({
        ...status("node-local"),
        requestedMode: "limited-dacl",
        effectiveStrength: "limited-dacl",
        effectiveTier: "appcontainer-dacl",
        effectiveEnabled: true,
        ambientAccess: ambientAccess(),
        lifecycleState: {
          phase: "active",
          detail: null,
          updatedAt: new Date(0).toISOString(),
        },
      });
      const wrapper = shallowMount(SettingsView, {
        global: { plugins: [createPinia()] },
      });

      await flushPromises();

      expect(wrapper.find('[data-testid="mxc-sandbox-details"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="mxc-status-summary"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="mxc-canvas-status"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="mxc-ambient-compact"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="mxc-limited-approvals"]').exists()).toBe(false);
      expect(wrapper.findComponent(ElSwitch).props("modelValue")).toBe(true);
      expect(wrapper.find(".mxc-card").text()).not.toContain(
        locale === "en-US" ? "Per-command approval only" : "仅逐命令批准",
      );
      expect(wrapper.find(".mxc-card").text()).not.toContain(
        locale === "en-US"
          ? "Every command requires a visible per-command approval"
          : "每条命令都需要可见的逐命令批准",
      );
      expect(wrapper.find(".mxc-card").text()).not.toContain(
        locale === "en-US"
          ? "No inherited filesystem access detected"
          : "未检测到继承的文件系统访问",
      );
      expect(wrapper.find(".mxc-card").text()).not.toContain(
        locale === "en-US" ? "Canvas Phase 1 — Active" : "Canvas 第一阶段 — 已激活",
      );
      expect(wrapper.find('[data-testid="mxc-technical-details"]').exists()).toBe(false);
      expect(wrapper.find(".mxc-card").text()).not.toContain(
        "Requested modeLimited containment (DACL)",
      );

      expect(wrapper.find('[data-testid="mxc-technical-details-toggle"]').exists()).toBe(false);
      expect(window.openclaw.windowsNodeMxc.respondApproval).not.toHaveBeenCalled();
      expect(window.openclaw.windowsNodeMxc.revokeAllDurableApprovals).not.toHaveBeenCalled();
      wrapper.unmount();
    },
  );

  it("does not gate stock Canvas on the Windows Node readiness", async () => {
    routeState.section = "security";
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });

    await flushPromises();

    expect(wrapper.find('[data-testid="mxc-canvas-status"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("omits Full active status and keeps a concise confirmed-Off disclosure", async () => {
    routeState.section = "security";
    getWindowsNodeMxcStatus
      .mockResolvedValueOnce({
        ...status("node-local"),
        effectiveStrength: "full",
        effectiveTier: "base-container",
        effectiveEnabled: true,
        lifecycleState: {
          phase: "active",
          detail: null,
          updatedAt: new Date(0).toISOString(),
        },
      })
      .mockResolvedValueOnce(offStatus());
    const full = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();
    expect(full.find('[data-testid="mxc-status-summary"]').exists()).toBe(false);
    expect(full.findComponent(ElSwitch).props("modelValue")).toBe(true);

    full.unmount();
    const off = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();
    expect(off.find('[data-testid="mxc-off-disclosure"]').text()).toBe(
      "MXC is off. Tools run without MXC isolation.",
    );
    expect(off.find('[data-testid="mxc-status-summary"]').exists()).toBe(false);
    off.unmount();
  });

  it("leaves readiness unchanged until main-process lifecycle events gate the transition", async () => {
    routeState.section = "security";
    const pinia = createPinia();
    const wrapper = shallowMount(SettingsView, {
      global: {
        plugins: [pinia],
      },
    });
    await flushPromises();
    const gateway = useGatewayStore(pinia);
    const chat = useChatStore(pinia);
    gateway.markReady();
    chat.wsConnected = true;

    await toggleSandbox(wrapper);
    await flushPromises();

    expect(gateway.ready).toBe(true);
    expect(chat.wsConnected).toBe(true);
    expect(setWindowsNodeMxcEnabled).toHaveBeenCalledWith({ enabled: false });
  });

  it("keeps the standard route ready and settles when main-process validation rejects enablement", async () => {
    routeState.section = "security";
    getWindowsNodeMxcStatus.mockResolvedValue({
      ...status("node-local"),
      requestedMode: "off",
      desiredEnabled: false,
    });
    setWindowsNodeMxcEnabled.mockRejectedValueOnce(new Error("exact backend unavailable"));
    const errorMessage = vi.spyOn(ElMessage, "error");
    const pinia = createPinia();
    const wrapper = shallowMount(SettingsView, {
      global: {
        plugins: [pinia],
      },
    });
    await flushPromises();
    const gateway = useGatewayStore(pinia);
    const chat = useChatStore(pinia);
    gateway.markReady();
    chat.wsConnected = true;

    await toggleSandbox(wrapper);
    await flushPromises();

    expect(gateway.ready).toBe(true);
    expect(chat.wsConnected).toBe(true);
    expect(setWindowsNodeMxcEnabled).toHaveBeenCalledTimes(1);
    expect(errorMessage).toHaveBeenCalledWith("exact backend unavailable");

    await applyChanges(wrapper);
    expect(setWindowsNodeMxcEnabled).toHaveBeenCalledTimes(2);
  });

  it("enables sandboxing without a DACL acknowledgement", async () => {
    routeState.section = "security";
    getWindowsNodeMxcStatus.mockResolvedValue({
      ...status("node-local"),
      requestedMode: "off",
      desiredEnabled: false,
    });
    const wrapper = shallowMount(SettingsView, {
      global: {
        plugins: [createPinia()],
        stubs: {
          "el-dialog": {
            props: ["modelValue"],
            template: '<div v-if="modelValue"><slot/><slot name="footer"/></div>',
          },
        },
      },
    });
    await flushPromises();

    await toggleSandbox(wrapper);
    await flushPromises();

    expect(setWindowsNodeMxcEnabled).toHaveBeenCalledWith({
      enabled: true,
    });
    expect(wrapper.find('[data-testid="mxc-confirm-limited"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="mxc-capability-consent"]').exists()).toBe(false);
  });

  it("preserves the pending choice and route if the backend returns the unchanged mode", async () => {
    routeState.section = "security";
    getWindowsNodeMxcStatus.mockResolvedValue({
      ...status("node-local"),
      requestedMode: "off",
      desiredEnabled: false,
    });
    const pinia = createPinia();
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [pinia] },
    });
    await flushPromises();
    const gateway = useGatewayStore(pinia);
    const chat = useChatStore(pinia);
    gateway.markReady();
    chat.wsConnected = true;

    setWindowsNodeMxcEnabled.mockResolvedValueOnce(offStatus());
    const errorMessage = vi.spyOn(ElMessage, "error");
    await toggleSandbox(wrapper);
    await flushPromises();

    expect(wrapper.findComponent(ElSwitch).props("modelValue")).toBe(true);
    expect(gateway.ready).toBe(true);
    expect(chat.wsConnected).toBe(true);
    expect(setWindowsNodeMxcEnabled).toHaveBeenCalledExactlyOnceWith({ enabled: true });
    expect(errorMessage).toHaveBeenCalledWith(expect.stringContaining("could not be verified"));
  });

  it("sends only a clone-safe boolean and leaves tier/WeChat authority to main", async () => {
    routeState.section = "security";
    getWindowsNodeMxcStatus.mockResolvedValue({
      ...status("node-local"),
      requestedMode: "off",
      desiredEnabled: false,
    });
    setWindowsNodeMxcEnabled.mockImplementation(async (params) => {
      expect(isProxy(params)).toBe(false);
      expect(structuredClone(params)).toEqual({ enabled: true });
      return status("node-local");
    });
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();

    await toggleSandbox(wrapper);
    await flushPromises();

    expect(setWindowsNodeMxcEnabled).toHaveBeenCalledExactlyOnceWith({ enabled: true });
    expect(wrapper.text()).not.toContain("Remote command approval");
    wrapper.unmount();
  });

  it("displays the Full result returned by main without requesting a tier", async () => {
    routeState.section = "security";
    getWindowsNodeMxcStatus.mockResolvedValue({
      ...status("node-local"),
      requestedMode: "off",
      desiredEnabled: false,
    });
    const wrapper = shallowMount(SettingsView, {
      global: {
        plugins: [createPinia()],
        stubs: {
          "el-dialog": {
            props: ["modelValue"],
            template: '<div v-if="modelValue"><slot/><slot name="footer"/></div>',
          },
        },
      },
    });
    await flushPromises();

    setWindowsNodeMxcEnabled.mockResolvedValueOnce({
      ...status("node-local"),
      requestedMode: "full",
      desiredEnabled: true,
      effectiveEnabled: true,
      effectiveStrength: "full",
      lifecycleState: { phase: "active", detail: null, updatedAt: new Date(0).toISOString() },
    });
    await toggleSandbox(wrapper);
    await flushPromises();

    expect(setWindowsNodeMxcEnabled).toHaveBeenCalledWith({
      enabled: true,
    });
    expect(wrapper.find('[data-testid="mxc-status-summary"]').exists()).toBe(false);
    expect(wrapper.findComponent(ElSwitch).props("modelValue")).toBe(true);
    wrapper.unmount();
  });

  it("deduplicates toggle requests and stays busy until main returns its actual state", async () => {
    routeState.section = "security";
    getWindowsNodeMxcStatus.mockResolvedValue({
      ...status("node-local"),
      requestedMode: "off",
      desiredEnabled: false,
    });
    let releaseSetEnabled!: (value: WindowsNodeMxcStatus) => void;
    setWindowsNodeMxcEnabled.mockReturnValueOnce(
      new Promise<WindowsNodeMxcStatus>((resolve) => {
        releaseSetEnabled = resolve;
      }),
    );
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();

    const pending = toggleSandbox(wrapper);
    await flushPromises();
    const toggle = wrapper.findComponent(ElSwitch);
    expect(toggle.props("modelValue")).toBe(true);
    expect(toggle.props("loading")).toBe(true);
    expect(toggle.props("disabled")).toBe(true);
    await toggleSandbox(wrapper);
    expect(setWindowsNodeMxcEnabled).toHaveBeenCalledTimes(1);

    releaseSetEnabled(status("node-local"));
    await pending;
    await flushPromises();
    expect(setWindowsNodeMxcEnabled).toHaveBeenCalledTimes(1);
    expect(setWindowsNodeMxcEnabled).toHaveBeenCalledWith({
      enabled: true,
    });
  });

  it("stages or cancels the real switch and applies without a popup", async () => {
    routeState.section = "security";
    getWindowsNodeMxcStatus.mockResolvedValue(offStatus());
    const successMessage = vi.spyOn(ElMessage, "success");
    const wrapper = shallowMount(SettingsView, {
      global: {
        plugins: [createPinia()],
        stubs: {
          ElSwitch: false,
          ElRadio: true,
          ElRadioGroup: true,
          ElButton: true,
          ElOption: true,
          ElSelect: true,
          ElInput: true,
        },
      },
    });
    await flushPromises();
    const control = wrapper.get(".el-switch");
    const input = wrapper.get<HTMLInputElement>(".el-switch__input");
    await control.trigger("click");
    await flushPromises();
    expect(setWindowsNodeMxcEnabled).not.toHaveBeenCalled();
    expect(ElMessageBox.confirm).not.toHaveBeenCalled();
    expect(input.element.checked).toBe(true);
    expect(control.classes()).not.toContain("is-disabled");
    expect(wrapper.find('[data-testid="mxc-off-disclosure"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="mxc-change-impact"]').text()).toContain(
      "Gateway will not restart",
    );
    await wrapper.get('[data-testid="mxc-cancel-changes"]').trigger("click");
    expect(setWindowsNodeMxcEnabled).not.toHaveBeenCalled();
    expect(input.element.checked).toBe(false);

    await control.trigger("click");
    setWindowsNodeMxcEnabled.mockResolvedValueOnce(status("node-local"));
    await applyChanges(wrapper);
    expect(setWindowsNodeMxcEnabled).toHaveBeenCalledExactlyOnceWith({ enabled: true });
    expect(ElMessageBox.confirm).not.toHaveBeenCalled();
    expect(successMessage).not.toHaveBeenCalled();
    expect(input.element.checked).toBe(true);
    expect(wrapper.find('[data-testid="mxc-status-summary"]').text()).toContain("Action required");
    wrapper.unmount();
  });

  it("turns Full off using the single switch", async () => {
    routeState.section = "security";
    getWindowsNodeMxcStatus.mockResolvedValue({
      ...status("node-local"),
      requestedMode: "full",
      effectiveStrength: "full",
      desiredEnabled: true,
    });
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();

    await toggleSandbox(wrapper);
    await flushPromises();

    expect(setWindowsNodeMxcEnabled).toHaveBeenCalledWith({ enabled: false });
    expect(wrapper.find('[data-testid="mxc-select-full"]').exists()).toBe(false);
  });

  it("does not prompt during status refresh or internal recovery updates", async () => {
    routeState.section = "security";
    getWindowsNodeMxcStatus.mockResolvedValue({
      ...status("node-local"),
      requestedMode: "full",
      effectiveStrength: "off",
      lifecycleState: {
        phase: "locked",
        detail: "Recovered fail closed",
        updatedAt: new Date().toISOString(),
      },
    });
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();

    window.dispatchEvent(new Event("focus"));
    await flushPromises();

    expect(wrapper.find('[data-testid="mxc-capability-consent"]').exists()).toBe(false);
    expect(setWindowsNodeMxcEnabled).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="mxc-status-summary"]').text()).toContain("Full containment");
  });

  it("allows retry when Full availability is unknown without choosing a weaker mode", async () => {
    routeState.section = "security";
    getWindowsNodeMxcStatus.mockResolvedValueOnce({
      ...status("node-local"),
      requestedMode: "off",
      desiredEnabled: false,
      fullAvailability: {
        available: false,
        summary: "Base Container isolation is unavailable.",
        blockers: ["BFS support is not compiled in."],
        remediation: ["Install a full MXC runtime build."],
      },
    });
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();

    expect(wrapper.findComponent(ElSwitch).props("disabled")).toBe(false);
    expect(wrapper.find('[data-testid="mxc-official-link"]').attributes("href")).toBe(
      "https://learn.microsoft.com/windows/apps/develop/mxc/",
    );
    await toggleSandbox(wrapper);
    expect(setWindowsNodeMxcEnabled).toHaveBeenCalledWith({ enabled: true });
  });

  it("disables On with a warning only when Windows is positively unsupported", async () => {
    routeState.section = "security";
    const current = offStatus();
    if (!current.fullAvailability || !current.probe) {
      throw new Error("Expected a previously verified probe");
    }
    current.fullAvailability.available = false;
    current.probe.outcome = "unsupported";
    current.probe.windowsUnsupported = true;
    getWindowsNodeMxcStatus.mockResolvedValue(current);
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();
    expect(wrapper.findComponent(ElSwitch).props("disabled")).toBe(true);
    expect(wrapper.find('[data-testid="mxc-unavailable"]').text()).toContain(
      "does not support MXC",
    );
    await toggleSandbox(wrapper);
    expect(setWindowsNodeMxcEnabled).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("keeps On selectable when an MXC probe error leaves support uncertain", async () => {
    routeState.section = "security";
    const current = offStatus();
    if (!current.fullAvailability || !current.probe) {
      throw new Error("Expected a previously verified probe");
    }
    current.fullAvailability.available = false;
    current.probe.outcome = "error";
    current.probe.windowsUnsupported = false;
    getWindowsNodeMxcStatus.mockResolvedValue(current);
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();
    expect(wrapper.findComponent(ElSwitch).props("disabled")).toBe(false);
    expect(wrapper.find('[data-testid="mxc-unavailable"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it.each([true, false])(
    "retains the actual state and releases busy after a failed toggle from On=%s",
    async (enabled) => {
      routeState.section = "security";
      const current = enabled ? status("node-local") : offStatus();
      getWindowsNodeMxcStatus.mockResolvedValue(current);
      setWindowsNodeMxcEnabled.mockRejectedValueOnce(new Error("Backend transition failed"));
      const errorMessage = vi.spyOn(ElMessage, "error");
      const wrapper = shallowMount(SettingsView, {
        global: { plugins: [createPinia()] },
      });
      await flushPromises();
      await toggleSandbox(wrapper);
      await flushPromises();
      const toggle = wrapper.findComponent(ElSwitch);
      expect(toggle.props("modelValue")).toBe(!enabled);
      expect(toggle.props("loading")).toBe(false);
      expect(toggle.props("disabled")).toBe(false);
      expect(errorMessage).toHaveBeenCalledWith("Backend transition failed");
      expect(setWindowsNodeMxcEnabled).toHaveBeenCalledExactlyOnceWith({ enabled: !enabled });
      wrapper.unmount();
    },
  );

  it.each(["success", "failure"] as const)(
    "shows folder Apply verification without changing tabs and preserves the draft until %s",
    async (outcome) => {
      routeState.section = "security";
      const initial: WindowsNodeMxcStatus = {
        ...status("node-local"),
        folders: [{ path: "C:\\Work", access: "rw" }],
      };
      let update!: Parameters<OpenClawAPI["windowsNodeMxc"]["onDisplayStatus"]>[0];
      const getDisplay = vi.fn().mockResolvedValue({
        status: initial,
        verifiedAt: 100,
        refreshing: false,
        error: null,
      });
      window.openclaw.windowsNodeMxc.getDisplayStatus = getDisplay;
      window.openclaw.windowsNodeMxc.onDisplayStatus = (callback) => {
        update = callback;
        return vi.fn();
      };
      stageFolder.mockResolvedValue({
        ok: true,
        dirs: { rw: ["C:\\Work"], ro: ["C:\\Docs"] },
      });
      let finish!: (value: WindowsNodeMxcStatus) => void;
      let fail!: (error: Error) => void;
      applyFolderPolicy.mockReturnValueOnce(
        new Promise<WindowsNodeMxcStatus>((resolve, reject) => {
          finish = resolve;
          fail = reject;
        }),
      );
      vi.spyOn(ElMessageBox, "confirm").mockResolvedValue("confirm" as never);
      const errorMessage = vi.spyOn(ElMessage, "error");
      const wrapper = shallowMount(SettingsView, {
        global: { plugins: [createPinia()] },
      });
      await flushPromises();
      expect(wrapper.find('[data-testid="mxc-status-loading"]').exists()).toBe(false);
      await wrapper.get('[data-testid="mxc-add-ro"]').trigger("click");
      await flushPromises();
      await wrapper.get('[data-testid="mxc-apply-changes"]').trigger("click");
      await flushPromises();
      expect(applyFolderPolicy).toHaveBeenCalledExactlyOnceWith({
        rw: ["C:\\Work"],
        ro: ["C:\\Docs"],
      });
      expect(wrapper.find('[data-testid="mxc-status-loading"]').exists()).toBe(true);

      update({ status: initial, verifiedAt: 100, refreshing: true, error: null });
      await flushPromises();
      expect(wrapper.get(".mxc-folder-policy").text()).toContain("C:\\Docs");
      update({ status: null, verifiedAt: null, refreshing: true, error: null });
      await flushPromises();
      expect(wrapper.get('[data-testid="mxc-status-loading"]').text()).toBe(
        "Checking MXC status...",
      );
      update({ status: initial, verifiedAt: 200, refreshing: false, error: null });
      await flushPromises();
      expect(wrapper.find('[data-testid="mxc-status-loading"]').exists()).toBe(true);
      expect(wrapper.get(".mxc-folder-policy").text()).toContain("C:\\Docs");

      if (outcome === "success") {
        finish({
          ...initial,
          folders: [
            { path: "C:\\Work", access: "rw" },
            { path: "C:\\Docs", access: "ro" },
          ],
        });
      } else {
        fail(new Error("Folder update failed"));
      }
      await flushPromises();
      expect(wrapper.find('[data-testid="mxc-status-loading"]').exists()).toBe(false);
      expect(wrapper.get(".mxc-folder-policy").text()).toContain("C:\\Docs");
      expect(wrapper.find('[data-testid="mxc-apply-changes"]').exists()).toBe(
        outcome === "failure",
      );
      expect(getDisplay).toHaveBeenCalledTimes(outcome === "success" ? 1 : 2);
      expect(getWindowsNodeMxcStatus).not.toHaveBeenCalled();
      if (outcome === "failure") expect(errorMessage).toHaveBeenCalledWith("Folder update failed");
      wrapper.unmount();
    },
  );

  it.each([
    ["en-US", "MXC is off. Tools run without MXC isolation.", "Learn more about sandboxing"],
    ["zh-CN", "MXC 已关闭。工具运行时不受 MXC 隔离保护。", "了解有关沙盒隔离的更多信息"],
  ] as const)(
    "shows one switch, the official external link and the Off disclosure in %s",
    async (locale, disclosure, linkLabel) => {
      routeState.section = "security";
      setLocale(locale);
      getWindowsNodeMxcStatus.mockResolvedValueOnce(offStatus());
      const wrapper = shallowMount(SettingsView, {
        global: { plugins: [createPinia()] },
      });

      await flushPromises();

      expect(wrapper.findAll(".mxc-mode-card")).toHaveLength(0);
      expect(wrapper.findAll('[data-testid="mxc-sandbox-toggle"]')).toHaveLength(1);
      expect(wrapper.find('[data-testid="mxc-sandbox-details"]').exists()).toBe(false);
      expect(wrapper.find(".mxc-card details").exists()).toBe(false);
      const link = wrapper.get('[data-testid="mxc-official-link"]');
      expect(wrapper.findAll(".mxc-card a")).toHaveLength(1);
      expect(link.text()).toBe("");
      expect(link.attributes("aria-label")).toBe(linkLabel);
      expect(link.attributes("href")).toBe("https://learn.microsoft.com/windows/apps/develop/mxc/");
      await link.trigger("click");
      await flushPromises();
      expect(openExternal).toHaveBeenCalledExactlyOnceWith(
        "https://learn.microsoft.com/windows/apps/develop/mxc/",
      );
      expect(setWindowsNodeMxcEnabled).not.toHaveBeenCalled();
      expect(wrapper.find('[data-testid="mxc-off-disclosure"]').text()).toBe(disclosure);
      expect(wrapper.find(".mxc-folder-policy").exists()).toBe(false);
      expect(wrapper.find(".mxc-durable-approval").exists()).toBe(false);
      expect(wrapper.find('[data-testid="mxc-limited-approvals"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="mxc-ambient-compact"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="mxc-technical-details-toggle"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="mxc-canvas-status"]').exists()).toBe(false);
      expect(wrapper.find(".section-footer").exists()).toBe(false);
      expect(wrapper.find(".section > .mxc-alert").exists()).toBe(false);
      expect(stageFolder).not.toHaveBeenCalled();
      expect(setFolderPolicy).not.toHaveBeenCalled();
      expect(applyFolderPolicy).not.toHaveBeenCalled();
      wrapper.unmount();
    },
  );

  it("surfaces official-link opening failures through the existing notification handler", async () => {
    routeState.section = "security";
    openExternal.mockRejectedValueOnce(new Error("System browser unavailable"));
    const errorMessage = vi.spyOn(ElMessage, "error");
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();

    await wrapper.get('[data-testid="mxc-official-link"]').trigger("click");
    await flushPromises();

    expect(openExternal).toHaveBeenCalledExactlyOnceWith(
      "https://learn.microsoft.com/windows/apps/develop/mxc/",
    );
    expect(errorMessage).toHaveBeenCalledWith(
      expect.stringContaining("System browser unavailable"),
    );
    expect(setWindowsNodeMxcEnabled).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it.each(["starting-standard", "failed", "idle"] as const)(
    "keeps shutdown details visible when Off is requested with lifecycle %s",
    async (phase) => {
      routeState.section = "security";
      getWindowsNodeMxcStatus.mockResolvedValueOnce(
        offStatus({
          lifecycleState: {
            phase,
            detail: "Standard Gateway restoration is incomplete.",
            updatedAt: new Date(0).toISOString(),
          },
          blockers: ["Retry Gateway restoration."],
        }),
      );
      const wrapper = shallowMount(SettingsView, {
        global: { plugins: [createPinia()] },
      });
      await flushPromises();

      expect(wrapper.find('[data-testid="mxc-off-disclosure"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="mxc-status-summary"]').exists()).toBe(
        phase === "starting-standard",
      );
      if (phase === "starting-standard") {
        expect(wrapper.get('[data-testid="mxc-status-summary"]').text()).toContain(
          "Turning MXC off",
        );
      }
      expect(wrapper.text()).not.toContain("Off — Action required");
      expect(
        wrapper
          .findAll(".mxc-primary-detail")
          .map((detail) => detail.text())
          .join(" "),
      ).toContain("Standard Gateway restoration is incomplete.");
      expect(wrapper.find(".section").text()).not.toContain("Retry Gateway restoration.");
      expect(wrapper.find(".mxc-folder-policy").exists()).toBe(false);
      wrapper.unmount();
    },
  );

  it.each<{ name: string; remaining: Partial<WindowsNodeMxcStatus> }>([
    { name: "requested protection", remaining: { desiredEnabled: true } },
    { name: "effective protection", remaining: { effectiveEnabled: true } },
    { name: "effective strength", remaining: { effectiveStrength: "full" } },
    { name: "diagnostic lease", remaining: { activationLeaseMode: "diagnostic" } },
    {
      name: "paused hooks",
      remaining: { hooks: { ...offStatus().hooks, pausedByMxc: true } },
    },
    {
      name: "folder-policy recovery",
      remaining: {
        folderPolicyRecovery: {
          previous: { rw: [], ro: [] },
          draft: { rw: ["C:\\Work"], ro: [] },
          updatedAt: new Date(0).toISOString(),
          failurePhase: "persisting",
          lastError: "Folder policy restoration failed.",
        },
      },
    },
  ])("does not conceal remaining $name when Off is selected", async ({ remaining }) => {
    routeState.section = "security";
    getWindowsNodeMxcStatus.mockResolvedValueOnce(offStatus(remaining));
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();

    expect(wrapper.find('[data-testid="mxc-off-disclosure"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="mxc-status-summary"]').exists()).toBe(false);
    expect(wrapper.find(".mxc-folder-policy").exists()).toBe(remaining.desiredEnabled === true);
    if (remaining.folderPolicyRecovery) {
      expect(wrapper.find(".mxc-folder-policy .mxc-alert-error").exists()).toBe(false);
      expect(wrapper.text()).not.toContain(remaining.folderPolicyRecovery.lastError);
      await stageSandbox(wrapper);
      expect(wrapper.find('[data-testid="mxc-stage-previous-folder-policy"]').exists()).toBe(false);
    }
    wrapper.unmount();
  });

  it("shows Off when the host route has an active command-consent lease", async () => {
    routeState.section = "security";
    getWindowsNodeMxcStatus.mockResolvedValueOnce(
      offStatus({
        activationLeaseMode: "active",
      }),
    );
    const wrapper = shallowMount(SettingsView, { global: { plugins: [createPinia()] } });
    await flushPromises();
    expect(wrapper.find('[data-testid="mxc-off-disclosure"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it("preserves saved folders and remembered commands across hiding and redisplaying", async () => {
    routeState.section = "security";
    const configured = status("node-local");
    configured.folders = [{ path: "C:\\Work", access: "rw" }];
    configured.durableApprovals.records = [
      {
        schemaVersion: 1,
        id: "remembered-command",
        executablePath: "C:\\Windows\\System32\\hostname.exe",
        executableSha256: "sha",
        argv: [],
        commandText: "hostname.exe",
        cwdBinding: "isolated-scratch:v1",
        declaredAccess: [],
        agentId: null,
        sessionKey: "main",
        policyFingerprint: "policy",
        approvalPlanContract: "microclaw.windows-node-approval-plan.v2",
        createdAt: new Date(0).toISOString(),
        lastUsedAt: null,
      },
    ];
    getWindowsNodeMxcStatus.mockResolvedValueOnce(configured);
    setWindowsNodeMxcEnabled
      .mockResolvedValueOnce(
        offStatus({
          folders: configured.folders,
          durableApprovals: configured.durableApprovals,
        }),
      )
      .mockResolvedValueOnce(configured);
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();
    expect(wrapper.find(".mxc-folder-policy").text()).toContain("C:\\Work");
    expect(wrapper.find(".mxc-durable-approval").exists()).toBe(false);

    for (const hidden of [true, false]) {
      await toggleSandbox(wrapper);
      await flushPromises();
      expect(wrapper.find('[data-testid="mxc-off-disclosure"]').exists()).toBe(hidden);
      expect(wrapper.find(".mxc-folder-policy").exists()).toBe(!hidden);
      expect(wrapper.find(".mxc-durable-approval").exists()).toBe(false);
      expect(wrapper.find('[data-testid="command-consent-settings"]').exists()).toBe(true);
    }

    expect(wrapper.find(".mxc-folder-policy").text()).toContain("C:\\Work");
    expect(wrapper.find(".mxc-durable-approval").exists()).toBe(false);
    expect(setFolderPolicy).not.toHaveBeenCalled();
    expect(applyFolderPolicy).not.toHaveBeenCalled();
    expect(window.openclaw.windowsNodeMxc.revokeDurableApproval).not.toHaveBeenCalled();
    expect(window.openclaw.windowsNodeMxc.revokeAllDurableApprovals).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("does not treat a stale Off snapshot as confirmed after status inspection fails", async () => {
    routeState.section = "security";
    getWindowsNodeMxcStatus
      .mockResolvedValueOnce(offStatus())
      .mockRejectedValueOnce(new Error("Native status inspection failed"));
    vi.spyOn(ElMessage, "error");
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="mxc-off-disclosure"]').exists()).toBe(true);

    await wrapper
      .findAll(".settings-menu-item")
      .find((item) => item.text() === "General")!
      .trigger("click");
    await wrapper
      .findAll(".settings-menu-item")
      .find((item) => item.text() === "Security")!
      .trigger("click");
    await flushPromises();

    expect(wrapper.find('[data-testid="mxc-off-disclosure"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="mxc-status-error"]').text()).toContain(
      "Native status inspection failed",
    );
    expect(wrapper.find('[data-testid="mxc-status-summary"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("does not show Limited ambient attestation for Full containment", async () => {
    routeState.section = "security";
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });

    await flushPromises();

    expect(wrapper.find('[data-testid="mxc-ambient-compact"]').exists()).toBe(false);
  });

  it("omits ambient-success information while retaining selected folder grants", async () => {
    routeState.section = "security";
    getWindowsNodeMxcStatus.mockResolvedValueOnce({
      ...status("node-local"),
      requestedMode: "limited-dacl",
      effectiveStrength: "limited-dacl",
      effectiveTier: "appcontainer-dacl",
      effectiveEnabled: true,
      ambientAccess: ambientAccess(),
      folders: [{ path: String.raw`C:\Users\Alice\Desktop`, access: "rw" }],
      lifecycleState: {
        phase: "active",
        detail: null,
        updatedAt: new Date(0).toISOString(),
      },
    });
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();

    expect(wrapper.find('[data-testid="mxc-ambient-compact"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="mxc-ambient-diagnostics"]').exists()).toBe(false);

    const policy = wrapper.find(".mxc-folder-policy");
    expect(policy.text()).toContain(String.raw`C:\Users\Alice\Desktop`);
    expect(policy.text()).toContain("Read/write");
    expect(policy.text()).not.toContain("not an exclusive allowlist");

    expect(wrapper.find('[data-testid="mxc-technical-details-toggle"]').exists()).toBe(false);
    expect(wrapper.find(".mxc-card").text()).not.toContain("ambient-hash-1");
  });

  it("does not present retired ambient-access diagnostics", async () => {
    routeState.section = "security";
    getWindowsNodeMxcStatus.mockResolvedValueOnce({
      ...status("node-local"),
      requestedMode: "limited-dacl",
      effectiveStrength: "limited-dacl",
      effectiveTier: "appcontainer-dacl",
      effectiveEnabled: true,
      ambientAccess: ambientAccess({ desktop: "read-write" }),
      folders: [{ path: String.raw`C:\Work`, access: "ro" }],
      durableApprovals: {
        records: [
          {
            schemaVersion: 1,
            id: "remembered-command",
            executablePath: String.raw`C:\Windows\System32\hostname.exe`,
            executableSha256: "sha",
            argv: [],
            commandText: "hostname.exe",
            cwdBinding: "isolated-scratch:v1",
            declaredAccess: [],
            agentId: null,
            sessionKey: "main",
            policyFingerprint: "policy",
            approvalPlanContract: "microclaw.windows-node-approval-plan.v2",
            createdAt: new Date(0).toISOString(),
            lastUsedAt: null,
          },
        ],
        invalidRecords: 0,
        warning: null,
      },
      lifecycleState: {
        phase: "active",
        detail: null,
        updatedAt: new Date(0).toISOString(),
      },
    });
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();

    const policy = wrapper.find(".mxc-folder-policy");
    expect(policy.text()).not.toContain("Limited additional filesystem grants");
    expect(policy.text()).not.toContain("add access");
    expect(policy.text()).not.toContain("not an exclusive allowlist");
    expect(policy.text()).not.toContain("Read-only cannot reduce access");
    expect(wrapper.find('[data-testid="mxc-limited-approvals"]').exists()).toBe(false);
    expect(wrapper.find(".mxc-card").text()).not.toContain("hostname.exe");

    expect(wrapper.find('[data-testid="mxc-ambient-compact"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="mxc-ambient-diagnostics"]').exists()).toBe(false);

    expect(wrapper.find('[data-testid="mxc-technical-details-toggle"]').exists()).toBe(false);
    expect(wrapper.find(".mxc-card").text()).not.toContain("OpenClaw roaming state");
    expect(wrapper.find(".mxc-card").text()).not.toContain("ambient-hash-1");
  });

  it.each([null, { ...ambientAccess(), entries: [] }])(
    "does not show retired ambient-access warnings for legacy status: %j",
    async (assessment) => {
      routeState.section = "security";
      getWindowsNodeMxcStatus.mockResolvedValueOnce({
        ...status("node-local"),
        requestedMode: "limited-dacl",
        effectiveStrength: "limited-dacl",
        effectiveEnabled: true,
        ambientAccess: assessment,
        lifecycleState: { phase: "active", detail: null, updatedAt: new Date(0).toISOString() },
      });
      const wrapper = shallowMount(SettingsView, {
        global: { plugins: [createPinia()] },
      });
      await flushPromises();

      expect(wrapper.find('[data-testid="mxc-ambient-compact"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="mxc-status-summary"]').exists()).toBe(false);
      wrapper.unmount();
    },
  );

  it.each(["validating", "starting-active"] as const)(
    "retains visible feedback and a disabled switch during %s",
    async (phase) => {
      routeState.section = "security";
      getWindowsNodeMxcStatus.mockResolvedValueOnce({
        ...status("node-local"),
        lifecycleState: {
          phase,
          detail: "Updating sandbox protection.",
          updatedAt: new Date(0).toISOString(),
        },
      });
      const wrapper = shallowMount(SettingsView, {
        global: { plugins: [createPinia()] },
      });
      await flushPromises();

      expect(wrapper.get('[data-testid="mxc-status-summary"]').text()).toContain("Starting");
      expect(wrapper.find(".mxc-card").text()).toContain("Updating sandbox protection.");
      expect(wrapper.findComponent(ElSwitch).props("disabled")).toBe(true);
      expect(setWindowsNodeMxcEnabled).not.toHaveBeenCalled();
      wrapper.unmount();
    },
  );

  it("keeps action-required feedback after an active snapshot can no longer be inspected", async () => {
    routeState.section = "security";
    getWindowsNodeMxcStatus
      .mockResolvedValueOnce({
        ...status("node-local"),
        effectiveStrength: "full",
        effectiveEnabled: true,
        lifecycleState: { phase: "active", detail: null, updatedAt: new Date(0).toISOString() },
      })
      .mockRejectedValueOnce(new Error("Protection status unavailable"));
    vi.spyOn(ElMessage, "error");
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="mxc-status-summary"]').exists()).toBe(false);

    await wrapper
      .findAll(".settings-menu-item")
      .find((item) => item.text() === "General")!
      .trigger("click");
    await wrapper
      .findAll(".settings-menu-item")
      .find((item) => item.text() === "Security")!
      .trigger("click");
    await flushPromises();

    expect(wrapper.get('[data-testid="mxc-status-error"]').text()).toContain(
      "Protection status unavailable",
    );
    expect(wrapper.get('[data-testid="mxc-status-summary"]').text()).toContain("Action required");
    wrapper.unmount();
  });

  it("stages RO and RW roots through the shared trusted picker API", async () => {
    routeState.section = "security";
    getWindowsNodeMxcStatus.mockResolvedValueOnce(status("node-local"));
    stageFolder
      .mockResolvedValueOnce({
        ok: true,
        dirs: { rw: ["C:\\Work"], ro: [] },
      })
      .mockResolvedValueOnce({
        ok: true,
        dirs: { rw: ["C:\\Work"], ro: ["C:\\Docs"] },
      });
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();

    await wrapper.find('[data-testid="mxc-add-rw"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="mxc-add-ro"]').trigger("click");
    await flushPromises();

    expect(stageFolder).toHaveBeenNthCalledWith(1, {
      access: "rw",
      draft: { rw: [], ro: [] },
    });
    expect(stageFolder).toHaveBeenNthCalledWith(2, {
      access: "ro",
      draft: { rw: ["C:\\Work"], ro: [] },
    });
    expect(setFolderPolicy).not.toHaveBeenCalled();
    expect(applyFolderPolicy).not.toHaveBeenCalled();
    expect(wrapper.find(".mxc-folder-policy").text()).toContain("C:\\Work");
    expect(wrapper.find(".mxc-folder-policy").text()).toContain("C:\\Docs");
  });

  it("keeps child folders visible and saved when a parent is added and removed", async () => {
    routeState.section = "security";
    const parent = "C:\\Users\\Alice";
    const children = {
      rw: ["C:\\Users\\Alice\\Desktop"],
      ro: ["C:\\Users\\Alice\\Documents"],
    };
    const initial = {
      ...status("node-local"),
      folders: [
        { path: children.rw[0], access: "rw" as const },
        { path: children.ro[0], access: "ro" as const },
      ],
    };
    getWindowsNodeMxcStatus.mockResolvedValue(initial);
    stageFolder.mockResolvedValue({
      ok: true,
      dirs: { rw: [parent, ...children.rw], ro: children.ro },
    });
    applyFolderPolicy.mockImplementation(async (policy) => ({
      ...initial,
      folders: [
        ...policy.rw.map((path: string) => ({ path, access: "rw" })),
        ...policy.ro.map((path: string) => ({ path, access: "ro" })),
      ],
    }));
    const wrapper = shallowMount(SettingsView, { global: { plugins: [createPinia()] } });
    await flushPromises();

    await wrapper.get('[data-testid="mxc-add-rw"]').trigger("click");
    await flushPromises();
    expect(stageFolder).toHaveBeenCalledWith({ access: "rw", draft: children });
    await applyChanges(wrapper);
    expect(applyFolderPolicy).toHaveBeenLastCalledWith({
      rw: [parent, ...children.rw],
      ro: children.ro,
    });
    expect(wrapper.get('[data-testid="mxc-folder-overlap-hint"]').text()).toContain(
      "most specific",
    );
    for (const child of [...children.rw, ...children.ro])
      expect(wrapper.get(".mxc-folder-policy").text()).toContain(child);

    const parentRow = wrapper
      .findAll(".mxc-folder-policy .dir-item")
      .find((row) => row.get(".dir-path").text() === parent);
    expect(parentRow).toBeDefined();
    await parentRow!.get(".tag-remove").trigger("click");
    await flushPromises();
    expect(validateFolderPolicy).toHaveBeenLastCalledWith(children);
    await applyChanges(wrapper);
    expect(applyFolderPolicy).toHaveBeenLastCalledWith(children);
    for (const child of [...children.rw, ...children.ro])
      expect(wrapper.get(".mxc-folder-policy").text()).toContain(child);
    wrapper.unmount();
  });

  it("does not expose the retired AppContainer controls when MXC is Off", async () => {
    routeState.section = "security";
    getWindowsNodeMxcStatus.mockResolvedValue(offStatus());
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();

    expect(wrapper.find('[data-testid="sandbox-add-rw"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain("AppContainer");
    expect(wrapper.get('[data-testid="mxc-off-disclosure"]').text()).toBe(
      "MXC is off. Tools run without MXC isolation.",
    );
    expect(stageFolder).not.toHaveBeenCalled();
    expect(setFolderPolicy).not.toHaveBeenCalled();
  });

  it("stages changed and removed roots without updating the active policy", async () => {
    routeState.section = "security";
    const initial = {
      ...status("node-local"),
      folders: [
        { path: "C:\\Work", access: "rw" },
        { path: "C:\\Docs", access: "ro" },
      ],
    } satisfies WindowsNodeMxcStatus;
    getWindowsNodeMxcStatus.mockResolvedValueOnce(initial);
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();

    await wrapper.find('[data-testid="mxc-change-ro"]').trigger("click");
    await flushPromises();
    expect(validateFolderPolicy).toHaveBeenLastCalledWith({
      rw: [],
      ro: ["C:\\Docs", "C:\\Work"],
    });

    const removeButtons = wrapper.findAll(".mxc-folder-policy .tag-remove");
    await removeButtons[0].trigger("click");
    await flushPromises();
    expect(validateFolderPolicy).toHaveBeenLastCalledWith({ rw: [], ro: ["C:\\Work"] });
    expect(setFolderPolicy).not.toHaveBeenCalled();
    expect(applyFolderPolicy).not.toHaveBeenCalled();
  });

  it("stages folder edits without mutating the active MXC policy", async () => {
    routeState.section = "security";
    getWindowsNodeMxcStatus.mockResolvedValueOnce({
      ...status("node-local"),
      folders: [
        { path: "C:\\Work", access: "rw" },
        { path: "C:\\Docs", access: "ro" },
      ],
    });
    stageFolder.mockResolvedValue({
      ok: true,
      dirs: { rw: ["C:\\Work", "C:\\New"], ro: ["C:\\Docs"] },
    });
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();

    const policy = wrapper.find(".mxc-folder-policy");
    expect(policy.text()).not.toContain("Changes are staged only");
    expect(policy.find('[data-testid="mxc-add-rw"]').attributes("disabled")).toBe("false");
    await policy.find('[data-testid="mxc-add-rw"]').trigger("click");
    await flushPromises();
    expect(stageFolder).toHaveBeenCalledWith({
      access: "rw",
      draft: { rw: ["C:\\Work"], ro: ["C:\\Docs"] },
    });
    expect(policy.text()).toContain("C:\\New");
    expect(wrapper.find('[data-testid="mxc-apply-changes"]').exists()).toBe(true);
    expect(setFolderPolicy).not.toHaveBeenCalled();
  });

  it("confirms and applies the complete staged policy through one lifecycle transaction", async () => {
    routeState.section = "security";
    const initial = {
      ...status("node-local"),
      folders: [{ path: "C:\\Work", access: "rw" as const }],
    };
    getWindowsNodeMxcStatus.mockResolvedValueOnce(initial);
    stageFolder.mockResolvedValue({
      ok: true,
      dirs: { rw: ["C:\\Work"], ro: ["C:\\Docs"] },
    });
    applyFolderPolicy.mockResolvedValue({
      ...initial,
      effectiveEnabled: true,
      gatewayPolicyState: "active",
      lifecycleState: {
        phase: "active",
        detail: "Approved folder policy applied",
        updatedAt: new Date().toISOString(),
      },
      folders: [
        { path: "C:\\Work", access: "rw" },
        { path: "C:\\Docs", access: "ro" },
      ],
    });
    vi.spyOn(ElMessageBox, "confirm").mockResolvedValue("confirm" as never);
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();

    await wrapper.find('[data-testid="mxc-add-ro"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="mxc-apply-changes"]').trigger("click");
    await flushPromises();

    expect(applyFolderPolicy).toHaveBeenCalledWith({
      rw: ["C:\\Work"],
      ro: ["C:\\Docs"],
    });
  });

  it.each([
    ["en-US", "active"],
    ["zh-CN", "active"],
    ["en-US", "locked"],
    ["zh-CN", "locked"],
    ["en-US", "off"],
    ["zh-CN", "off"],
  ] as const)(
    "omits saved diagnostics and shows recovery only in the applied sandbox mode in %s while %s",
    async (locale, phase) => {
      routeState.section = "security";
      setLocale(locale);
      const initial = phase === "off" ? offStatus() : status("node-local");
      if (phase === "active") {
        initial.effectiveEnabled = true;
        initial.effectiveStrength = "full";
        initial.lifecycleState.phase = "active";
      }
      initial.folders = [{ path: "C:\\Current", access: "rw" }];
      initial.folderPolicyRecovery = {
        previous: { rw: ["C:\\Previous"], ro: [] },
        draft: { rw: ["C:\\Draft"], ro: [] },
        updatedAt: new Date(0).toISOString(),
        failurePhase: "validating",
        lastError:
          "WindowsNodeMxcDatabasePreparationError: master-archive: agent-database-inspection-failed",
      };
      const savedRecovery = structuredClone(initial.folderPolicyRecovery);
      getWindowsNodeMxcStatus.mockResolvedValueOnce(initial);
      const errorMessage = vi.spyOn(ElMessage, "error");
      const wrapper = shallowMount(SettingsView, {
        global: { plugins: [createPinia()] },
      });
      await flushPromises();

      expect(wrapper.find(".mxc-folder-policy .mxc-alert-error").exists()).toBe(false);
      expect(wrapper.text()).not.toContain("The last apply remained safely locked");
      expect(wrapper.text()).not.toContain("上次应用失败后已安全锁定");
      expect(wrapper.text()).not.toContain(savedRecovery.lastError);
      expect(wrapper.text()).not.toContain(savedRecovery.failurePhase);
      if (phase === "off") {
        expect(wrapper.find(".mxc-folder-policy").exists()).toBe(false);
        await stageSandbox(wrapper);
        expect(wrapper.find(".mxc-folder-policy").exists()).toBe(false);
        expect(wrapper.find('[data-testid="mxc-stage-previous-folder-policy"]').exists()).toBe(
          false,
        );
        expect(initial.folderPolicyRecovery).toEqual(savedRecovery);
        expect(errorMessage).not.toHaveBeenCalled();
        expect(setWindowsNodeMxcEnabled).not.toHaveBeenCalled();
        wrapper.unmount();
        return;
      }
      const policy = wrapper.get(".mxc-folder-policy");
      expect(policy.findAll(".dir-path").map((entry) => entry.text())).toEqual(["C:\\Current"]);
      expect(wrapper.find('[data-testid="mxc-apply-changes"]').exists()).toBe(false);
      const stagePrevious = policy.get('[data-testid="mxc-stage-previous-folder-policy"]');
      expect(stagePrevious.text()).toBe(
        locale === "en-US" ? "Stage previous policy" : "暂存以前的策略",
      );
      expect(stagePrevious.attributes("disabled")).toBe("false");
      await stagePrevious.trigger("click");
      await flushPromises();

      expect(policy.findAll(".dir-path").map((entry) => entry.text())).toEqual(["C:\\Previous"]);
      expect(wrapper.find('[data-testid="mxc-apply-changes"]').exists()).toBe(true);
      const cancel = wrapper.get('[data-testid="mxc-cancel-changes"]');
      expect(cancel.text()).toBe(locale === "en-US" ? "Cancel" : "取消");
      await cancel.trigger("click");
      await flushPromises();

      expect(wrapper.find('[data-testid="mxc-apply-changes"]').exists()).toBe(false);
      expect(
        wrapper
          .get(".mxc-folder-policy")
          .findAll(".dir-path")
          .map((entry) => entry.text()),
      ).toEqual(["C:\\Current"]);
      expect(initial.folderPolicyRecovery).toEqual(savedRecovery);
      expect(errorMessage).not.toHaveBeenCalled();
      expect(setFolderPolicy).not.toHaveBeenCalled();
      expect(applyFolderPolicy).not.toHaveBeenCalled();
      expect(setWindowsNodeMxcEnabled).not.toHaveBeenCalled();
      wrapper.unmount();
    },
  );

  it("reports live folder Apply failures without displaying saved diagnostics", async () => {
    routeState.section = "security";
    const initial: WindowsNodeMxcStatus = {
      ...status("node-local"),
      folders: [{ path: "C:\\Work", access: "rw" }],
      folderPolicyRecovery: {
        previous: { rw: ["C:\\Work"], ro: [] },
        draft: { rw: ["C:\\Work"], ro: ["C:\\Docs"] },
        updatedAt: new Date(0).toISOString(),
        failurePhase: "persisting",
        lastError: "Historical folder-policy error.",
      },
    };
    getWindowsNodeMxcStatus.mockResolvedValueOnce(initial).mockResolvedValue({
      ...initial,
      lifecycleState: {
        phase: "failed",
        detail: "Protection remains locked. Retry folder policy apply.",
        updatedAt: new Date(0).toISOString(),
      },
    });
    stageFolder.mockResolvedValueOnce({
      ok: true,
      dirs: { rw: ["C:\\Work"], ro: ["C:\\Docs"] },
    });
    applyFolderPolicy.mockRejectedValueOnce(new Error("Current folder-policy Apply failed."));
    vi.spyOn(ElMessageBox, "confirm").mockResolvedValue("confirm" as never);
    const errorMessage = vi.spyOn(ElMessage, "error");
    const successMessage = vi.spyOn(ElMessage, "success");
    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();

    await wrapper.get('[data-testid="mxc-add-ro"]').trigger("click");
    await flushPromises();
    await wrapper.get('[data-testid="mxc-apply-changes"]').trigger("click");
    await flushPromises();

    expect(applyFolderPolicy).toHaveBeenCalledExactlyOnceWith({
      rw: ["C:\\Work"],
      ro: ["C:\\Docs"],
    });
    expect(errorMessage).toHaveBeenCalledExactlyOnceWith("Current folder-policy Apply failed.");
    expect(successMessage).not.toHaveBeenCalled();
    expect(getWindowsNodeMxcStatus).toHaveBeenCalledTimes(2);
    expect(wrapper.get('[data-testid="mxc-status-summary"]').text()).toContain("Action required");
    expect(
      wrapper
        .findAll(".mxc-primary-detail")
        .map((detail) => detail.text())
        .join(" "),
    ).toContain("Protection remains locked. Retry folder policy apply.");
    expect(wrapper.find(".mxc-folder-policy .mxc-alert-error").exists()).toBe(false);
    expect(wrapper.text()).not.toContain("Historical folder-policy error.");
    expect(wrapper.text()).not.toContain("persisting");
    expect(wrapper.find('[data-testid="mxc-stage-previous-folder-policy"]').exists()).toBe(true);
    expect(setFolderPolicy).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("cancels all staged security changes without affecting actual protection", async () => {
    routeState.section = "security";
    getWindowsNodeMxcStatus.mockResolvedValue({
      ...status("node-local"),
      effectiveEnabled: true,
      effectiveStrength: "full",
      lifecycleState: { phase: "active", detail: null, updatedAt: new Date(0).toISOString() },
      folders: [{ path: "C:\\Work", access: "rw" }],
    });
    stageFolder.mockResolvedValue({ ok: true, dirs: { rw: ["C:\\Work"], ro: ["C:\\Docs"] } });
    const wrapper = shallowMount(SettingsView, { global: { plugins: [createPinia()] } });
    await flushPromises();
    expect(wrapper.findAll(".mxc-sandbox-label")).toHaveLength(1);
    expect(wrapper.find(".mxc-heading").exists()).toBe(false);
    expect(wrapper.text()).not.toContain("Full hard-boundary approved folders");
    expect(wrapper.findComponent(ElSwitch).props("activeText")).toBe("");
    expect(wrapper.findComponent(ElSwitch).props("inactiveText")).toBe("");

    await wrapper.get('[data-testid="mxc-add-ro"]').trigger("click");
    await flushPromises();
    await stageConsent(wrapper);
    await stageSandbox(wrapper);
    expect(wrapper.find(".mxc-folder-policy").exists()).toBe(true);
    expect(wrapper.find('[data-testid="mxc-off-disclosure"]').exists()).toBe(false);
    const consent = wrapper.get('[data-testid="command-consent-settings"]').element;
    const actions = wrapper.get('[data-testid="mxc-apply-changes"]').element;
    expect(
      consent.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(actions.textContent).toBe("Apply changes");
    await wrapper.get('[data-testid="mxc-cancel-changes"]').trigger("click");
    expect(wrapper.findComponent(ElSwitch).props("modelValue")).toBe(true);
    expect(wrapper.findComponent(ElSelect).props("modelValue")).toBe("ask-when-needed");
    expect(wrapper.get(".mxc-folder-policy").text()).toContain("C:\\Work");
    expect(wrapper.get(".mxc-folder-policy").text()).not.toContain("C:\\Docs");
    expect(wrapper.find('[data-testid="mxc-apply-changes"]').exists()).toBe(false);
    expect(setFolderPolicy).not.toHaveBeenCalled();
    expect(applyFolderPolicy).not.toHaveBeenCalled();
    expect(setWindowsNodeMxcEnabled).not.toHaveBeenCalled();
    expect(window.openclaw.commandConsent.setMode).not.toHaveBeenCalled();
    expect(ElMessageBox.confirm).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("preserves pending mode and folder choices across display refreshes and toggle-back", async () => {
    routeState.section = "security";
    const initial = {
      ...status("node-local"),
      folders: [{ path: "C:\\Work", access: "rw" as const }],
    };
    getWindowsNodeMxcStatus.mockResolvedValue(initial);
    let update!: Parameters<OpenClawAPI["windowsNodeMxc"]["onDisplayStatus"]>[0];
    window.openclaw.windowsNodeMxc.onDisplayStatus = (callback) => {
      update = callback;
      return vi.fn();
    };
    stageFolder.mockResolvedValue({ ok: true, dirs: { rw: ["C:\\Work"], ro: ["C:\\Docs"] } });
    const wrapper = shallowMount(SettingsView, { global: { plugins: [createPinia()] } });
    await flushPromises();
    await stageSandbox(wrapper);
    await stageSandbox(wrapper);
    expect(wrapper.find('[data-testid="mxc-apply-changes"]').exists()).toBe(false);
    await wrapper.get('[data-testid="mxc-add-ro"]').trigger("click");
    await flushPromises();
    await stageSandbox(wrapper);
    update({ status: null, verifiedAt: null, refreshing: true, error: null });
    update({ status: initial, verifiedAt: 200, refreshing: false, error: null });
    await flushPromises();
    expect(wrapper.findComponent(ElSwitch).props("modelValue")).toBe(false);
    await stageSandbox(wrapper);
    expect(wrapper.get(".mxc-folder-policy").text()).toContain("C:\\Docs");
    expect(setWindowsNodeMxcEnabled).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it.each([true, false])(
    "stages consent and applies without restarting while sandboxing On=%s",
    async (enabled) => {
      routeState.section = "security";
      getWindowsNodeMxcStatus.mockResolvedValue(
        enabled
          ? status("node-local")
          : offStatus({
              probe: { ...status("node-local").probe!, outcome: "unsupported" },
              fullAvailability: null,
              limitedAvailability: null,
            }),
      );
      const wrapper = shallowMount(SettingsView, { global: { plugins: [createPinia()] } });
      await flushPromises();
      expect(wrapper.find("el-radio-group").exists()).toBe(false);
      await stageConsent(wrapper);
      expect(window.openclaw.commandConsent.setMode).not.toHaveBeenCalled();
      expect(wrapper.get('[data-testid="mxc-apply-changes"]').attributes("disabled")).toBe("false");
      expect(wrapper.get('[data-testid="mxc-change-impact"]').text()).toContain(
        "The Gateway will not restart.",
      );
      await applyChanges(wrapper);
      expect(window.openclaw.commandConsent.setMode).toHaveBeenCalledExactlyOnceWith(
        "allow-always",
      );
      expect(ElMessageBox.confirm).not.toHaveBeenCalled();
      expect(setWindowsNodeMxcEnabled).not.toHaveBeenCalled();
      expect(applyFolderPolicy).not.toHaveBeenCalled();
      expect(wrapper.find('[data-testid="mxc-apply-changes"]').exists()).toBe(false);
      wrapper.unmount();
    },
  );

  it.each([true, false])(
    "omits retired Canvas media controls while sandboxing On=%s",
    async (enabled) => {
      routeState.section = "security";
      getWindowsNodeMxcStatus.mockResolvedValue(enabled ? status("node-local") : offStatus());
      const wrapper = shallowMount(SettingsView, { global: { plugins: [createPinia()] } });
      await flushPromises();
      expect(wrapper.find('[data-testid="canvas-media-settings"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="canvas-media-hosts"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="mxc-apply-changes"]').exists()).toBe(false);
      wrapper.unmount();
    },
  );

  it.each([true, false])(
    "awaits pending folders, then consent, then mode when the current mode is On=%s",
    async (enabled) => {
      routeState.section = "security";
      const initial = status("node-local");
      let update!: Parameters<OpenClawAPI["windowsNodeMxc"]["onDisplayStatus"]>[0];
      window.openclaw.windowsNodeMxc.onDisplayStatus = (callback) => {
        update = callback;
        return vi.fn();
      };
      const folders = { rw: ["C:\\Work"], ro: ["C:\\Docs"] };
      const updated = {
        ...initial,
        folders: [
          { path: "C:\\Work", access: "rw" as const },
          { path: "C:\\Docs", access: "ro" as const },
        ],
      };
      getWindowsNodeMxcStatus.mockResolvedValue(initial);
      stageFolder.mockResolvedValue({ ok: true, dirs: folders });
      let finishFolders!: () => void;
      const pendingFolders = new Promise<void>((resolve) => {
        finishFolders = resolve;
      });
      const folderOperation = enabled ? applyFolderPolicy : setFolderPolicy;
      folderOperation.mockImplementation(async (draft) => {
        expect(isProxy(draft)).toBe(false);
        expect(structuredClone(draft)).toEqual(folders);
        await pendingFolders;
        return enabled ? updated : folders;
      });
      let finishConsent!: () => void;
      vi.mocked(window.openclaw.commandConsent.setMode).mockImplementation(async () => {
        await new Promise<void>((resolve) => {
          finishConsent = resolve;
        });
        return "allow-always";
      });
      setWindowsNodeMxcEnabled.mockResolvedValue({
        ...(enabled ? offStatus() : status("node-local")),
        folders: updated.folders,
      });
      const wrapper = shallowMount(SettingsView, { global: { plugins: [createPinia()] } });
      await flushPromises();
      await wrapper.get('[data-testid="mxc-add-ro"]').trigger("click");
      await flushPromises();
      if (!enabled) {
        update({ status: offStatus(), verifiedAt: 200, refreshing: false, error: null });
        await flushPromises();
        expect(wrapper.find(".mxc-folder-policy").exists()).toBe(false);
      }
      await stageConsent(wrapper);
      await stageSandbox(wrapper);
      expect(folderOperation).not.toHaveBeenCalled();
      expect(window.openclaw.commandConsent.setMode).not.toHaveBeenCalled();
      expect(wrapper.get('[data-testid="mxc-change-impact"]').text()).toContain(
        "Folder changes will be applied first.",
      );
      await applyChanges(wrapper);
      expect(ElMessageBox.confirm).not.toHaveBeenCalled();
      expect(folderOperation).toHaveBeenCalledExactlyOnceWith(folders);
      expect(window.openclaw.commandConsent.setMode).not.toHaveBeenCalled();
      expect(setWindowsNodeMxcEnabled).not.toHaveBeenCalled();
      expect(wrapper.findComponent(ElSelect).props("disabled")).toBe(true);
      finishFolders();
      await flushPromises();
      expect(window.openclaw.commandConsent.setMode).toHaveBeenCalledExactlyOnceWith(
        "allow-always",
      );
      expect(setWindowsNodeMxcEnabled).not.toHaveBeenCalled();
      finishConsent();
      await flushPromises();
      expect(setWindowsNodeMxcEnabled).toHaveBeenCalledExactlyOnceWith({ enabled: !enabled });
      expect(wrapper.find('[data-testid="mxc-apply-changes"]').exists()).toBe(false);
      wrapper.unmount();
    },
  );

  it.each([true, false])(
    "keeps folders tied to the applied mode, not the pending toggle, from On=%s",
    async (enabled) => {
      routeState.section = "security";
      const folders = [{ path: "C:\\Work", access: "rw" as const }];
      getWindowsNodeMxcStatus.mockResolvedValue({
        ...(enabled ? status("node-local") : offStatus()),
        folders,
      });
      setWindowsNodeMxcEnabled.mockResolvedValue({
        ...(enabled ? offStatus() : status("node-local")),
        folders,
      });
      const wrapper = shallowMount(SettingsView, { global: { plugins: [createPinia()] } });
      await flushPromises();
      expect(wrapper.find(".mxc-folder-policy").exists()).toBe(enabled);
      await stageSandbox(wrapper);
      expect(wrapper.findComponent(ElSwitch).props("modelValue")).toBe(!enabled);
      expect(wrapper.find(".mxc-folder-policy").exists()).toBe(enabled);
      expect(setWindowsNodeMxcEnabled).not.toHaveBeenCalled();
      await applyChanges(wrapper);
      expect(wrapper.find(".mxc-folder-policy").exists()).toBe(!enabled);
      expect(setWindowsNodeMxcEnabled).toHaveBeenCalledExactlyOnceWith({ enabled: !enabled });
      wrapper.unmount();
    },
  );

  it.each(["folders", "consent", "mode"] as const)(
    "stops after a %s failure and retries only unapplied changes",
    async (failure) => {
      routeState.section = "security";
      const initial = status("node-local");
      const folders = [{ path: "C:\\Work", access: "rw" as const }];
      getWindowsNodeMxcStatus.mockResolvedValue(initial);
      stageFolder.mockResolvedValue({ ok: true, dirs: { rw: ["C:\\Work"], ro: [] } });
      const persisted = await window.openclaw.settings.get();
      vi.mocked(window.openclaw.settings.get).mockImplementation(async () => persisted);
      applyFolderPolicy.mockImplementation(async () => {
        const updated = { ...initial, folders };
        getWindowsNodeMxcStatus.mockResolvedValue(updated);
        return updated;
      });
      vi.mocked(window.openclaw.commandConsent.setMode).mockImplementation(async (mode) => {
        persisted.commandConsentMode = mode;
        return mode;
      });
      setWindowsNodeMxcEnabled.mockResolvedValue(offStatus({ folders }));
      const failedOperation =
        failure === "folders"
          ? applyFolderPolicy
          : failure === "consent"
            ? vi.mocked(window.openclaw.commandConsent.setMode)
            : setWindowsNodeMxcEnabled;
      failedOperation.mockRejectedValueOnce(new Error(`${failure} failed`));
      const errorMessage = vi.spyOn(ElMessage, "error");
      const successMessage = vi.spyOn(ElMessage, "success");
      const wrapper = shallowMount(SettingsView, { global: { plugins: [createPinia()] } });
      await flushPromises();
      await wrapper.get('[data-testid="mxc-add-rw"]').trigger("click");
      await flushPromises();
      await stageConsent(wrapper);
      await stageSandbox(wrapper);
      await applyChanges(wrapper);
      expect(errorMessage).toHaveBeenCalledWith(`${failure} failed`);
      expect(successMessage).not.toHaveBeenCalled();
      expect(applyFolderPolicy).toHaveBeenCalledTimes(1);
      expect(window.openclaw.commandConsent.setMode).toHaveBeenCalledTimes(
        failure === "folders" ? 0 : 1,
      );
      expect(setWindowsNodeMxcEnabled).toHaveBeenCalledTimes(failure === "mode" ? 1 : 0);
      expect(wrapper.findComponent(ElSwitch).props("modelValue")).toBe(false);
      await applyChanges(wrapper);
      expect(applyFolderPolicy).toHaveBeenCalledTimes(failure === "folders" ? 2 : 1);
      expect(window.openclaw.commandConsent.setMode).toHaveBeenCalledTimes(
        failure === "consent" ? 2 : 1,
      );
      expect(setWindowsNodeMxcEnabled).toHaveBeenCalledTimes(failure === "mode" ? 2 : 1);
      expect(wrapper.find('[data-testid="mxc-apply-changes"]').exists()).toBe(false);
      wrapper.unmount();
    },
  );

  it("prevents duplicate apply requests while a folder update is running", async () => {
    routeState.section = "security";
    const initial = status("node-local");
    getWindowsNodeMxcStatus.mockResolvedValue(initial);
    stageFolder.mockResolvedValue({ ok: true, dirs: { rw: ["C:\\Work"], ro: [] } });
    let finish!: (value: WindowsNodeMxcStatus) => void;
    applyFolderPolicy.mockReturnValueOnce(
      new Promise<WindowsNodeMxcStatus>((resolve) => {
        finish = resolve;
      }),
    );
    const wrapper = shallowMount(SettingsView, { global: { plugins: [createPinia()] } });
    await flushPromises();
    await wrapper.get('[data-testid="mxc-add-rw"]').trigger("click");
    await flushPromises();
    await applyChanges(wrapper);
    await applyChanges(wrapper);
    expect(ElMessageBox.confirm).not.toHaveBeenCalled();
    expect(wrapper.findComponent(ElSwitch).props("disabled")).toBe(true);
    expect(applyFolderPolicy).toHaveBeenCalledTimes(1);
    finish({ ...initial, folders: [{ path: "C:\\Work", access: "rw" }] });
    await flushPromises();
    expect(setWindowsNodeMxcEnabled).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="mxc-apply-changes"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("verifies the actual Off snapshot when the mode API returns no status", async () => {
    routeState.section = "security";
    getWindowsNodeMxcStatus
      .mockResolvedValueOnce(status("node-local"))
      .mockResolvedValue(offStatus());
    setWindowsNodeMxcEnabled.mockResolvedValueOnce(null);
    const wrapper = shallowMount(SettingsView, { global: { plugins: [createPinia()] } });
    await flushPromises();
    await toggleSandbox(wrapper);
    expect(getWindowsNodeMxcStatus).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[data-testid="mxc-off-disclosure"]').exists()).toBe(true);
    expect(wrapper.find(".mxc-folder-policy").exists()).toBe(false);
    expect(wrapper.find('[data-testid="mxc-apply-changes"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("does not apply pending consent while active work is streaming", async () => {
    routeState.section = "security";
    const pinia = createPinia();
    const wrapper = shallowMount(SettingsView, { global: { plugins: [pinia] } });
    await flushPromises();
    await stageConsent(wrapper);
    useChatStore(pinia).streaming = true;
    await wrapper.vm.$nextTick();
    expect(wrapper.findComponent(ElSelect).props("disabled")).toBe(true);
    await applyChanges(wrapper);
    expect(ElMessageBox.confirm).not.toHaveBeenCalled();
    expect(window.openclaw.commandConsent.setMode).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it.each([
    ["en-US", "Usage", "Refresh", "Retry"],
    ["zh-CN", "用量", "刷新", "重试"],
  ] as const)(
    "keeps the Usage icon accessible, disables duplicate refresh and recovers after failure in %s",
    async (locale, usageLabel, refreshLabel, retryLabel) => {
      const stats = {
        totalSpend: 0,
        totalTokens: 0,
        maxBudget: null,
        modelSpend: {},
        modelBreakdown: {},
        hasDetailedLogs: false,
      };
      const getStats = vi.fn().mockResolvedValue(stats);
      window.openclaw.usage = { ...createBrowserOpenClawMock().usage, getStats };
      const wrapper = shallowMount(SettingsView, {
        global: {
          plugins: [createPinia()],
          stubs: { SettingsSectionHeader: false },
        },
      });
      await flushPromises();
      setLocale(locale);
      await wrapper.vm.$nextTick();
      await wrapper
        .findAll(".settings-menu-item")
        .find((item) => item.text() === usageLabel)!
        .trigger("click");
      await flushPromises();

      const header = wrapper.get(".settings-section-header");
      expect(header.get("h3").text()).toBe(usageLabel);
      expect(header.find(".settings-section-description").exists()).toBe(false);
      const refresh = header.get<HTMLButtonElement>(".settings-section-actions .usage-refresh-btn");
      expect(refresh.attributes("type")).toBe("button");
      expect(refresh.attributes("aria-label")).toBe(refreshLabel);
      expect(refresh.attributes("title")).toBe(refreshLabel);
      expect(refresh.get("svg").attributes("aria-hidden")).toBe("true");
      let rejectRefresh!: (reason: Error) => void;
      getStats.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectRefresh = reject;
          }),
      );
      await refresh.trigger("click");
      expect(refresh.element.disabled).toBe(true);
      refresh.element.click();
      expect(getStats).toHaveBeenCalledTimes(2);

      rejectRefresh(new Error("Preview usage unavailable"));
      await flushPromises();
      expect(wrapper.find(".settings-content").text()).toContain("Preview usage unavailable");
      expect(wrapper.find(".usage-refresh-btn").exists()).toBe(false);
      expect(wrapper.get(".settings-section-header h3").text()).toBe(usageLabel);
      expect(wrapper.find(".settings-section-actions").exists()).toBe(false);
      await wrapper
        .findAll("el-button")
        .find((button) => button.text() === retryLabel)!
        .trigger("click");
      await flushPromises();
      expect(wrapper.get<HTMLButtonElement>(".usage-refresh-btn").element.disabled).toBe(false);
      expect(getStats).toHaveBeenCalledTimes(3);
      wrapper.unmount();
    },
  );

  it("localizes About copyright and opens the legal documents", async () => {
    const wrapper = shallowMount(SettingsView, {
      global: {
        plugins: [createPinia()],
      },
    });

    await flushPromises();
    await wrapper
      .findAll(".settings-menu-item")
      .find((item) => item.text() === "About")!
      .trigger("click");

    expect(wrapper.get(".copyright-notice").text()).toBe("Copyright © 2026 MicroClaw");
    const links = wrapper.findAll(".legal-link");
    expect(links.map((link) => link.text())).toEqual([
      "MicroClaw End User License Agreement",
      "Privacy Statement",
    ]);
    expect(links[0].attributes("href")).toBe("https://microclaw.microsoft.com/eula.en.html");
    expect(links[1].attributes("href")).toBe("https://www.microsoft.com/privacy/privacystatement");

    await links[0].trigger("click");
    await links[1].trigger("click");

    expect(openExternal.mock.calls).toEqual([
      ["https://microclaw.microsoft.com/eula.en.html"],
      ["https://www.microsoft.com/privacy/privacystatement"],
    ]);

    setLocale("zh-CN");
    await wrapper.vm.$nextTick();

    expect(links[0].text()).toBe("MicroClaw 最终用户许可协议");
    expect(links[0].attributes("href")).toBe("https://microclaw.microsoft.com/eula.html");
    expect(wrapper.get(".copyright-notice").text()).toBe("版权 © 2026 阿虾");
    wrapper.unmount();
  });
});

describe("SettingsView search autosave events", () => {
  type ProgressListener = Parameters<OpenClawAPI["config"]["onSearchProgress"]>[0];
  let emitSearchProgress: ProgressListener;
  let unsubscribeProgress: ReturnType<typeof vi.fn>;
  function control(tag: "select" | "option" | "input") {
    return defineComponent({
      name: `Search${tag}Control`,
      props: {
        modelValue: { type: String, default: "" },
        label: { type: String, default: "" },
        value: { type: String, default: "" },
      },
      emits: ["update:modelValue", "change", "blur", "keyup"],
      setup(props, { emit, slots }) {
        return () =>
          h(
            tag,
            {
              value: tag === "option" ? props.value : props.modelValue,
              onChange(event: Event) {
                emit("update:modelValue", (event.target as HTMLSelectElement).value);
                emit("change");
              },
              onInput: (event: Event) =>
                emit("update:modelValue", (event.target as HTMLInputElement).value),
              onBlur: () => emit("blur"),
              onKeyup: (event: KeyboardEvent) => emit("keyup", event),
            },
            tag === "option" ? props.label : slots.default?.(),
          );
      },
    });
  }
  const Select = control("select"),
    Option = control("option"),
    Input = control("input");
  let wrappers: VueWrapper[];
  let config: Record<string, unknown>;
  let read: ReturnType<typeof vi.fn>;
  let write: ReturnType<typeof vi.fn>;
  let toast: ReturnType<typeof vi.spyOn>;
  let unsubscribeDisplay: ReturnType<typeof vi.fn>;
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    return { promise, resolve, reject };
  }
  async function mountSearch() {
    const wrapper = shallowMount(SettingsView, {
      global: {
        plugins: [createPinia()],
        stubs: { "el-select": Select, "el-option": Option, "el-input": Input },
      },
    });
    wrappers.push(wrapper);
    await flushPromises();
    await wrapper
      .findAll(".settings-menu-item")
      .find((item) => item.text() === "Models")!
      .trigger("click");
    await flushPromises();
    // Count only search operations, after the component's initial/model-section reads.
    read.mockClear();
    write.mockClear();
    return wrapper;
  }
  const provider = (wrapper: VueWrapper) => wrapper.find('select[style*="130px"]');
  const key = (wrapper: VueWrapper) => wrapper.find("input.provider-key-input");
  const status = (wrapper: VueWrapper) => wrapper.find(".sub-label-row .status-indicator");

  beforeEach(() => {
    wrappers = [];
    routeState.section = "skills";
    setLocale("en-US");
    config = {
      models: {},
      unrelated: { keep: true },
      tools: {
        web: {
          search: { provider: "brave", apiKey: "BSA-initial" },
          fetch: { enabled: true },
          searchProviders: { legacy: true },
        },
      },
    };
    read = vi.fn(async () => structuredClone(config));
    write = vi.fn(async (next) => {
      config = next;
    });
    toast = vi.spyOn(ElMessage, "error").mockImplementation(() => ({ close: vi.fn() }));
    unsubscribeDisplay = vi.fn();
    unsubscribeProgress = vi.fn();
    window.openclaw = {
      config: {
        read,
        write,
        onSearchProgress: vi.fn((listener: ProgressListener) => {
          emitSearchProgress = listener;
          return unsubscribeProgress;
        }),
      },
      model: {
        ...createBrowserOpenClawMock().model,
        listGitHubCopilotModels: vi.fn().mockResolvedValue([]),
        getGitHubCopilotStatus: vi.fn().mockResolvedValue({ authenticated: false }),
      },
      windowsNodeMxc: {
        onDisplayStatus: vi.fn().mockReturnValue(unsubscribeDisplay),
      },
      settings: {
        get: vi
          .fn()
          .mockResolvedValue({ language: "en-US", themeMode: "light", privacyLevel: "basic" }),
        set: vi.fn().mockResolvedValue(undefined),
      },
    } as unknown as typeof window.openclaw;
  });
  afterEach(() => {
    wrappers.forEach((wrapper) => wrapper.unmount());
    toast.mockRestore();
    vi.useRealTimers();
  });

  it("shows real stages with elapsed time and stops observing on completion", async () => {
    const wrapper = await mountSearch();
    vi.useFakeTimers();
    const pending = deferred<void>();
    write.mockImplementationOnce(() => pending.promise);
    await key(wrapper).trigger("blur");
    await flushPromises();
    const { requestId } = write.mock.calls[0][2];
    expect(status(wrapper).text()).toBe("Preparing · 0s");
    await vi.advanceTimersByTimeAsync(22_000);
    expect(status(wrapper).text()).toBe("Preparing · 22s");
    emitSearchProgress({ requestId: "unrelated", stage: "fetching" });
    await flushPromises();
    expect(status(wrapper).text()).toBe("Preparing · 22s");
    emitSearchProgress({ requestId, stage: "installing" });
    await flushPromises();
    expect(status(wrapper).text()).toBe("Installing component · 22s");
    pending.resolve();
    await flushPromises();
    expect(status(wrapper).text()).toBe("Saved");
    expect(unsubscribeProgress).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    emitSearchProgress({ requestId, stage: "verifying" });
    await flushPromises();
    expect(status(wrapper).text()).toBe("Saved");
  });

  it("ignores progress for an edited form and cleans up when leaving during a write", async () => {
    const wrapper = await mountSearch();
    vi.useFakeTimers();
    const pending = deferred<void>();
    write.mockImplementationOnce(() => pending.promise);
    await key(wrapper).trigger("blur");
    await flushPromises();
    const { requestId } = write.mock.calls[0][2];
    await provider(wrapper).setValue("tavily");
    const invalid = status(wrapper).text();
    emitSearchProgress({ requestId, stage: "installing" });
    await flushPromises();
    expect(status(wrapper).text()).toBe(invalid);
    expect(vi.getTimerCount()).toBe(0);
    wrapper.unmount();
    wrappers = [];
    expect(unsubscribeProgress).toHaveBeenCalledOnce();
    pending.resolve();
    await flushPromises();
    expect(toast).not.toHaveBeenCalled();
  });

  it("stops the elapsed timer and subscription on failure", async () => {
    const wrapper = await mountSearch();
    vi.useFakeTimers();
    write.mockRejectedValueOnce(
      new Error("Error invoking remote method 'config:write': Error: installation failed"),
    );
    await key(wrapper).trigger("blur");
    await flushPromises();
    expect(status(wrapper).text()).toBe("Failed to save");
    expect(toast).toHaveBeenCalledWith("Save failed: installation failed");
    expect(unsubscribeProgress).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("loads the selected provider key from the Gateway plugin configuration", async () => {
    (config.tools as { web: { search: unknown } }).web.search = { provider: "brave" };
    config.plugins = {
      entries: { brave: { config: { webSearch: { apiKey: "BSA-plugin-key" } } } },
    };
    const wrapper = await mountSearch();
    expect((key(wrapper).element as HTMLInputElement).value).toBe("BSA-plugin-key");
    expect(wrapper.find('[data-testid="enable-web-search"]').exists()).toBe(false);
    expect(write).not.toHaveBeenCalled();
  });

  it("keeps captured Brave intent when switching to invalid Tavily during read", async () => {
    const wrapper = await mountSearch();
    const original = structuredClone(config);
    const pending = deferred<unknown>();
    read.mockImplementationOnce(() => pending.promise);
    await key(wrapper).setValue("  BSA-new  ");
    await key(wrapper).trigger("keyup", { key: "Enter" });
    await provider(wrapper).setValue("tavily");
    expect(status(wrapper).classes()).toContain("status-indicator--error");
    pending.resolve(structuredClone(config));
    await flushPromises();
    expect(write).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledWith(expect.anything(), original, {
      kind: "search-settings",
      requestId: expect.any(String),
    });
    expect(config).toMatchObject({
      unrelated: { keep: true },
      tools: {
        web: { search: { provider: "brave", apiKey: "BSA-new" }, fetch: { enabled: true } },
      },
    });
    expect((config.tools as { web: object }).web).not.toHaveProperty("searchProviders");
    expect(status(wrapper).classes()).toContain("status-indicator--error");
    expect(toast).not.toHaveBeenCalled();
  });

  it("deduplicates Enter/blur, serializes writes, and saves the latest valid provider/key", async () => {
    const wrapper = await mountSearch();
    const pending = deferred<void>();
    write.mockImplementationOnce(async (next) => {
      await pending.promise;
      config = next;
    });
    await key(wrapper).setValue("BSA-new");
    await key(wrapper).trigger("keyup", { key: "Enter" });
    await key(wrapper).trigger("blur");
    await provider(wrapper).setValue("tavily");
    await key(wrapper).setValue("tvly-old");
    await key(wrapper).trigger("blur");
    await key(wrapper).setValue("tvly-latest");
    await key(wrapper).trigger("keyup", { key: "Enter" });
    expect(write).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
    pending.resolve();
    await flushPromises();
    expect(write).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledTimes(2);
    expect(config).toMatchObject({
      tools: { web: { search: { provider: "tavily", apiKey: "tvly-latest" } } },
    });
    expect(status(wrapper).classes()).toContain("status-indicator--ok");
    await key(wrapper).setValue("tvly-unsaved");
    expect(status(wrapper).exists()).toBe(false);
  });

  it("does not mark an edited form saved when its pending write completes", async () => {
    const wrapper = await mountSearch();
    const pending = deferred<void>();
    write.mockImplementationOnce(() => pending.promise);
    await key(wrapper).setValue("BSA-writing");
    await key(wrapper).trigger("blur");
    await key(wrapper).setValue("BSA-unsaved");
    pending.resolve();
    await flushPromises();
    expect(status(wrapper).exists()).toBe(false);
    expect(write).toHaveBeenCalledTimes(1);
    await key(wrapper).trigger("blur");
    await flushPromises();
    expect(write).toHaveBeenCalledTimes(2);
    expect(status(wrapper).classes()).toContain("status-indicator--ok");
  });

  it.each([
    { label: "null", value: null },
    { label: "array", value: [] },
    { label: "undefined", value: undefined },
  ])("does not write a replacement config after unavailable read: $label", async ({ value }) => {
    const wrapper = await mountSearch();
    read.mockResolvedValueOnce(value);
    await provider(wrapper).setValue("parallel-free");
    await flushPromises();
    expect(write).not.toHaveBeenCalled();
    expect(status(wrapper).classes()).toContain("status-indicator--error");
    expect(toast).toHaveBeenCalledOnce();
  });

  it("shows read/write errors without retry and preserves a newer validation error", async () => {
    const wrapper = await mountSearch();
    read.mockRejectedValueOnce(new Error("read failed"));
    await key(wrapper).trigger("blur");
    await flushPromises();
    expect(write).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledTimes(1);
    write.mockRejectedValueOnce(new Error("write failed"));
    await key(wrapper).trigger("blur");
    await flushPromises();
    expect(write).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledTimes(2);
    const pending = deferred<void>();
    write.mockImplementationOnce(() => pending.promise);
    await key(wrapper).setValue("BSA-old");
    await key(wrapper).trigger("blur");
    await provider(wrapper).setValue("tavily");
    const invalid = status(wrapper).text();
    pending.reject(new Error("stale failure"));
    await flushPromises();
    expect(status(wrapper).text()).toBe(invalid);
    expect(toast).toHaveBeenCalledTimes(2);
  });

  it("does not start a write after unmount while config read is pending", async () => {
    const wrapper = await mountSearch();
    const pending = deferred<unknown>();
    read.mockImplementationOnce(() => pending.promise);
    await key(wrapper).trigger("blur");
    wrapper.unmount();
    wrappers = [];
    pending.resolve({});
    await flushPromises();
    expect(unsubscribeDisplay).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });

  it("saves the keyless provider without retaining a previous provider key", async () => {
    const wrapper = await mountSearch();
    await provider(wrapper).setValue("parallel-free");
    await flushPromises();
    expect(config).toMatchObject({ tools: { web: { search: { provider: "parallel-free" } } } });
    expect((config.tools as { web: { search: object } }).web.search).not.toHaveProperty("apiKey");
    expect(key(wrapper).exists()).toBe(false);
    expect(wrapper.get('[data-testid="web-search-settings"]').text()).toContain(
      "No API key required",
    );
    expect(status(wrapper).classes()).toContain("status-indicator--ok");
  });

  it.each([
    ["missing", undefined],
    ["disabled", { enabled: false, provider: "parallel-free" }],
  ])("explicitly enables the default provider when search is %s", async (_label, search) => {
    (config.tools as { web: Record<string, unknown> }).web.search = search;
    const wrapper = await mountSearch();
    expect(wrapper.text()).toContain("Not configured");
    expect(write).not.toHaveBeenCalled();
    await wrapper.get('[data-testid="enable-web-search"]').trigger("click");
    await flushPromises();
    expect(write).toHaveBeenCalledOnce();
    expect((config.tools as { web: { search: unknown } }).web.search).toEqual({
      provider: "parallel-free",
    });
    expect(wrapper.find('[data-testid="enable-web-search"]').exists()).toBe(false);
  });

  it.each([
    ["brave", ""],
    ["brave", "wrong"],
    ["tavily", "tvlywrong"],
  ])("retains the existing validation for %s / %s", async (selected, value) => {
    const wrapper = await mountSearch();
    if (selected !== "brave") await provider(wrapper).setValue(selected);
    await key(wrapper).setValue(value);
    await key(wrapper).trigger("blur");
    await flushPromises();
    expect(write).not.toHaveBeenCalled();
    expect(status(wrapper).classes()).toContain("status-indicator--error");
  });

  it("drops queued events and UI errors after unmount during write", async () => {
    const wrapper = await mountSearch();
    const pending = deferred<void>();
    write.mockImplementationOnce(() => pending.promise);
    await key(wrapper).trigger("blur");
    await provider(wrapper).setValue("parallel-free");
    wrapper.unmount();
    wrappers = [];
    pending.reject(new Error("disposed"));
    await flushPromises();
    expect(write).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
    expect(toast).not.toHaveBeenCalled();
  });
});

describe("SettingsView About version", () => {
  it("displays real MicroClaw version and commit from app.getInfo and copies it cleanly", async () => {
    routeState.section = "about";
    setLocale("zh-CN");
    const mock = createBrowserOpenClawMock();
    const getInfo = vi.fn().mockResolvedValue({
      version: "1.0.2",
      commit: "c5134c3",
      dirty: false,
      buildDate: "2026-12-05T01:30:00.000Z",
    });
    window.openclaw = {
      ...mock,
      app: { getInfo },
    } as unknown as OpenClawAPI;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const successToast = vi.spyOn(ElMessage, "success").mockImplementation(() => ({}) as never);

    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();

    expect(getInfo).toHaveBeenCalledOnce();
    const versionText = wrapper.get('[data-testid="about-version"]').text();
    expect(versionText).toBe("版本 1.0.2 (c5134c3)");
    expect(versionText).not.toContain("2026.");

    await wrapper.get('[data-testid="about-copy-version"]').trigger("click");
    await flushPromises();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(`${t("app.name")} 1.0.2 (c5134c3)`);
    expect(successToast).toHaveBeenCalledOnce();
    wrapper.unmount();
  });

  it("omits commit suffix when commit metadata is unavailable and marks dirty builds", async () => {
    routeState.section = "about";
    setLocale("en-US");
    const mock = createBrowserOpenClawMock();
    window.openclaw = {
      ...mock,
      app: {
        getInfo: vi.fn().mockResolvedValue({
          version: "1.0.2",
          commit: null,
          dirty: false,
          buildDate: null,
        }),
      },
    } as unknown as OpenClawAPI;

    const cleanWrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();
    expect(cleanWrapper.get('[data-testid="about-version"]').text()).toBe("Version 1.0.2");
    cleanWrapper.unmount();

    window.openclaw = {
      ...mock,
      app: {
        getInfo: vi.fn().mockResolvedValue({
          version: "1.0.2",
          commit: "a1b2c3d",
          dirty: true,
          buildDate: "2026-12-05T01:30:00.000Z",
        }),
      },
    } as unknown as OpenClawAPI;

    const dirtyWrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()] },
    });
    await flushPromises();
    expect(dirtyWrapper.get('[data-testid="about-version"]').text()).toBe(
      "Version 1.0.2 (a1b2c3d-dirty)",
    );
    dirtyWrapper.unmount();
  });
});

describe("SettingsView About update checker", () => {
  const ButtonStub = {
    name: "AboutButtonStub",
    props: {
      loading: { type: Boolean, default: false },
      disabled: { type: Boolean, default: false },
    },
    emits: ["click"],
    template:
      '<button type="button" :disabled="loading || disabled" :data-loading="String(loading)" @click="$emit(\'click\', $event)"><slot /></button>',
  };

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  let successToast: ReturnType<typeof vi.spyOn>;
  let errorToast: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    routeState.section = "about";
    setLocale("zh-CN");
    successToast = vi.spyOn(ElMessage, "success").mockImplementation(() => ({}) as never);
    errorToast = vi.spyOn(ElMessage, "error").mockImplementation(() => ({}) as never);
  });

  afterEach(() => {
    successToast.mockRestore();
    errorToast.mockRestore();
  });

  it("shows loading state while checking and renders up-to-date card without download button", async () => {
    const pending = deferred<Awaited<ReturnType<OpenClawAPI["updates"]["check"]>>>();
    const check = vi.fn(() => pending.promise);
    window.openclaw = {
      ...createBrowserOpenClawMock(),
      updates: { check },
    } as unknown as OpenClawAPI;

    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()], stubs: { "el-button": ButtonStub } },
    });
    await flushPromises();

    const btn = wrapper.get(".update-check-btn");
    expect(btn.text()).toBe(t("settings.checkForUpdates"));
    expect(btn.attributes("data-loading")).toBe("false");

    await btn.trigger("click");
    expect(check).toHaveBeenCalledOnce();
    expect(btn.attributes("data-loading")).toBe("true");
    expect(btn.text()).toBe(t("settings.updateChecking"));

    pending.resolve({ status: "up-to-date", currentVersion: "1.0.2", latestVersion: "1.0.2" });
    await flushPromises();

    expect(btn.attributes("data-loading")).toBe("false");
    expect(wrapper.find(".update-card-up-to-date").exists()).toBe(true);
    expect(wrapper.get(".update-title").text()).toBe(t("settings.updateUpToDate"));
    expect(wrapper.get(".update-detail").text()).toContain("1.0.2");
    expect(wrapper.find(".update-download-btn").exists()).toBe(false);
    expect(successToast).toHaveBeenCalledWith(t("settings.updateUpToDate"));
    expect(errorToast).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("renders update-available card with release notes and opens the download URL", async () => {
    const openExternal = vi.fn().mockResolvedValue(undefined);
    const mock = createBrowserOpenClawMock();
    window.openclaw = {
      ...mock,
      shell: { ...mock.shell, openExternal },
      updates: {
        check: vi.fn().mockResolvedValue({
          status: "update-available",
          currentVersion: "1.0.2",
          latestVersion: "1.1.0",
          downloadUrl: "https://microclaw.microsoft.com/releases/MicroClawSetup-1.1.0.exe",
          releaseNotes: ["修复联网搜索热重载超时", "新增关于页测试覆盖"],
        }),
      },
    } as unknown as OpenClawAPI;

    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()], stubs: { "el-button": ButtonStub } },
    });
    await flushPromises();

    await wrapper.get(".update-check-btn").trigger("click");
    await flushPromises();

    expect(wrapper.find(".update-card-update-available").exists()).toBe(true);
    expect(wrapper.get(".update-title").text()).toContain("1.1.0");
    expect(wrapper.get(".update-detail").text()).toContain("1.0.2");
    expect(wrapper.get(".update-detail").text()).toContain("1.1.0");
    expect(wrapper.findAll(".update-notes li").map((el) => el.text())).toEqual([
      "修复联网搜索热重载超时",
      "新增关于页测试覆盖",
    ]);
    expect(successToast).toHaveBeenCalledWith(t("settings.updateAvailableToast"));

    await wrapper.get(".update-download-btn").trigger("click");
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(
      "https://microclaw.microsoft.com/releases/MicroClawSetup-1.1.0.exe",
    );
    wrapper.unmount();
  });

  it("renders managed-by-store status card", async () => {
    window.openclaw = {
      ...createBrowserOpenClawMock(),
      updates: {
        check: vi.fn().mockResolvedValue({
          status: "managed-by-store",
          currentVersion: "1.0.2",
        }),
      },
    } as unknown as OpenClawAPI;

    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()], stubs: { "el-button": ButtonStub } },
    });
    await flushPromises();

    await wrapper.get(".update-check-btn").trigger("click");
    await flushPromises();

    expect(wrapper.find(".update-card-managed-by-store").exists()).toBe(true);
    expect(wrapper.get(".update-title").text()).toBe(t("settings.updateManagedByStore"));
    expect(wrapper.find(".update-download-btn").exists()).toBe(false);
    expect(successToast).toHaveBeenCalledWith(t("settings.updateManagedByStore"));
    wrapper.unmount();
  });

  it("renders error card and resets loading state on error status or IPC rejection", async () => {
    const check = vi
      .fn()
      .mockResolvedValueOnce({
        status: "error",
        currentVersion: "1.0.2",
        message: "Update manifest request failed with HTTP 403",
      })
      .mockRejectedValueOnce(new Error("Network offline"));
    window.openclaw = {
      ...createBrowserOpenClawMock(),
      updates: { check },
    } as unknown as OpenClawAPI;

    const wrapper = shallowMount(SettingsView, {
      global: { plugins: [createPinia()], stubs: { "el-button": ButtonStub } },
    });
    await flushPromises();

    await wrapper.get(".update-check-btn").trigger("click");
    await flushPromises();
    expect(wrapper.find(".update-card-error").exists()).toBe(true);
    expect(wrapper.get(".update-detail").text()).toBe(
      "Update manifest request failed with HTTP 403",
    );
    expect(wrapper.get(".update-check-btn").attributes("data-loading")).toBe("false");
    expect(errorToast).toHaveBeenCalledTimes(1);

    await wrapper.get(".update-check-btn").trigger("click");
    await flushPromises();
    expect(wrapper.find(".update-card-error").exists()).toBe(true);
    expect(wrapper.get(".update-detail").text()).toBe("Network offline");
    expect(wrapper.get(".update-check-btn").attributes("data-loading")).toBe("false");
    expect(errorToast).toHaveBeenCalledTimes(2);
    wrapper.unmount();
  });
});
