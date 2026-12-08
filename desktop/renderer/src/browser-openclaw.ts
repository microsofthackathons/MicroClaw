export function createBrowserOpenClawMock(): OpenClawAPI {
  const noop = () => {};
  const noopAsync = async () => {};
  const noopSub = () => noop;
  const emptyFiles = { attachments: [], rejections: [] };
  const emptySkills = { builtin: [], custom: [], managed: [] };
  const browserAgentRoster = [
    { id: "main", name: "Assistant" },
    { id: "master-archive", name: "Master Archive" },
    { id: "office-artisan", name: "Office Artisan" },
    { id: "dr-pulse", name: "Dr. Pulse" },
    { id: "intel-analyst", name: "Intel Analyst" },
    { id: "market-sentinel", name: "Market Sentinel" },
  ];
  const browserAgentsSnapshot = () => ({
    agents: browserAgentRoster.map((agent) => ({ ...agent })),
  });
  const browserGatewayLogs = [
    "[info] Browser development Gateway started",
    "[info] Mock Agent roster loaded",
  ];

  return {
    systemApprovals: {
      getSnapshot: async () => ({
        revision: 0,
        connected: false,
        unavailable: false,
        requests: [],
      }),
      refresh: async () => ({ revision: 0, connected: false, unavailable: false, requests: [] }),
      respond: async () => {
        throw new Error("System approvals require the desktop application");
      },
      dismiss: async () => {
        throw new Error("System approvals require the desktop application");
      },
      onChanged: () => () => {},
    },
    todos: {
      list: async () => {
        throw new Error("Todos require the desktop Gateway.");
      },
      add: async () => {
        throw new Error("Todos require the desktop Gateway.");
      },
      update: async () => {
        throw new Error("Todos require the desktop Gateway.");
      },
      delete: async () => {
        throw new Error("Todos require the desktop Gateway.");
      },
    },
    features: { githubCopilot: false },
    gateway: {
      getStatus: async () => "running",
      getPort: async () => 18789,
      isServiceReady: async () => true,
      warmUpAgent: async () => ({ outcome: "skipped", transcriptDeleted: true }),
      restart: noopAsync,
      onStatus: noopSub,
      onLog: (callback) => {
        queueMicrotask(() => browserGatewayLogs.forEach(callback));
        return noop;
      },
      onWsConnected: noopSub,
      onWsDisconnected: noopSub,
      onServiceReady: noopSub,
    },
    config: {
      getStateDir: async () => "",
      read: async () => ({}),
      readEnv: async () => ({}),
      write: noopAsync,
      onSearchProgress: noopSub,
      isConfigured: async () => true,
      initialSetupRequired: async () => false,
      needsSetup: async () => false,
    },
    skills: {
      list: async () => emptySkills,
      refresh: async () => emptySkills,
      updateAllowlist: noopAsync,
      updateManagedEntries: noopAsync,
      setAgentSkills: async (agentId, skillIds) => ({ agentId, skills: skillIds }),
      getStatus: async () => ({
        ok: true,
        summary: { total: 0, modelVisible: 0 },
        skills: [],
      }),
      setGlobalEnabled: async (skillKey, enabled) => ({ skillKey, enabled }),
      applyAgentConfig: async (agentId, skillIds, globalChanges) => ({
        agentId,
        skills: skillIds,
        globalChanges,
      }),
      integrityCheck: async () => ({
        valid: true,
        signatureValid: true,
        snapshotExists: true,
        changes: [],
      }),
      pendingIntegrityResult: async () => null,
      acceptIntegrityChanges: noopAsync,
      generateSnapshot: noopAsync,
      onIntegrityAlert: noopSub,
    },
    commandConsent: {
      setMode: async () => {
        throw new Error("Command consent settings require the native desktop app");
      },
    },
    windowsNodeMxc: {
      async getDisplayStatus() {
        return {
          status: await this.getStatus(),
          verifiedAt: Date.now(),
          refreshing: false,
          error: null,
        };
      },
      onDisplayStatus: noopSub,
      onApprovalProcessing: noopSub,
      getFolders: async () => ({ rw: [], ro: [] }),
      setFolderPolicy: async () => {
        throw new Error("Unavailable in browser development");
      },
      stageFolder: async ({ draft }) => ({
        ok: false,
        canceled: true,
        reason: "browser-dev",
        dirs: draft,
      }),
      getStatus: async () => ({
        requestedMode: "off" as const,
        effectiveStrength: "off" as const,
        effectiveTier: null,
        desiredEnabled: false,
        effectiveEnabled: false,
        hooks: {
          requestedExternalEnabled: false,
          requestedInternalEnabled: false,
          effectiveExternalEnabled: false,
          effectiveInternalEnabled: false,
          pausedByMxc: false,
        },
        lifecycleState: {
          phase: "idle" as const,
          detail: null,
          updatedAt: new Date(0).toISOString(),
        },
        folderPolicyRecovery: null,
        durableApprovals: { records: [], invalidRecords: 0, warning: null },
        selectedNodeId: "",
        settingsPath: "",
        companionPath: "",
        companionInstalled: false,
        settingsLoaded: false,
        settingsFingerprint: null,
        strictFallbackEffective: false,
        allowWindowsUiEffective: false,
        folders: [],
        nodes: [],
        selectedNode: null,
        helperRevision: undefined,
        mxcRuntimeVersion: undefined,
        cwdPolicyContract: undefined,
        cwdAttestationReady: false,
        activationLeaseContract: undefined,
        gatewayGeneration: "",
        activationLeaseMode: null,
        activationLeaseExpiresAt: null,
        gatewayPolicyState: "drift" as const,
        gatewayPolicyReady: false,
        durableApprovalsPresent: null,
        probe: {
          outcome: "error" as const,
          tier: null,
          needsDaclAugmentation: false,
          degraded: false,
          warnings: [],
          probes: {
            baseContainerApiPresent: null,
            bfscfgPresent: null,
            bfsCompiledIn: null,
          },
          reason: "Unavailable in browser development",
        },
        fullAvailability: {
          available: false,
          summary: "Unavailable in browser development",
          blockers: ["Unavailable in browser development"],
          remediation: [],
        },
        limitedAvailability: {
          available: false,
          summary: "Unavailable in browser development",
          blockers: ["Unavailable in browser development"],
          remediation: [],
        },
        ambientAccess: null,
        smoke: null,
        blockers: ["Unavailable in browser development"],
        warnings: [],
        remediation: [],
      }),
      setEnabled: async () => {
        throw new Error("Unavailable in browser development");
      },
      validateFolderPolicy: async (draft) => draft,
      applyFolderPolicy: async () => {
        throw new Error("Unavailable in browser development");
      },
      listDurableApprovals: async () => [],
      revokeDurableApproval: async () => [],
      revokeAllDurableApprovals: async () => [],
      getPendingApproval: async () => null,
      respondApproval: async () => {
        throw new Error("Unavailable in browser development");
      },
      onApprovalRequest: noopSub,
      onApprovalResolved: noopSub,
      onLifecycleState: noopSub,
    },
    settings: {
      get: async () => ({
        language: "en-US",
        autoStart: false,
        minimizeToTray: false,
        themeMode: "light",
        accentColor: "#1e1f25",
        privacyLevel: "basic",
      }),
      set: noopAsync,
    },
    agents: {
      delete: async (agentId) => {
        if (agentId === "main") throw new Error("The main assistant cannot be deleted");
        const index = browserAgentRoster.findIndex((agent) => agent.id === agentId);
        if (index < 0) throw new Error("Agent not found");
        browserAgentRoster.splice(index, 1);
        return { agentId };
      },
      list: async () => browserAgentsSnapshot(),
      add: async (agentId) => {
        if (!browserAgentRoster.some((agent) => agent.id === agentId)) {
          browserAgentRoster.push({ id: agentId, name: agentId });
        }
        return browserAgentsSnapshot();
      },
      remove: async (agentId) => {
        const index = browserAgentRoster.findIndex(
          (agent) => agent.id === agentId && agent.id !== "main",
        );
        if (index >= 0) browserAgentRoster.splice(index, 1);
        return browserAgentsSnapshot();
      },
    },
    app: {
      getInfo: async () => ({
        version: "1.0.2",
        commit: null,
        dirty: false,
        buildDate: null,
      }),
    },
    updates: {
      check: async () => ({
        status: "up-to-date",
        currentVersion: "1.0.2",
        latestVersion: "1.0.2",
      }),
    },
    chat: {
      observeSession: async () => {},
      onSessionUpdate: () => () => {},
      isConnected: async () => true,
      loadHistory: async () => ({ messages: [] }),
      listSessionTitles: async () => ({ titles: {} }),
      generateSessionTitle: async () => null,
      sendMessage: noopAsync,
      abort: noopAsync,
      deleteSession: noopAsync,
      resetSession: noopAsync,
      clearHistory: async () => ({ cleared: 0 }),
      onEvent: noopSub,
      onToolEvent: noopSub,
    },
    cron: { list: async () => ({ jobs: [], pausedByMxc: false, requestedMode: "off" as const }) },
    channels: { list: async () => ({ channels: [] }) },
    model: {
      applyConfig: async () => {
        throw new Error("Model configuration requires the desktop application");
      },
      selectDefault: async () => {
        throw new Error("Default model selection requires the desktop application");
      },
      session: {
        get: async (sessionKey) => ({ sessionKey, modelRef: null, overridden: false }),
        select: async () => {
          throw new Error("Session model selection requires the desktop application");
        },
        getRecovery: async () => null,
        recover: async () => {
          throw new Error("Session model recovery requires the desktop application");
        },
        onRecoveryChanged: noopSub,
      },
      local: {
        getSnapshot: async () => ({ ok: true, value: { models: [] } }),
        getHardware: async () => ({
          ok: false,
          error: "Hardware detection requires the desktop application",
        }),
        getCapabilities: async () => ({
          ok: false,
          error: "Local models unavailable in browser development",
        }),
        detect: async () => ({
          ok: false,
          error: "Local models unavailable in browser development",
        }),
        inspectProvider: async () => ({
          ok: false,
          error: "Local models unavailable in browser development",
        }),
        installProvider: async () => ({
          ok: false,
          error: "Local models unavailable in browser development",
        }),
        prepare: async () => ({
          ok: false,
          error: "Local models unavailable in browser development",
        }),
        activate: async () => ({
          ok: false,
          error: "Local models unavailable in browser development",
        }),
        answer: async () => ({
          ok: false,
          error: "Local models unavailable in browser development",
        }),
        cancel: async () => ({
          ok: false,
          error: "Local models unavailable in browser development",
        }),
        getOperation: async () => ({ ok: true, value: null }),
        resume: async () => ({
          ok: false,
          error: "Local models unavailable in browser development",
        }),
        onEvent: noopSub,
      },
      discoverModels: async () => ({ ok: false, error: "unavailable" }),
      getDefaultCapabilities: async () => null,
      registerCatalogModel: async () => {
        throw new Error("Model registration requires the desktop Gateway");
      },
      testConnection: async () => ({ ok: true, message: "Connection successful" }),
      prepareGitHubCopilot: async () => ({ restartRequired: false }),
      startGitHubCopilotLogin: async () => ({ sessionId: "browser-dev" }),
      getGitHubCopilotLoginSession: async () => null,
      cancelGitHubCopilotLogin: async () => ({ cancelled: true }),
      disconnectGitHubCopilot: async () => ({ disconnected: true, removedProfiles: 0 }),
      getGitHubCopilotStatus: async () => ({ authenticated: false }),
      listGitHubCopilotModels: async () => [],
      onGitHubCopilotLoginEvent: noopSub,
    },
    plugin: {
      weixin: {
        getStatus: async () => ({
          enabled: false,
          requestedEnabled: false,
          effectiveEnabled: false,
          pausedByMxc: false,
          installed: false,
          loggedIn: false,
          accountCount: 0,
          invariantState: "none",
          currentAccount: null,
          loginInProgress: false,
          connected: false,
          connecting: false,
          runtimeKnown: false,
          ready: false,
          qrSession: { state: "idle", message: "" },
          mutationLocked: false,
          loginLocked: false,
          mutationLockRevision: 0,
        }),
        setEnabled: async () => ({ ok: true }),
        login: async () => ({ ok: false, error: "Unavailable in browser development" }),
        cancelLogin: noopAsync,
        loginQrStart: async () => ({
          ok: false,
          message: "Unavailable in browser development",
          canFallback: false,
        }),
        loginQrWait: async () => ({
          connected: false,
          message: "Unavailable in browser development",
        }),
        disconnect: async () => ({ ok: true }),
        onLoginOutput: noopSub,
        onLoginDone: noopSub,
        onMutationLock: noopSub,
      },
    },
    usage: {
      getStats: async () => ({
        totalSpend: 6.82,
        maxBudget: 12,
        modelSpend: {
          "gpt-4.1": 2.41,
          "claude-sonnet-4": 3.78,
          "gpt-4.1-mini": 0.63,
        },
        keyName: "browser-dev-preview",
        budgetDuration: "month",
        budgetResetAt: new Date(Date.now() + 1000 * 60 * 60 * 24 * 14).toISOString(),
        totalPromptTokens: 184320,
        totalCompletionTokens: 76240,
        totalTokens: 260560,
        totalRequests: 428,
        modelBreakdown: {
          "gpt-4.1": {
            requests: 136,
            promptTokens: 68210,
            completionTokens: 21940,
            spend: 2.41,
          },
          "claude-sonnet-4": {
            requests: 204,
            promptTokens: 91360,
            completionTokens: 41680,
            spend: 3.78,
          },
          "gpt-4.1-mini": {
            requests: 88,
            promptTokens: 24750,
            completionTokens: 12620,
            spend: 0.63,
          },
        },
        dailySpend: {
          "2026-08-06": 0.72,
          "2026-08-07": 0.94,
          "2026-08-08": 1.16,
          "2026-08-09": 0.83,
          "2026-08-10": 1.49,
          "2026-08-11": 1.68,
        },
        hasDetailedLogs: true,
        cacheReadTokens: 38420,
        cacheWriteTokens: 9210,
        sessionCount: 37,
        toolCalls: 96,
        exchangeRate: 7.2,
        currency: "CNY",
      }),
      getDetailedStats: async () => ({}),
      getExchangeRate: async () => ({
        rate: 7.2,
        currency: "CNY",
        isFallback: true,
        fetchedAt: Date.now(),
      }),
    },
    window: {
      expandToFull: noopAsync,
      resizeToSetup: noopAsync,
      minimize: noopAsync,
      maximize: noopAsync,
      close: noopAsync,
      isMaximized: async () => false,
      onMaximizeChange: noopSub,
    },
    shell: { openExternal: noopAsync },
    attachment: {
      readImage: async () => ({ ok: false, error: "Unavailable in browser development" }),
      open: async () => ({ ok: false, error: "Unavailable in browser development" }),
      importClipboardImages: async () => emptyFiles,
    },
    dialog: { openFiles: async () => emptyFiles },
    logs: {
      exportGateway: async () => ({
        canceled: false,
        filePath: "browser-dev/microclaw-gateway-logs.log",
      }),
    },
  };
}
