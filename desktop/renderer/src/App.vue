<template>
  <router-view v-if="setupActive" />

  <template v-else>
    <GatewayLoading
      v-if="!gatewayReady || windowsNodeMxcActivationLoading"
      :status="gateway.status"
      :connected="chatStore.wsConnected"
      :warming="gateway.warming"
      :error-message="gateway.lastError"
      :mxc-desired="windowsNodeMxcStatus?.desiredEnabled ?? lastKnownWindowsNodeMxcDesired ?? false"
      :mxc-phase="windowsNodeMxcLifecycleState?.phase"
      :mxc-detail="windowsNodeMxcLifecycleState?.detail"
      @retry="handleRetry"
      @disable-mxc="disableWindowsNodeMxc"
    />

    <div
      v-if="gatewayReady"
      v-show="!windowsNodeMxcActivationLoading"
      class="app-layout"
      :class="{ 'app-layout--maximized': isMaximized }"
    >
      <SidePanel />
      <main class="main-content">
        <div class="app-header">
          <h1 class="app-header-title">{{ headerTitle }}</h1>
          <div class="app-header-controls">
            <button class="win-ctrl" @click="minimizeWindow">
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <line x1="5" y1="12" x2="19" y2="12" />
              </svg>
            </button>
            <button class="win-ctrl" @click="maximizeWindow">
              <svg
                v-if="isMaximized"
                width="11"
                height="11"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <rect x="2" y="8" width="14" height="14" rx="2.5" />
                <path
                  d="M8 8V4.5A2.5 2.5 0 0 1 10.5 2H19.5A2.5 2.5 0 0 1 22 4.5V13.5A2.5 2.5 0 0 1 19.5 16H16"
                />
              </svg>
              <svg
                v-else
                width="11"
                height="11"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <rect x="3" y="3" width="18" height="18" rx="2" />
              </svg>
            </button>
            <button class="win-ctrl win-ctrl--close" @click="closeWindow">
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>
        </div>
        <div v-if="windowsNodeMxcFailureDetail" class="app-security-alert" role="alert">
          <span>{{ t("gateway.mxcFailed") }} {{ windowsNodeMxcFailureDetail }}</span>
          <button @click="router.push({ name: 'settings', params: { section: 'security' } })">
            {{ t("settings.security") }}
          </button>
        </div>
        <div
          v-if="systemApprovals.unavailable.value && !systemApprovals.request.value"
          class="app-security-alert"
          role="alert"
        >
          <span>{{ t("systemApproval.unavailable") }}</span>
          <button :disabled="systemApprovals.refreshing.value" @click="systemApprovals.refresh">
            {{ t("systemApproval.refresh") }}
          </button>
        </div>
        <router-view />
      </main>
    </div>
  </template>

  <!-- Integrity Alert Dialog (shown immediately on launch or mid-session) -->
  <el-dialog
    v-model="integrityDialogVisible"
    :title="t('integrity.title')"
    width="560"
    :close-on-click-modal="false"
    :close-on-press-escape="false"
    :show-close="false"
  >
    <div
      v-if="integrityResult && !integrityResult.signatureValid"
      style="color: #ff3b30; margin-bottom: 16px; font-weight: bold"
    >
      {{ t("integrity.signatureFailed") }}
    </div>

    <div v-if="integrityResult?.signatureValid" class="integrity-hint">
      {{ t("integrity.changedSinceLastLaunch") }}
    </div>

    <div v-if="modifiedChanges.length" style="margin-bottom: 12px">
      <div style="font-weight: bold; color: #ff9500; margin-bottom: 4px">
        {{ t("integrity.modified") }} ({{ modifiedChanges.length }})
      </div>
      <div v-for="c in modifiedChanges" :key="c.skill + c.file" class="integrity-file">
        · {{ c.source }}/{{ c.skill }}/{{ c.file }}
      </div>
    </div>

    <div v-if="addedChanges.length" style="margin-bottom: 12px">
      <div style="font-weight: bold; color: #ff3b30; margin-bottom: 4px">
        {{ t("integrity.added") }} ({{ addedChanges.length }})
      </div>
      <div v-for="c in addedChanges" :key="c.skill + c.file" class="integrity-file">
        · {{ c.source }}/{{ c.skill }}/{{ c.file }}
      </div>
    </div>

    <div v-if="removedChanges.length" style="margin-bottom: 12px">
      <div style="font-weight: bold; color: #ff9500; margin-bottom: 4px">
        {{ t("integrity.removed") }} ({{ removedChanges.length }})
      </div>
      <div v-for="c in removedChanges" :key="c.skill + c.file" class="integrity-file">
        · {{ c.source }}/{{ c.skill }}/{{ c.file }}
      </div>
    </div>

    <template #footer>
      <el-button @click="exitApp">{{ t("integrity.exit") }}</el-button>
      <el-button type="primary" :loading="integrityLoading" @click="trustIntegrityChanges">
        {{ t("integrity.trustAndContinue") }}
      </el-button>
    </template>
  </el-dialog>

  <!-- In-app permission dialog (replaces native OS dialog) -->
  <PermissionDialog
    :key="
      approvalDialogRequest?.type === 'system-approval'
        ? `system:${approvalDialogRequest.requestId}:${approvalDialogRequest.system?.reviewToken ?? ''}`
        : 'permission'
    "
    :request="approvalDialogRequest"
    :responding="approvalDialogResponding"
    @respond="handlePermissionResponse"
    @system-respond="systemApprovals.respond"
    @system-dismiss="systemApprovals.dismiss"
    @system-refresh="systemApprovals.refresh"
  />
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, provide, watch } from "vue";
import { useRouter, useRoute } from "vue-router";
import { ElMessage } from "element-plus";
import SidePanel from "@/components/SidePanel.vue";
import GatewayLoading from "@/components/GatewayLoading.vue";
import PermissionDialog from "@/components/PermissionDialog.vue";
import { useSystemApprovals } from "@/composables/useSystemApprovals";
import type { PermissionDialogRequest } from "@/permission-dialog-types";
import { useAgentStore } from "@/stores/agents";
import { useGatewayStore } from "@/stores/gateway";
import { useChatStore } from "@/stores/chat";
import { useSessionStore } from "@/stores/sessions";
import { useTaskStore } from "@/stores/tasks";
import { t, setLocale, locale } from "@/i18n";
import { runStartupWarmup } from "@/startup-warmup";
import { watchStartupServiceReadiness } from "@/startup-service-readiness";
import { planGatewayStatusTransition } from "@/gateway-status-transition";
import { resolveWindowsNodeMxcAllowedDecisions } from "@/windows-node-mxc-approval";
import {
  isWindowsNodeMxcExecutionBlocked,
  windowsNodeMxcIngressLockedPhases,
  windowsNodeMxcModeTransitionPhases,
  windowsNodeMxcLifecycleStateKey,
  type WindowsNodeMxcLifecycleState,
} from "@/windows-node-mxc-lifecycle";

