/// <reference types="vite/client" />

declare module "*.vue" {
  import type { DefineComponent } from "vue";
  const component: DefineComponent<{}, {}, any>;
  export default component;
}

interface ChatEventPayload {
  runId: string;
  sessionKey: string;
  state: "status" | "delta" | "final" | "aborted" | "error";
  message?: unknown;
  deltaText?: string;
  replace?: boolean;
  errorMessage?: string;
  lifecyclePhase?: "start" | "end" | "error";
}

interface AppSettings {
  commandConsentMode?: "ask-when-needed" | "allow-always";
  language: string;
  autoStart: boolean;
  minimizeToTray: boolean;
  themeMode: string;
  accentColor: string;
  modelFormSelections?: Record<string, string>;
  privacyLevel: "basic" | "strict";
  privacyControls?: {
    phone: boolean;
    idCard: boolean;
    bankCard: boolean;
    email: boolean;
    apiKey: boolean;
  };
}

type WindowsNodeMxcAmbientAccessCategory =
  | "desktop"
  | "documents"
  | "downloads"
  | "microclaw-state"
  | "openclaw-state"
  | "openclaw-roaming-state"
  | "ssh"
  | "gnupg"
  | "aws"
  | "azure"
  | "kube"
  | "gcloud"
  | "windows-credentials"
  | "powershell-history"
  | "browser-chrome"
  | "browser-edge"
  | "browser-brave"
  | "browser-firefox";

interface ChatAttachment {
  type: "image" | "file";
  mimeType: string;
  fileName: string;
  size: number;
  content: string;
  mediaPath?: string;
  fallbackMediaPath?: string;
  source?: "weixin";
}

type AttachmentRejectionReason = "file_too_large" | "total_too_large" | "read_failed";

interface AttachmentRejection {
  fileName: string;
  reason: AttachmentRejectionReason;
  size?: number;
  limit?: number;
}

interface OpenFilesResult {
  attachments: ChatAttachment[];
  rejections: AttachmentRejection[];
}

interface ClipboardImageInput {
  mimeType: string;
  fileName: string;
  data: ArrayBuffer;
}

type GitHubCopilotLoginEvent =
  | {
      sessionId: string;
      status: "code";
      verificationUrl: string;
      userCode: string;
      expiresInMs: number;
    }
  | { sessionId: string; status: "success"; defaultModel?: string }
  | { sessionId: string; status: "cancelled" }
  | { sessionId: string; status: "error"; message: string };

interface SkillEntry {
  id: string;
  name: string;
  description: string;
  source: "builtin" | "custom" | "managed";
  platform: string[];
  enabled: boolean;
  installed: boolean;
  /** CLI binaries this skill needs on PATH to run (from SKILL.md requires.bins). */
  requiredBins: string[];
  /** Subset of requiredBins that were NOT found on PATH. */
  missingBins: string[];
  /** requires.anyBins list, present only when NONE of the alternatives are on PATH. */
  missingAnyBins: string[];
  /** requires.env vars that are not set (checked incl. skill env/apiKey overrides). */
  missingEnv: string[];
  /** requires.config dotted paths that are not truthy in the gateway config. */
  missingConfig: string[];
  /** metadata.os list this skill is restricted to (empty = any platform). */
  osRequired: string[];
  /** True when osRequired is non-empty and excludes the current platform. */
  osMismatch: boolean;
  /** True when ALL requirement types (bins/anyBins/env/config/os) are satisfied. */
  eligible: boolean;
}

interface SkillStatusRecord {
  skillKey: string;
  name: string;
  source: string;
  bundled: boolean;
  eligible: boolean;
  disabled: boolean;
  modelVisible: boolean;
  commandVisible: boolean;
  blockedByAllowlist: boolean;
  blockedByAgentFilter: boolean;
  missing: {
    bins: string[];
    anyBins: string[];
    env: string[];
    config: string[];
    os: string[];
  };
}