const gateway = useGatewayStore();
const chatStore = useChatStore();
const sessionStore = useSessionStore();
const taskStore = useTaskStore();
const router = useRouter();
const route = useRoute();
const agentStore = useAgentStore();
const systemApprovals = useSystemApprovals();
type WindowsNodeMxcStatus = Awaited<ReturnType<typeof window.openclaw.windowsNodeMxc.getStatus>>;
const windowsNodeMxcStatus = ref<WindowsNodeMxcStatus | null>(null);
const lastKnownWindowsNodeMxcDesired = ref<boolean | null>(null);
const windowsNodeMxcGatewayGeneration = ref<string | undefined>();
const windowsNodeMxcLifecycleState = ref<WindowsNodeMxcLifecycleState | null>(null);
const windowsNodeMxcActivationLoading = ref(false);
const windowsNodeMxcFailureDetail = computed(() =>
  ["failed", "locked"].includes(windowsNodeMxcLifecycleState.value?.phase ?? "")
    ? windowsNodeMxcLifecycleState.value?.detail
    : null,
);
let windowsNodeMxcDisplayRevision = 0;
let lastWindowsNodeMxcDisplayError = "";
// Readiness changes already invalidate approvals; don't invalidate newer ones twice.
let windowsNodeMxcGenerationEpoch = gateway.readinessEpoch;
provide(
  windowsNodeMxcLifecycleStateKey,
  computed(() => windowsNodeMxcLifecycleState.value),
);

function applyWindowsNodeMxcLifecycleState(state: WindowsNodeMxcLifecycleState): boolean {
  const currentUpdatedAt = windowsNodeMxcLifecycleState.value?.updatedAt;
  if (currentUpdatedAt && Date.parse(state.updatedAt) < Date.parse(currentUpdatedAt)) return false;
  if (state.phase === "validating") windowsNodeMxcActivationLoading.value = true;
  else if (
    ["active", "idle", "disabling", "starting-standard", "failed", "locked"].includes(state.phase)
  )
    windowsNodeMxcActivationLoading.value = false;
  windowsNodeMxcLifecycleState.value = state;
  return true;
}

function applyWindowsNodeMxcStatus(status: WindowsNodeMxcStatus): boolean {
  if (!applyWindowsNodeMxcLifecycleState(status.lifecycleState)) return false;
  windowsNodeMxcStatus.value = status;
  lastKnownWindowsNodeMxcDesired.value = status.desiredEnabled;
  const previousGeneration = windowsNodeMxcGatewayGeneration.value;
  windowsNodeMxcGatewayGeneration.value = status.gatewayGeneration;
  if (status.gatewayGeneration !== previousGeneration)
    windowsNodeMxcGenerationEpoch = gateway.readinessEpoch;
  return true;
}

function applyWindowsNodeMxcDisplayStatus(
  snapshot: Awaited<ReturnType<typeof window.openclaw.windowsNodeMxc.getDisplayStatus>>,
) {
  if (snapshot.status) {
    if (!applyWindowsNodeMxcStatus(snapshot.status)) return;
  } else {
    windowsNodeMxcStatus.value = null;
  }
  if (snapshot.error && snapshot.error !== lastWindowsNodeMxcDisplayError) {
    gateway.addLog(`[error] MXC status: ${snapshot.error}`);
  }
  lastWindowsNodeMxcDisplayError = snapshot.error ?? "";
}