interface SkillsStatus {
  ok: boolean;
  error?: string;
  summary: { total: number; modelVisible: number };
  skills: SkillStatusRecord[];
}

interface IntegrityChange {
  skill: string;
  source: string;
  file: string;
  type: "modified" | "added" | "removed";
  expected?: string;
  actual?: string;
}

interface IntegrityResult {
  valid: boolean;
  signatureValid: boolean;
  snapshotExists: boolean;
  changes: IntegrityChange[];
}

interface AppBuildInfo {
  version: string;
  commit: string | null;
  dirty: boolean;
  buildDate: string | null;
}

type UpdateCheckResult =
  | {
      status: "managed-by-store";
      currentVersion: string;
    }
  | {
      status: "update-available";
      currentVersion: string;
      latestVersion: string;
      downloadUrl: string;
      releasedAt?: string;
      sha256?: string;
      openclawVersion?: string;
      releaseNotes: string[];
    }
  | {
      status: "up-to-date";
      currentVersion: string;
      latestVersion: string;
    }
  | {
      status: "error";
      currentVersion: string;
      message: string;
    };

interface OpenClawAPI {
  systemApprovals: import("../src/system-approvals/types").SystemApprovalsApi;
  todos: import("../src/todos/types").TodoAPI;
  readonly features: {
    readonly githubCopilot: boolean;
    readonly performance?: boolean;
  };
  gateway: {
    getPort(): Promise<number>;
    getStatus(): Promise<string>;
    isServiceReady(): Promise<boolean>;
    restart(options?: import("../src/gateway-restart-reason").GatewayRestartOptions): Promise<void>;
    warmUpAgent(): Promise<{
      outcome: "skipped" | "delta" | "terminal" | "timeout" | "error" | "disconnected";
      transcriptDeleted: boolean;
    }>;
    onStatus(callback: (status: string) => void): () => void;
    onLog(callback: (msg: string) => void): () => void;
    onWsConnected(callback: (mainSessionKey: string | null) => void): () => void;
    onWsDisconnected(callback: (reason: string) => void): () => void;
    onServiceReady(callback: () => void): () => void;
  };
  config: {
    getStateDir(): Promise<string>;
    isConfigured(): Promise<boolean>;
    initialSetupRequired(): Promise<boolean>;
    needsSetup(): Promise<boolean>;
    read(): Promise<any>;
    readEnv(): Promise<Record<string, string>>;
    write(
      config: unknown,
      expectedConfig?: unknown,
      intent?:
        | { kind: "initial-setup"; providerKey: string }
        | import("../src/search-setup-progress").SearchSettingsWriteIntent,
    ): Promise<void>;
    onSearchProgress(
      callback: (progress: import("../src/search-setup-progress").SearchSetupProgress) => void,
    ): () => void;
  };
  settings: {
    get(): Promise<AppSettings>;
    set<K extends keyof AppSettings>(key: K, value: AppSettings[K]): Promise<void>;
  };
  commandConsent: {
    setMode(mode: "ask-when-needed" | "allow-always"): Promise<"ask-when-needed" | "allow-always">;
  };
  app: {
    getInfo(): Promise<AppBuildInfo>;
  };
  updates: {
    check(): Promise<UpdateCheckResult>;
  };
  skills: {
    list(): Promise<{ builtin: SkillEntry[]; custom: SkillEntry[]; managed: SkillEntry[] }>;
    refresh(): Promise<{ builtin: SkillEntry[]; custom: SkillEntry[]; managed: SkillEntry[] }>;
    updateAllowlist(allowBundled: string[]): Promise<void>;
    updateManagedEntries(entries: Record<string, { enabled: boolean }>): Promise<void>;
    setAgentSkills(
      agentId: string,
      skillIds: string[],
    ): Promise<{ agentId: string; skills: string[] }>;
    getStatus(agentId: string): Promise<SkillsStatus>;
    setGlobalEnabled(
      skillKey: string,
      enabled: boolean,
    ): Promise<{ skillKey: string; enabled: boolean }>;
    applyAgentConfig(
      agentId: string,
      skillIds: string[],
      globalChanges: { skillKey: string; enabled: boolean }[],
    ): Promise<{
      agentId: string;
      skills: string[];
      globalChanges: { skillKey: string; enabled: boolean }[];
    }>;
    integrityCheck(): Promise<IntegrityResult>;
    pendingIntegrityResult(): Promise<IntegrityResult | null>;
    acceptIntegrityChanges(): Promise<void>;
    generateSnapshot(): Promise<void>;
    onIntegrityAlert(callback: (result: IntegrityResult) => void): () => void;
  };
  chat: {
    observeSession(sessionKey: string | null): Promise<void>;
    onSessionUpdate(callback: (payload: { sessionKey: string }) => void): () => void;
    isConnected(): Promise<boolean>;
    sendMessage(sessionKey: string, message: string, attachments?: ChatAttachment[]): Promise<unknown>;
    loadHistory(sessionKey: string, options?: { toolResultMaxChars?: number }): Promise<import("../src/chat-run-lifecycle").ChatHistoryResult>;
    listSessionTitles(keys: string[]): Promise<{ titles: Record<string, string> }>;
    generateSessionTitle(sessionKey: string): Promise<string | null>;
    abort(sessionKey: string): Promise<void>;
    deleteSession(sessionKey: string): Promise<void>;
    resetSession(sessionKey: string): Promise<void>;
    clearHistory(): Promise<{ cleared: number }>;
    onEvent(callback: (payload: ChatEventPayload) => void): () => void;
    onToolEvent(
      callback: (payload: {
        runId: string;
        sessionKey: string;
        stream: "tool";
        data: {
          phase: "start" | "result";
          name: string;
          toolCallId: string;
          args?: Record<string, unknown>;
          meta?: string;
          isError?: boolean;
        };
      }) => void,
    ): () => void;
  };
  cron: {
    list(): Promise<{ jobs?: unknown[] }>;
  };
  agents: {
    delete(agentId: string): Promise<{ agentId: string }>;
    list(): Promise<{ agents?: { id: string; name: string; description?: string }[] }>;
    add(agentId: string): Promise<{
      agents: { id: string; name: string; description?: string }[];
    }>;
    remove(agentId: string): Promise<{
      agents: { id: string; name: string; description?: string }[];
    }>;
  };
  channels: {
    list(): Promise<{
      channels?: { id: string; name: string; icon: string; type: string; connected: boolean }[];
    }>;
  };
  plugin: {
    weixin: {
      getStatus(): Promise<{
        enabled: boolean;
        requestedEnabled: boolean;
        effectiveEnabled: boolean;
        pausedByMxc: boolean;
        installed: boolean;
        loggedIn: boolean;
        accountCount: number;
        invariantState: "none" | "single" | "multiple" | "invalid";
        currentAccount: {
          accountId: string;
          userId?: string;
        } | null;
        loginInProgress: boolean;
        loginRequiresRestart?: boolean;
        connected?: boolean;
        connecting?: boolean;
        runtimeKnown?: boolean;
        ready?: boolean;
        qrSession?: import("../src/weixin-connection").WeixinQrSnapshot;
        mutationLocked: boolean;
        loginLocked?: boolean;
        mutationLockRevision: number;
      }>;
      setEnabled(enabled: boolean): Promise<{
        ok: boolean;
        error?: string;
        restartRequired?: boolean;
      }>;
      login(): Promise<{ ok: boolean; error?: string }>;
      cancelLogin(): Promise<void>;
      loginQrStart(params?: { accountId?: string; force?: boolean }): Promise<{
        ok: boolean;
        qrDataUrl?: string;
        message: string;
        sessionKey?: string;
        error?: string;
        canFallback?: boolean;
        restartRequired?: boolean;
      }>;
      loginQrWait(params: {
        sessionKey?: string;
        accountId?: string;
        timeoutMs?: number;
      }): Promise<{
        connected: boolean;
        pending?: boolean;
        expired?: boolean;
        cancelled?: boolean;
        qrDataUrl?: string;
        message: string;
        accountId?: string;
        restartRequired?: boolean;
      }>;
      disconnect(params?: { accountId?: string }): Promise<{ ok: boolean; error?: string }>;
      onLoginOutput(callback: (text: string) => void): () => void;
      onLoginDone(callback: (result: { code: number | null }) => void): () => void;
      onMutationLock(callback: (status: { locked: boolean; loginLocked?: boolean; revision: number }) => void): () => void;
    };
  };
  model: {
    applyConfig(params: import("../src/model-config-application").ModelConfigUpdate): Promise<void>;
    getDefaultCapabilities(
      modelRef?: string,
    ): Promise<import("../src/default-model-params-types").DefaultModelCapabilities | null>;
    selectDefault(
      params: import("../src/default-model-selection").DefaultModelSelection,
    ): Promise<{ modelRef: string }>;
    session: import("../src/session-model-types").SessionModelAPI;
    local: import("../src/local-model-types").LocalModelAPI;
    discoverModels(
      params: import("../src/provider-model-catalog").ProviderCatalogInput,
    ): Promise<import("../src/provider-model-catalog").ProviderCatalogResult>;
    registerCatalogModel(
      params: import("../src/provider-model-registration").ProviderCatalogSelection,
    ): Promise<void>;
    testConnection(params: {
      baseUrl: string;
      apiKey: string;
      apiFormat: string;
      modelName: string;
      reasoningEffort?: string;
    }): Promise<{ ok: boolean; message: string; baseUrl?: string }>;
    prepareGitHubCopilot(): Promise<{ restartRequired: boolean }>;
    startGitHubCopilotLogin(): Promise<{ sessionId: string }>;
    getGitHubCopilotLoginSession(): Promise<{
      sessionId: string;
      cancelling: boolean;
      code: Extract<GitHubCopilotLoginEvent, { status: "code" }> | null;
    } | null>;
    cancelGitHubCopilotLogin(sessionId?: string): Promise<{ cancelled: boolean }>;
    disconnectGitHubCopilot(): Promise<{ disconnected: true; removedProfiles: number }>;
    getGitHubCopilotStatus(): Promise<{ authenticated: boolean }>;
    listGitHubCopilotModels(): Promise<Array<{ id: string; name: string }>>;
    onGitHubCopilotLoginEvent(callback: (event: GitHubCopilotLoginEvent) => void): () => void;
  };
  window: {
    minimize(): Promise<void>;
    maximize(): Promise<void>;
    isMaximized(): Promise<boolean>;
    close(): Promise<void>;
    resizeToSetup(): Promise<void>;
    expandToFull(): Promise<void>;
    onMaximizeChange(callback: (maximized: boolean) => void): () => void;
  };
  shell: {
    openExternal(url: string): Promise<void>;
  };
  attachment: {
    readImage(
      mediaPath: string | { mediaPath: string; fallbackMediaPath?: string },
    ): Promise<{ ok: boolean; dataUrl?: string; error?: string; code?: string }>;
    open(attachment: ChatAttachment): Promise<{ ok: boolean; error?: string; code?: string }>;
    importClipboardImages(
      images: ClipboardImageInput[],
      currentTotalBytes?: number,
    ): Promise<OpenFilesResult>;
  };
  dialog: {
    openFiles(currentTotalBytes?: number): Promise<OpenFilesResult>;
  };
  logs: {
    exportGateway(lines: string[]): Promise<{ canceled: boolean; filePath?: string }>;
  };
  windowsNodeMxc: {
    getFolders(): Promise<{ rw: string[]; ro: string[] }>;
    setFolderPolicy(draft: { rw: string[]; ro: string[] }): Promise<{
      rw: string[];
      ro: string[];
    }>;
    stageFolder(params: { access: "rw" | "ro"; draft: { rw: string[]; ro: string[] } }): Promise<{
      ok: boolean;
      canceled?: boolean;
      reason?: string;
      dirs: { rw: string[]; ro: string[] };
    }>;
    getStatus(): Promise<{
      requestedMode: "off" | "full";
      effectiveStrength: "off" | "full";
      effectiveTier: string | null;
      desiredEnabled: boolean;
      effectiveEnabled: boolean;
      hooks: {
        requestedExternalEnabled: boolean;
        requestedInternalEnabled: boolean;
        effectiveExternalEnabled: boolean;
        effectiveInternalEnabled: boolean;
        pausedByMxc: boolean;
      };
      lifecycleState: {
        phase:
          | "idle"
          | "locking"
          | "disabling"
          | "validating"
          | "updating-folders"
          | "updating-consent"
          | "updating-model"
          | "connecting-weixin"
          | "disconnecting-weixin"
          | "persisting"
          | "starting-locked"
          | "smoking-locked"
          | "starting-active"
          | "promoting-active"
          | "smoking-active"
          | "verifying-active"
          | "starting-standard"
          | "active"
          | "locked"
          | "failed";
        detail: string | null;
        updatedAt: string;
      };
      folderPolicyRecovery: {
        previous: { rw: string[]; ro: string[] };
        draft: { rw: string[]; ro: string[] };
        updatedAt: string;
        lastError: string | null;
        failurePhase?: string | null;
      } | null;
      durableApprovals: {
        records: Array<{
          schemaVersion: 1;
          id: string;
          executablePath: string;
          executableSha256: string;
          argv: string[];
          commandText: string;
          cwdBinding: string;
          declaredAccess: Array<{ access: "ro" | "rw"; path: string }>;
          agentId: string | null;
          sessionKey: string;
          policyFingerprint: string;
          approvalPlanContract: "microclaw.windows-node-approval-plan.v2";
          createdAt: string;
          lastUsedAt: string | null;
        }>;
        invalidRecords: number;
        warning: string | null;
      };
      selectedNodeId: string;
      settingsPath: string;
      companionPath: string;
      companionInstalled: boolean;
      settingsLoaded: boolean;
      settingsFingerprint: string | null;
      strictFallbackEffective: boolean;
      allowWindowsUiEffective: boolean;
      folders: Array<{ path: string; access: "ro" | "rw" }>;
      nodes: Array<{
        id: string;
        displayName: string;
        platform: string;
        connected: boolean;
        paired: boolean;
        remoteIp: string | null;
        commands: string[];
      }>;
      selectedNode: {
        id: string;
        displayName: string;
        platform: string;
        connected: boolean;
        paired: boolean;
        remoteIp: string | null;
        commands: string[];
      } | null;
      helperRevision?: string;
      mxcRuntimeVersion?: string;
      cwdPolicyContract?: string;
      cwdAttestationReady: boolean;
      activationLeaseContract?: string;
      gatewayGeneration: string;
      activationLeaseMode: "diagnostic" | "active" | null;
      activationLeaseExpiresAt: string | null;
      gatewayPolicyState: "active" | "locked" | "drift";
      gatewayPolicyReady: boolean;
      durableApprovalsPresent: boolean | null;
      probe: {
        outcome: "supported" | "unsupported" | "error";
        windowsUnsupported?: boolean;
        supportsProtectedPathDenies?: boolean;
        tier: string | null;
        needsDaclAugmentation: boolean;
        degraded: boolean;
        warnings: string[];
        probes: {
          baseContainerApiPresent: boolean | null;
          bfscfgPresent: boolean | null;
          bfsCompiledIn: boolean | null;
        };
        reason: string | null;
      } | null;
      fullAvailability: {
        available: boolean;
        summary: string | null;
        blockers: string[];
        remediation: string[];
      } | null;
      limitedAvailability: {
        available: boolean;
        summary: string | null;
        blockers: string[];
        remediation: string[];
      } | null;
      ambientAccess: {
        contract: "microclaw.windows-node-mxc-ambient-access.v1";
        hash: string;
        checkedAt: string;
        entries: Array<{
          category: WindowsNodeMxcAmbientAccessCategory;
          status: "denied" | "read" | "read-write";
        }>;
      } | null;
      smoke: {
        profile: "full-smoke" | "limited-minimal-smoke";
        gatewayGeneration: string;
        nodeId: string;
        settingsFingerprint: string;
        probeTier: string;
        containmentStrength: "full" | "limited-dacl";
        ambientAccessHash: string | null;
        checkedAt: string;
        execution: { outcome: string; reason: string };
        deniedOutsideRoot: { outcome: string; reason: string } | null;
      } | null;
      blockers: string[];
      warnings: string[];
      remediation: string[];
    }>;
    setEnabled(params: {
      enabled: boolean;
    }): Promise<Awaited<ReturnType<OpenClawAPI["windowsNodeMxc"]["getStatus"]>> | null>;
    validateFolderPolicy(draft: {
      rw: string[];
      ro: string[];
    }): Promise<{ rw: string[]; ro: string[] }>;
    applyFolderPolicy(draft: {
      rw: string[];
      ro: string[];
    }): Promise<Awaited<ReturnType<OpenClawAPI["windowsNodeMxc"]["getStatus"]>>>;
    listDurableApprovals(): Promise<
      Awaited<ReturnType<OpenClawAPI["windowsNodeMxc"]["getStatus"]>>["durableApprovals"]["records"]
    >;
    revokeDurableApproval(
      id: string,
    ): Promise<
      Awaited<ReturnType<OpenClawAPI["windowsNodeMxc"]["getStatus"]>>["durableApprovals"]["records"]
    >;
    revokeAllDurableApprovals(): Promise<[]>;
    getDisplayStatus(): Promise<import("../src/windows-node-mxc-status-cache").MxcStatusSnapshot<Awaited<ReturnType<OpenClawAPI["windowsNodeMxc"]["getStatus"]>>>>;
    onDisplayStatus(callback: (snapshot: Awaited<ReturnType<OpenClawAPI["windowsNodeMxc"]["getDisplayStatus"]>>) => void): () => void;
    onApprovalProcessing(callback: (result: { requestId: string; approvalLayer: "gateway"; applyingFolders: boolean }) => void): () => void;
    getPendingApproval(): Promise<import("../src/windows-node-mxc").WindowsNodeMxcRendererApproval | null>;
    respondApproval(params: {
      requestId: string;
      decision: "deny" | "allow-once" | "allow-always";
      origin?: "desktop" | "timeout";
    }): Promise<void>;
    onApprovalRequest(
      callback: (
        request: import("../src/windows-node-mxc").WindowsNodeMxcRendererApproval | null,
      ) => void,
    ): () => void;
    onLifecycleState(
      callback: (
        state: Awaited<ReturnType<OpenClawAPI["windowsNodeMxc"]["getStatus"]>>["lifecycleState"],
      ) => void,
    ): () => void;
    onApprovalResolved(callback: (result: {
      requestId: string;
      approvalLayer?: "gateway" | "node";
    } & import("../src/windows-node-mxc-approval-lifecycle").MxcApprovalTerminal) => void): () => void;
  };
  usage: {
    getStats(): Promise<any>;
    getDetailedStats(params: {
      startDate?: string;
      endDate?: string;
      filter?: string;
    }): Promise<any>;
    getExchangeRate(): Promise<{
      rate: number;
      currency: string;
      isFallback: boolean;
      fetchedAt: number;
    }>;
  };
}

interface Window {
  openclaw: OpenClawAPI;
  __microclawPerf?: import("./src/performance-probe").PerformanceProbe;
}