async function refreshWindowsNodeMxcDisplayStatus() {
  const revision = windowsNodeMxcDisplayRevision;
  try {
    const snapshot = await window.openclaw.windowsNodeMxc.getDisplayStatus();
    if (revision === windowsNodeMxcDisplayRevision) applyWindowsNodeMxcDisplayStatus(snapshot);
  } catch (error) {
    gateway.addLog(`[error] MXC status: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// ── Setup wizard gate ──
const setupActive = computed(() => route.path === "/setup");

// ── Gateway loading gate ──
// Once the first WS connection succeeds and the progress bar finishes,
// the loading screen hides.  It reappears on explicit gateway restart
// (e.g. from the Plugins page) via gateway.resetReady().
const gatewayReady = computed(() => gateway.ready);
const headerTitle = computed(() => {
  void locale.value;
  if (route.name === "settings") return t("settings.title");
  if (route.name === "agent-catalog") return t("agentCatalog.pageTitle");
  const session = sessionStore.sessions.find((candidate) => candidate.key === chatStore.sessionKey);
  if (route.name === "chat" && session) return sessionStore.getDisplayTitle(session);
  let agentId = route.params.agentId as string | undefined;
  if (!agentId) {
    agentId = session?.agentId;
  }
  if (agentId) {
    const agent = agentStore.agents.find((a) => a.id === agentId);
    if (agent) return agent.name;
  }
  return t("app.name");
});

// Delay hiding the loading screen so the progress bar can animate to 100%
function markConnected(readinessEpoch = gateway.readinessEpoch) {
  if (gateway.ready || isWindowsNodeMxcExecutionBlocked(windowsNodeMxcLifecycleState.value)) return;
  window.openclaw.window.expandToFull();
  setTimeout(() => {
    if (!isWindowsNodeMxcExecutionBlocked(windowsNodeMxcLifecycleState.value))
      gateway.markReady(readinessEpoch);
  }, 600);
}

async function warmThenMarkConnected() {
  const readinessEpoch = gateway.readinessEpoch;
  await runStartupWarmup({
    showSetup: setupActive.value,
    needsSetup: () => window.openclaw.config.needsSetup(),
    beginWarming: () => readinessEpoch === gateway.readinessEpoch && gateway.beginWarming(),
    warmUpAgent: () => window.openclaw.gateway.warmUpAgent(),
    finishWarming: () => {
      if (readinessEpoch === gateway.readinessEpoch) gateway.finishWarming();
    },
    markConnected: () => markConnected(readinessEpoch),
    onError: (error) => console.warn("[renderer] agent warm-up unavailable:", error),
  });
}

async function handleRetry() {
  const withContainment =
    windowsNodeMxcStatus.value?.desiredEnabled ?? lastKnownWindowsNodeMxcDesired.value;
  if (!withContainment) {
    gateway.resetReady();
    chatStore.wsConnected = false;
  }
  try {
    // Failed readiness deliberately stops the Gateway. A live mode change cannot
    // recover it; restart preserves the selected mode and repeats its attestations.
    await window.openclaw.gateway.restart({ reason: "startup-retry" });
  } catch (error) {
    gateway.addLog(`[error] ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function disableWindowsNodeMxc() {
  try {
    const status = await window.openclaw.windowsNodeMxc.setEnabled({ enabled: false });
    if (status) {
      applyWindowsNodeMxcStatus(status);
    } else {
      lastKnownWindowsNodeMxcDesired.value = false;
      windowsNodeMxcStatus.value = null;
      void refreshWindowsNodeMxcDisplayStatus();
    }
  } catch (error) {
    gateway.addLog(`[error] ${error instanceof Error ? error.message : String(error)}`);
  }
}

// ── Integrity check state ──
const integrityDialogVisible = ref(false);
const integrityResult = ref<IntegrityResult | null>(null);
const integrityLoading = ref(false);

// ── Permission dialog state (queue of pending requests) ──
interface PermissionRequestData {
  requestId: string;
  type: "file" | "shell" | "shell-async" | "app-approval" | "mxc-approval";
  targetPath: string;
  dirPath: string;
  command?: string;
  accessNeeded?: string;
  app?: string;
  source: "windows-node-mxc";
  approvalLayer?: "gateway" | "node";
  allowedDecisions?: Array<"deny" | "allow-once" | "allow-always">;
  declaredAccess?: Array<{ access: "ro" | "rw"; path: string }>;
  folderChanges?: Array<{ access: "ro" | "rw"; path: string }>;
  providerInitialization?: { contract: "microclaw.powershell-filesystem-scope.v1" };
  expiresAtUnixMs?: number;
  remoteDelivery?:
    | import("../../src/windows-node-mxc-weixin-remote-approval-delivery").WeixinRemoteDeliveryState
    | null;
}
const permissionQueue = ref<PermissionRequestData[]>([]);
const processingApprovals = ref(new Set<string>());
const currentPermission = computed(() =>
  processingApprovals.value.size === 0 && permissionQueue.value.length > 0
    ? permissionQueue.value[0]
    : null,
);

type WindowsNodeMxcApproval = NonNullable<
  Awaited<ReturnType<typeof window.openclaw.windowsNodeMxc.getPendingApproval>>
>;

let approvalEpoch = 0;
let approvalEventRevision = 0;
let closedApprovalSequence = 0;
let closedApprovalFloor = 0;
const closedApprovals = new Map<string, number>();
const approvalKey = (id: string, layer: "gateway" | "node" = "gateway") => `${layer}:${id}`;
const respondingApprovals = ref(new Set<string>());
const currentPermissionResponding = computed(() => {
  const request = currentPermission.value;
  return Boolean(
    request &&
    (respondingApprovals.value.has(approvalKey(request.requestId, request.approvalLayer)) ||
      [
        "updating-folders",
        "updating-consent",
        "updating-canvas-media",
        "updating-model",
        "connecting-weixin",
        "disconnecting-weixin",
      ].includes(windowsNodeMxcLifecycleState.value?.phase ?? "")),
  );
});
const approvalDialogRequest = computed<PermissionDialogRequest | null>(
  () =>
    currentPermission.value ??
    (integrityDialogVisible.value || processingApprovals.value.size > 0
      ? null
      : systemApprovals.request.value),
);
const approvalDialogResponding = computed(() =>
  currentPermission.value ? currentPermissionResponding.value : systemApprovals.responding.value,
);
function closeApproval(id: string, layer: "gateway" | "node" = "gateway") {
  const key = approvalKey(id, layer);
  processingApprovals.value.delete(key);
  closedApprovals.delete(key);
  closedApprovals.set(key, ++closedApprovalSequence);
  if (closedApprovals.size > 256) {
    const oldest = closedApprovals.entries().next().value;
    if (oldest) {
      closedApprovalFloor = Math.max(closedApprovalFloor, oldest[1]);
      closedApprovals.delete(oldest[0]);
    }
  }
}
function invalidateApprovals() {
  processingApprovals.value.clear();
  chatStore.clearApprovalActivities();
  approvalEpoch++;
  closedApprovals.clear();
  closedApprovalFloor = closedApprovalSequence;
  permissionQueue.value = permissionQueue.value.filter(
    (pending) => pending.source !== "windows-node-mxc",
  );
}
watch(() => gateway.readinessEpoch, invalidateApprovals, { flush: "sync" });
watch(
  () => windowsNodeMxcLifecycleState.value?.phase,
  (phase, previous) => {
    const blocked = !!phase && windowsNodeMxcIngressLockedPhases.has(phase);
    const previouslyBlocked = !!previous && windowsNodeMxcIngressLockedPhases.has(previous);
    const invalidatesApprovals =
      !!phase &&
      (windowsNodeMxcModeTransitionPhases.has(phase) || phase === "failed" || phase === "locked");
    const previouslyInvalidatedApprovals =
      !!previous &&
      (windowsNodeMxcModeTransitionPhases.has(previous) ||
        previous === "failed" ||
        previous === "locked");
    if (invalidatesApprovals && !previouslyInvalidatedApprovals) {
      invalidateApprovals();
    }
    if (blocked && !gateway.ready) gateway.resetReady();
    if (!blocked && previouslyBlocked && !gateway.ready) {
      const readinessEpoch = gateway.readinessEpoch;
      void window.openclaw.gateway
        .isServiceReady()
        .then((ready) => {
          if (
            ready &&
            !gateway.ready &&
            readinessEpoch === gateway.readinessEpoch &&
            !isWindowsNodeMxcExecutionBlocked(windowsNodeMxcLifecycleState.value)
          )
            void warmThenMarkConnected();
        })
        .catch((error) => console.warn("[renderer] service readiness unavailable:", error));
    }
  },
  { flush: "sync" },
);
watch(
  () => windowsNodeMxcGatewayGeneration.value,
  (generation, previous) => {
    chatStore.setGatewayGeneration(generation ?? null);
    if (
      previous !== undefined &&
      generation !== previous &&
      windowsNodeMxcGenerationEpoch === gateway.readinessEpoch
    ) {
      invalidateApprovals();
    }
  },
  { flush: "sync" },
);

async function enqueueWindowsNodeMxcApproval(request: WindowsNodeMxcApproval | null) {
  if (!request) {
    invalidateApprovals();
    return;
  }
  const epoch = approvalEpoch;
  const sequence = closedApprovalSequence;
  const key = approvalKey(request.id, request.approvalLayer);
  const isCurrent = () =>
    epoch === approvalEpoch &&
    sequence >= closedApprovalFloor &&
    !closedApprovals.has(key) &&
    !isWindowsNodeMxcExecutionBlocked(windowsNodeMxcLifecycleState.value) &&
    (request.expiresAtUnixMs === undefined || request.expiresAtUnixMs > Date.now());
  if (!isCurrent()) return;
  const updateExisting = () => {
    const existing = permissionQueue.value.find(
      (pending) =>
        pending.source === "windows-node-mxc" &&
        approvalKey(pending.requestId, pending.approvalLayer) === key,
    );
    if (!existing) return false;
    if (
      request.remoteDelivery &&
      request.remoteDelivery.revision >= (existing.remoteDelivery?.revision ?? 0)
    ) {
      existing.remoteDelivery = request.remoteDelivery;
    }
    return true;
  };
  if (updateExisting()) return;
  if (!windowsNodeMxcStatus.value) {
    try {
      const status = await window.openclaw.windowsNodeMxc.getStatus();
      if (!isCurrent()) return;
      applyWindowsNodeMxcStatus(status);
    } catch (error) {
      gateway.addLog(`[error] ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!isCurrent()) return;
  }
  if (updateExisting()) return;
  const allowedDecisions = resolveWindowsNodeMxcAllowedDecisions(request);
  const command = request.commandText ?? [request.executable, ...request.arguments].join(" ");
  permissionQueue.value.push({
    requestId: request.id,
    type: "mxc-approval",
    targetPath: request.executable,
    dirPath: request.canonicalCwd,
    command,
    declaredAccess: request.declaredAccess,
    folderChanges: request.folderChanges,
    providerInitialization: request.providerInitialization,
    source: "windows-node-mxc",
    approvalLayer: request.approvalLayer,
    allowedDecisions,
    expiresAtUnixMs: request.expiresAtUnixMs,
    remoteDelivery: request.remoteDelivery,
  });
  windowsNodeMxcGenerationEpoch = gateway.readinessEpoch;
  if (request.approvalLayer === "gateway" && request.activity) {
    chatStore.trackApprovalActivity(
      request.id,
      request.activity,
      t("chat.securityApproval"),
      request.expiresAtUnixMs,
    );
  }
}

async function handlePermissionResponse(
  decision: string,
  origin: "desktop" | "timeout" = "desktop",
) {
  const req = permissionQueue.value[0];
  if (!req) return;
  if (req.source === "windows-node-mxc") {
    if (currentPermissionResponding.value) return;
    const key = approvalKey(req.requestId, req.approvalLayer);
    respondingApprovals.value.add(key);
    try {
      await window.openclaw.windowsNodeMxc.respondApproval({
        requestId: req.requestId,
        decision: decision as "deny" | "allow-once" | "allow-always",
        ...(origin === "timeout" ? { origin } : {}),
      });
      closeApproval(req.requestId, req.approvalLayer);
    } catch (error) {
      if (permissionQueue.value.includes(req)) {
        ElMessage.error(error instanceof Error ? error.message : String(error));
      }
      if (processingApprovals.value.has(key)) {
        closeApproval(req.requestId, req.approvalLayer);
        permissionQueue.value = permissionQueue.value.filter((pending) => pending !== req);
        chatStore.settleApprovalActivity(req.requestId, t("perm.mxcResolutionUnconfirmed"), true);
      }
      return;
    } finally {
      respondingApprovals.value.delete(key);
    }
  }
  // Show immediate permission decision in exec panel
  if (req.source === "windows-node-mxc" && (req.approvalLayer ?? "gateway") === "gateway") {
    chatStore.settleApprovalActivity(
      req.requestId,
      origin === "timeout"
        ? t("chat.approvalExpired")
        : decision === "deny"
          ? t("perm.denied")
          : decision === "allow-once"
            ? t("perm.allowedOnce")
            : undefined,
      decision === "deny",
    );
  } else if (decision === "deny") {
    chatStore.completeToolCall(req.requestId, t("perm.denied"), true);
  } else if (decision.startsWith("grant")) {
    // Mark as "granting..." — will be updated when ACL result arrives
    const access = decision === "grant-ro" ? t("perm.grantingRo") : t("perm.grantingRw");
    chatStore.completeToolCall(req.requestId, access);
  } else if (decision === "allow-once") {
    chatStore.completeToolCall(req.requestId, t("perm.allowedOnce"));
  } else {
    chatStore.completeToolCall(req.requestId);
  }
  permissionQueue.value = permissionQueue.value.filter(
    (pending) =>
      pending.requestId !== req.requestId ||
      pending.source !== req.source ||
      (pending.approvalLayer ?? "gateway") !== (req.approvalLayer ?? "gateway"),
  );
}

const modifiedChanges = computed(
  () => integrityResult.value?.changes.filter((c) => c.type === "modified") ?? [],
);
const addedChanges = computed(
  () => integrityResult.value?.changes.filter((c) => c.type === "added") ?? [],
);
const removedChanges = computed(
  () => integrityResult.value?.changes.filter((c) => c.type === "removed") ?? [],
);

async function trustIntegrityChanges() {
  integrityLoading.value = true;
  try {
    await window.openclaw.skills.acceptIntegrityChanges();
    integrityDialogVisible.value = false;
    integrityResult.value = null;
    ElMessage.success(t("integrity.trusted"));
  } catch (err: any) {
    ElMessage.error(t("integrity.updateFailed", { error: err.message || err }));
  } finally {
    integrityLoading.value = false;
  }
}

function exitApp() {
  window.close();
}

function minimizeWindow() {
  window.openclaw?.window?.minimize?.();
}

const isMaximized = ref(false);

function maximizeWindow() {
  window.openclaw?.window?.maximize?.();
}

function closeWindow() {
  window.openclaw?.window?.close?.();
}

function applyTheme(mode: string) {
  const html = document.documentElement;
  html.classList.remove("light", "dark");
  if (mode === "system") {
    const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    html.classList.add(prefersDark ? "dark" : "light");
  } else {
    html.classList.add(mode);
  }
}

const DEFAULT_LIGHT_ACCENT = "#1e1f25";

function resetAccentOverrides() {
  const rootStyle = document.documentElement.style;
  rootStyle.removeProperty("--accent");
  rootStyle.removeProperty("--accent-hover");
  rootStyle.removeProperty("--accent-subtle");
  rootStyle.removeProperty("--accent-light");
}

let unsubStatus: (() => void) | null = null;
let unsubLog: (() => void) | null = null;
let unsubWsConnected: (() => void) | null = null;
let unsubWsDisconnected: (() => void) | null = null;
let unsubServiceReady: (() => void) | null = null;
let unsubChatEvent: (() => void) | null = null;
let unsubSessionUpdate: (() => void) | null = null;
let stopSessionObservation: (() => void) | null = null;
let unsubToolEvent: (() => void) | null = null;
let unsubIntegrityAlert: (() => void) | null = null;
let unsubWindowsNodeMxcApproval: (() => void) | null = null;
let unsubWindowsNodeMxcApprovalResolved: (() => void) | null = null;
let unsubWindowsNodeMxcApprovalProcessing: (() => void) | undefined;
let unsubWindowsNodeMxcLifecycle: (() => void) | null = null;
let unsubWindowsNodeMxcDisplay: (() => void) | null = null;
let unsubMaximizeChange: (() => void) | null = null;
let historyPollTimer: number | null = null;

onMounted(async () => {
  // Track window maximize state
  window.openclaw?.window
    ?.isMaximized?.()
    .then((v: boolean) => {
      isMaximized.value = v;
    })
    .catch(() => {});
  unsubMaximizeChange =
    window.openclaw?.window?.onMaximizeChange?.((v: boolean) => {
      isMaximized.value = v;
    }) ?? null;

  // Apply persisted theme and locale early, but keep the app on its default accent palette.
  try {
    const s = await window.openclaw.settings.get();
    applyTheme(s.themeMode || "light");
    resetAccentOverrides();
    if (s.accentColor && s.accentColor !== DEFAULT_LIGHT_ACCENT) {
      await window.openclaw.settings.set("accentColor", DEFAULT_LIGHT_ACCENT);
    }
    if (s.language) {
      setLocale(s.language as any);
    }
  } catch {}

  try {
    if (await window.openclaw.config.initialSetupRequired()) {
      await router.replace("/setup");
    } else if (router.currentRoute.value.path === "/setup") {
      await router.replace("/chat");
    }
  } catch (error) {
    gateway.addLog(
      `[error] Initial setup check: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // ── Integrity check (runs before anything else) ──
  try {
    const pending = await window.openclaw.skills.pendingIntegrityResult();
    if (pending && !pending.valid) {
      integrityResult.value = pending;
      integrityDialogVisible.value = true;
    }
  } catch {}

  // Listen for mid-session integrity alerts (file watcher)
  // Some preview environments do not expose this API yet.
  try {
    if (typeof window.openclaw.skills.onIntegrityAlert === "function") {
      unsubIntegrityAlert = window.openclaw.skills.onIntegrityAlert((result) => {
        if (!result.valid) {
          integrityResult.value = result;
          integrityDialogVisible.value = true;
        }
      });
    }
  } catch {}

  unsubWindowsNodeMxcApproval = window.openclaw.windowsNodeMxc.onApprovalRequest((request) => {
    approvalEventRevision++;
    void enqueueWindowsNodeMxcApproval(request);
  });
  unsubWindowsNodeMxcApprovalProcessing = window.openclaw.windowsNodeMxc.onApprovalProcessing?.(
    (result) => {
      const key = approvalKey(result.requestId, result.approvalLayer);
      if (
        closedApprovals.has(key) ||
        !permissionQueue.value.some(
          (request) => approvalKey(request.requestId, request.approvalLayer) === key,
        )
      )
        return;
      processingApprovals.value.add(key);
      chatStore.markApprovalProcessing(
        result.requestId,
        t(result.applyingFolders ? "perm.applyingFolders" : "perm.applyingDecision"),
      );
    },
  );
  unsubWindowsNodeMxcApprovalResolved = window.openclaw.windowsNodeMxc.onApprovalResolved(
    (result) => {
      approvalEventRevision++;
      closeApproval(result.requestId, result.approvalLayer);
      permissionQueue.value = permissionQueue.value.filter(
        (pending) =>
          pending.source !== "windows-node-mxc" ||
          approvalKey(pending.requestId, pending.approvalLayer) !==
            approvalKey(result.requestId, result.approvalLayer),
      );
      if ((result.approvalLayer ?? "gateway") === "gateway")
        chatStore.settleApprovalActivity(
          result.requestId,
          result.status === "accepted"
            ? result.origin === "timeout"
              ? t("chat.approvalExpired")
              : result.decision === "deny"
                ? t("perm.denied")
                : result.decision === "allow-once"
                  ? t("perm.allowedOnce")
                  : undefined
            : t("perm.mxcResolutionUnconfirmed"),
          result.status !== "accepted" || result.decision === "deny",
        );
      if (result.status === "accepted") {
        if (result.warning) ElMessage.error(t("perm.mxcDurableNotSaved"));
      } else if (result.status === "unconfirmed") {
        ElMessage.error(t("perm.mxcResolutionUnconfirmed"));
      }
    },
  );
  const snapshotEpoch = approvalEpoch;
  const snapshotRevision = approvalEventRevision;
  void window.openclaw.windowsNodeMxc
    .getPendingApproval()
    .then((request) => {
      if (
        request &&
        snapshotEpoch === approvalEpoch &&
        snapshotRevision === approvalEventRevision
      ) {
        return enqueueWindowsNodeMxcApproval(request);
      }
    })
    .catch((error) =>
      gateway.addLog(`[error] ${error instanceof Error ? error.message : String(error)}`),
    );

  // Gateway process status
  unsubStatus = window.openclaw.gateway.onStatus((status) => {
    const transition = planGatewayStatusTransition(gateway.status, status);
    gateway.status = status;
    if (transition.resetReadiness) {
      gateway.resetReady();
      chatStore.wsConnected = false;
    }
    if (transition.refreshPort) {
      window.openclaw.gateway.getPort().then((p) => (gateway.port = p));
    }
  });
  unsubLog = window.openclaw.gateway.onLog((msg) => {
    gateway.addLog(msg);
  });

  // WebSocket connection status
  unsubWsConnected = window.openclaw.gateway.onWsConnected((mainSessionKey) => {
    const wasStreaming = chatStore.streaming;
    chatStore.wsConnected = true;
    void warmThenMarkConnected();
    if (mainSessionKey) {
      chatStore.setMainSessionKey(mainSessionKey);
    }
    // Register in session store
    sessionStore.ensureSession(chatStore.sessionKey);
    chatStore.loadHistory();
    // If we were streaming when the WS dropped, the "final" event may have
    // been lost.  Probe the server to check whether the task actually
    // completed — this is authoritative and works regardless of active tools.
    if (wasStreaming) {
      setTimeout(() => chatStore.recoverAfterReconnect(), 5_000);
    }
    // Fetch scheduled tasks now that gateway is connected
    taskStore.fetchTasks();
    agentStore.fetchAgents();
    // Refresh WeChat login status (important after gateway restart)
    gateway.refreshWeixinStatus();
  });
  unsubWsDisconnected = window.openclaw.gateway.onWsDisconnected(() => {
    chatStore.wsConnected = false;
  });
  unsubWindowsNodeMxcDisplay = window.openclaw.windowsNodeMxc.onDisplayStatus((snapshot) => {
    windowsNodeMxcDisplayRevision++;
    applyWindowsNodeMxcDisplayStatus(snapshot);
  });
  unsubWindowsNodeMxcLifecycle = window.openclaw.windowsNodeMxc.onLifecycleState((state) => {
    if (!applyWindowsNodeMxcLifecycleState(state)) return;
    if (state.phase === "idle") lastKnownWindowsNodeMxcDesired.value = false;
    if (state.phase === "active" || state.phase === "locked")
      lastKnownWindowsNodeMxcDesired.value = true;
    if (windowsNodeMxcStatus.value) {
      windowsNodeMxcStatus.value = { ...windowsNodeMxcStatus.value, lifecycleState: state };
    }
    if (["failed", "locked"].includes(state.phase) && state.detail) {
      gateway.addLog(`[error] ${state.detail}`);
    }
    if (["active", "idle", "failed", "locked"].includes(state.phase))
      void refreshWindowsNodeMxcDisplayStatus();
  });
  unsubServiceReady = watchStartupServiceReadiness({
    readinessEpoch: () => gateway.readinessEpoch,
    isServiceReady: window.openclaw.gateway.isServiceReady,
    onServiceReady: window.openclaw.gateway.onServiceReady,
    completeStartup: warmThenMarkConnected,
    onError: (error) => console.warn("[renderer] service readiness unavailable:", error),
  });

  // Chat events (delta, final, aborted, error)
  unsubChatEvent = window.openclaw.chat.onEvent((payload) => {
    chatStore.handleChatEvent(payload);
  });
  unsubSessionUpdate = window.openclaw.chat.onSessionUpdate(({ sessionKey }) => {
    if (sessionKey === chatStore.sessionKey) void chatStore.loadHistory({ showLoading: false });
  });
  stopSessionObservation = watch(
    () => [chatStore.sessionKey, chatStore.wsConnected] as const,
    async ([sessionKey, connected]) => {
      if (!connected) return;
      try {
        await window.openclaw.chat.observeSession(sessionKey);
        if (chatStore.wsConnected && chatStore.sessionKey === sessionKey)
          await chatStore.loadHistory({ showLoading: false });
      } catch (error) {
        gateway.addLog(`[error] Session updates unavailable: ${String(error)}`);
      }
    },
    { immediate: true },
  );

  // Agent tool events (start, result)
  unsubToolEvent = window.openclaw.chat.onToolEvent((payload) => {
    chatStore.handleToolEvent(payload);
  });

  // Get initial status
  window.openclaw.gateway.getStatus().then((s) => (gateway.status = s));
  window.openclaw.gateway.getPort().then((p) => (gateway.port = p));
  window.openclaw.chat.isConnected().then((c) => {
    if (c && !chatStore.wsConnected) {
      chatStore.wsConnected = c;
      void warmThenMarkConnected();
      sessionStore.reconcileEmptySessions(chatStore.sessionKey, "main");
      sessionStore.ensureSession(chatStore.sessionKey, "main");
      chatStore.loadHistory();
      agentStore.fetchAgents();
    }
  });
  void refreshWindowsNodeMxcDisplayStatus();

  // (Theme, accent, locale already applied above before setup check)

  // React to OS theme changes when in "system" mode
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    window.openclaw.settings.get().then((s) => {
      if (s.themeMode === "system") applyTheme("system");
    });
  });

  // Poll for new messages (catches WeChat-originated messages
  // that don't trigger a desktop chat event).
  // loadHistory() internally skips Vue reactivity update when messages
  // haven't changed, so the UI won't flicker on no-op polls.
  historyPollTimer = window.setInterval(() => {
    if (chatStore.wsConnected && !chatStore.sending) {
      void chatStore.loadHistory({ showLoading: false, passive: true });
    }
    chatStore.checkStaleStream();
  }, 5000);
});

onUnmounted(() => {
  unsubStatus?.();
  unsubLog?.();
  unsubWsConnected?.();
  unsubWsDisconnected?.();
  unsubServiceReady?.();
  unsubChatEvent?.();
  unsubSessionUpdate?.();
  stopSessionObservation?.();
  void window.openclaw.chat
    .observeSession(null)
    .catch((error) => console.warn("[renderer] Session unsubscribe failed:", error));
  unsubToolEvent?.();
  unsubIntegrityAlert?.();
  unsubWindowsNodeMxcApproval?.();
  unsubWindowsNodeMxcApprovalResolved?.();
  unsubWindowsNodeMxcApprovalProcessing?.();
  unsubWindowsNodeMxcLifecycle?.();
  unsubWindowsNodeMxcDisplay?.();
  unsubMaximizeChange?.();
  if (historyPollTimer) window.clearInterval(historyPollTimer);
});
</script>

<style scoped>
.app-layout,
.main-content,
.app-header,
.win-ctrl,
.integrity-hint,
.integrity-file {
  --ux-surface-primary: var(--smtc-background-web-page-primary, var(--bg-primary));
  --ux-surface-secondary: var(--smtc-background-window-primary-solid, var(--bg-secondary));
  --ux-surface-hover: var(--smtc-background-ctrl-subtle-hover, #f0f0f0);
  --ux-danger-surface: #c42b1c;
  --ux-danger-text: #ffffff;
  --ux-text-primary: var(--smtc-foreground-ctrl-neutral-primary-rest, var(--text-primary));
  --ux-text-secondary: var(--smtc-foreground-ctrl-neutral-secondary-rest, var(--text-secondary));
  --ux-border: var(--smtc-stroke-divider-subtle, #e0e0e0);
}

.app-layout {
  display: flex;
  height: 100vh;
  width: 100vw;
  overflow: hidden;
  border-radius: 16px;
  border: 1px solid var(--ux-border);
  background: var(--ux-surface-primary);
  position: relative;
  will-change: contents;
}

.app-layout--maximized {
  border: none;
  border-radius: 0;
}

.main-content {
  flex: 1;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  background: var(--ux-surface-secondary);
}

.app-security-alert {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 20px;
  color: var(--danger);
}

.app-security-alert button {
  flex: none;
}

.app-header {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 20px;
  height: 56px;
  flex-shrink: 0;
  border-bottom: 1px solid var(--ux-border);
  -webkit-app-region: drag;
}

.app-header-title {
  font-size: 18px;
  font-weight: 600;
  color: var(--ux-text-primary);
}

.app-header-controls {
  position: absolute;
  top: 0;
  right: 0;
  display: flex;
  align-items: center;
  gap: 0;
  -webkit-app-region: no-drag;
}

.win-ctrl {
  width: 46px;
  height: 32px;
  display: grid;
  place-items: center;
  border: none;
  background: transparent;
  color: var(--ux-text-secondary);
  border-radius: 0;
  cursor: pointer;
  transition: background 0.1s;
}

.win-ctrl:hover {
  background: var(--ux-surface-hover);
}

.win-ctrl:active {
  background: color-mix(in srgb, var(--ux-text-primary) 12%, transparent);
}

.win-ctrl--close:hover {
  background: var(--ux-danger-surface);
}

.win-ctrl--close:active {
  background: #a4262c;
}

.win-ctrl--close:hover svg {
  stroke: var(--ux-danger-text);
}

.main-drag-region {
  display: none;
}

.integrity-hint {
  margin-bottom: 12px;
  color: var(--ux-text-secondary);
}

.integrity-file {
  font-size: 13px;
  color: var(--ux-text-secondary);
  padding-left: 12px;
}
</style>
