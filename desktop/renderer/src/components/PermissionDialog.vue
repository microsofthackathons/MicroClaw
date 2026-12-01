<script setup lang="ts">
import { computed, nextTick, ref, useId, watch, onUnmounted } from "vue";
import { t } from "@/i18n";
import type { PermissionDialogRequest } from "@/permission-dialog-types";
import type { SystemApprovalResponse } from "../../../src/system-approvals/types";

/** Feature flag: show caller stack trace in permission dialog for debugging. */
const SHOW_CALLER_STACK = false;

/** Auto-deny countdown duration in seconds. */
const AUTO_DENY_SECONDS = 60;

const props = defineProps<{
  request: PermissionDialogRequest | null;
  responding?: boolean;
}>();

const emit = defineEmits<{
  respond: [decision: string, origin?: "desktop" | "timeout"];
  systemRespond: [input: SystemApprovalResponse];
  systemDismiss: [input: { id: string; reviewToken: string }];
  systemRefresh: [];
}>();

// ── Countdown timer ──
const countdown = ref(AUTO_DENY_SECONDS);
let countdownTimer: ReturnType<typeof setInterval> | null = null;

function clearTimer() {
  if (countdownTimer !== null) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }
}

watch(
  () =>
    props.request
      ? `${props.request.type}:${props.request.requestId}:${props.request.expiresAtUnixMs ?? ""}:${props.request.system?.state ?? ""}`
      : null,
  () => {
    const req = props.request;
    clearTimer();
    if (req) {
      const deadline = req.expiresAtUnixMs ?? Date.now() + AUTO_DENY_SECONDS * 1000;
      countdown.value = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      if (req.type === "system-approval" && req.system?.state !== "pending") return;
      countdownTimer = setInterval(() => {
        countdown.value = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
        if (countdown.value <= 0 && !props.responding) {
          clearTimer();
          if (req.type === "system-approval") emit("systemRefresh");
          else emit("respond", "deny", "timeout");
        }
      }, 1000);
    }
  },
  { immediate: true },
);

onUnmounted(clearTimer);

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const descriptionHtml = computed(() => {
  if (!props.request) return "";
  if (["mxc-approval", "system-approval"].includes(props.request.type)) return "";
  if (props.request.type === "app-approval") {
    const appName = `<strong>${escapeHtml(props.request.app || "")}</strong>`;
    return t("perm.appDesc", { app: appName });
  }
  const dir = `<strong>${escapeHtml(props.request.dirPath || "")}</strong>`;
  const access = props.request.accessNeeded;
  if (props.request.type === "file") {
    if (access === "ro") return t("perm.fileDescRO", { dir });
    return t("perm.fileDesc", { dir });
  }
  if (access === "ro") return t("perm.shellDescRO", { dir });
  return t("perm.shellDesc", { dir });
});

const commandHtml = computed(() => {
  if (!props.request?.command || ["mxc-approval", "system-approval"].includes(props.request.type))
    return "";
  return escapeHtml(props.request.command);
});

const isMxcApproval = computed(() => props.request?.type === "mxc-approval");
const isSystemApproval = computed(() => props.request?.type === "system-approval");
const system = computed(() => (isSystemApproval.value ? props.request?.system : undefined));
const systemPending = computed(
  () => system.value?.state === "pending" || system.value?.state === "submitting",
);
const canDecideSystem = computed(
  () =>
    system.value?.state === "pending" &&
    system.value.connected &&
    !props.responding &&
    countdown.value > 0,
);
const isAttendedApproval = computed(
  () => props.request?.type === "app-approval" || isMxcApproval.value,
);
const folderChanges = computed(() => props.request?.folderChanges ?? []);
const allowsOnce = computed(
  () => !props.request?.allowedDecisions || props.request.allowedDecisions.includes("allow-once"),
);
const allowsAlways = computed(
  () =>
    folderChanges.value.length === 0 &&
    (!props.request?.allowedDecisions || props.request.allowedDecisions.includes("allow-always")),
);
const isShellRequest = computed(
  () => props.request?.type === "shell" || props.request?.type === "shell-async",
);
const isCommandApproval = computed(
  () => isAttendedApproval.value || isShellRequest.value || isSystemApproval.value,
);
const isReadOnly = computed(() => props.request?.accessNeeded === "ro");
const riskLevel = computed<"low" | "medium" | "high">(() => {
  if (!props.request) return "low";
  if (isAttendedApproval.value || isSystemApproval.value) return "high";
  if (isShellRequest.value) return isReadOnly.value ? "medium" : "high";
  return isReadOnly.value ? "low" : "medium";
});
const isModal = computed(() => riskLevel.value !== "low");
const dialogIcon = computed(() => {
  if (!props.request) return "📁";
  if (isMxcApproval.value) return "🛡";
  if (props.request.type === "app-approval") return "🚀";
  if (isShellRequest.value) return "⌨";
  return isReadOnly.value ? "📁" : "✎";
});
const dialogTitle = computed(() => {
  if (!props.request) return t("perm.title");
  if (props.request.summary) return props.request.summary.title;
  if (isSystemApproval.value) return t("systemApproval.title");
  if (isCommandApproval.value) return t("perm.titleCommand");
  return isReadOnly.value ? t("perm.titleRead") : t("perm.titleWrite");
});
const riskHint = computed(() => {
  if (!props.request) return "";
  return isReadOnly.value ? t("perm.riskRead") : t("perm.riskWrite");
});
const countdownPercent = computed(() => {
  const duration =
    system.value && props.request?.expiresAtUnixMs
      ? Math.max(1, (props.request.expiresAtUnixMs - system.value.createdAtMs) / 1000)
      : AUTO_DENY_SECONDS;
  return Math.max(0, Math.min(100, (countdown.value / duration) * 100));
});
const statusLabel = computed(() => {
  if (!isSystemApproval.value)
    return props.responding
      ? t("perm.responding")
      : t("perm.autoDeny", { seconds: countdown.value });
  if (props.responding) return t("systemApproval.submitting");
  return system.value?.state === "pending"
    ? countdown.value >= 60
      ? t("systemApproval.expiresMinutes", {
          minutes: Math.floor(countdown.value / 60),
          seconds: String(countdown.value % 60).padStart(2, "0"),
        })
      : t("systemApproval.expires", { seconds: countdown.value })
    : t(`systemApproval.${system.value?.state ?? "unavailable"}`);
});
/** The grant decision to send when user clicks "Allow". */
const grantDecision = computed(() =>
  props.request?.accessNeeded === "ro" ? "grant-ro" : "grant-rw",
);
const grantLabel = computed(() =>
  props.request?.accessNeeded === "ro" ? t("perm.grantRO") : t("perm.grantRW"),
);

function respond(decision: string) {
  if (props.responding) return;
  emit("respond", decision);
}

function respondSystem(decision: "deny" | "allow-once") {
  if (!props.request || !system.value || !canDecideSystem.value) return;
  emit("systemRespond", {
    id: props.request.requestId,
    reviewToken: system.value.reviewToken,
    decision,
  });
}
function close() {
  if (!isSystemApproval.value) {
    respond("deny");
    return;
  }
  if (systemPending.value) {
    respondSystem("deny");
    return;
  }
  if (props.request && system.value && !props.responding)
    emit("systemDismiss", { id: props.request.requestId, reviewToken: system.value.reviewToken });
}

const titleId = useId();
const card = ref<HTMLElement>();
watch(
  () =>
    props.request && isModal.value
      ? `${props.request.type}:${props.request.requestId}:${system.value?.reviewToken ?? ""}`
      : null,
  async (open, _previous, onCleanup) => {
    if (!open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
      if (
        previous?.isConnected &&
        (document.activeElement === document.body || card.value?.contains(document.activeElement))
      )
        previous.focus();
    });
    await nextTick();
    if (!cancelled) card.value?.focus();
  },
  { immediate: true, flush: "post" },
);
function trapFocus(event: KeyboardEvent) {
  if (!isModal.value) return;
  const targets = card.value?.querySelectorAll<HTMLElement>(
    'button:not(:disabled), summary, [tabindex="0"]',
  );
  if (!targets?.length) {
    event.preventDefault();
    card.value?.focus();
    return;
  }
  const first = targets[0];
  const last = targets[targets.length - 1];
  if (
    event.shiftKey &&
    (document.activeElement === first || document.activeElement === card.value)
  ) {
    event.preventDefault();
    last.focus();
  } else if (
    !event.shiftKey &&
    (document.activeElement === last || document.activeElement === card.value)
  ) {
    event.preventDefault();
    first.focus();
  }
}
</script>

<template>
  <Transition name="perm-slide">
    <div
      v-if="request"
      class="perm-overlay"
      :class="[`perm-overlay--${riskLevel}`, { 'perm-overlay--modal': isModal }]"
    >
      <div
        ref="card"
        class="perm-card"
        :class="[`perm-card--${riskLevel}`, { 'perm-card--modal': isModal }]"
        :aria-busy="responding"
        role="dialog"
        :aria-modal="isModal ? true : undefined"
        :aria-labelledby="titleId"
        :data-testid="isSystemApproval ? 'system-approval' : undefined"
        tabindex="-1"
        @keydown.tab="trapFocus"
        @keydown.esc.stop
      >
        <div class="perm-header">
          <div class="perm-heading">
            <span v-if="!isCommandApproval" class="perm-icon">{{ dialogIcon }}</span>
            <div>
              <div :id="titleId" class="perm-title">{{ dialogTitle }}</div>
              <div v-if="!isCommandApproval" class="perm-subtitle">{{ riskHint }}</div>
              <div v-else-if="system?.agentName" class="perm-subtitle">
                {{ t("systemApproval.agent", { agent: system.agentName }) }}
              </div>
            </div>
          </div>
          <button
            class="perm-close"
            :aria-label="
              isSystemApproval && !systemPending ? t('systemApproval.close') : t('perm.deny')
            "
            :disabled="responding || (isSystemApproval && systemPending && !canDecideSystem)"
            @click="close"
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
              <path
                d="M4 4L12 12M12 4L4 12"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
              />
            </svg>
          </button>
        </div>
        <div class="perm-content">
          <div v-if="!isCommandApproval" class="perm-body" v-html="descriptionHtml"></div>
          <div v-if="request.summary" class="perm-summary">
            <p class="perm-body">{{ request.summary.description }}</p>
            <dl v-if="request.summary.facts.length" class="perm-facts">
              <template v-for="(fact, index) in request.summary.facts" :key="index">
                <dt>{{ fact.label }}</dt>
                <dd>{{ fact.value }}</dd>
              </template>
            </dl>
            <details
              :key="`${request.requestId}:${system?.reviewToken ?? ''}`"
              class="perm-details"
            >
              <summary>{{ t("perm.viewDetails") }}</summary>
              <div class="perm-command-code perm-proposal" tabindex="0">{{ request.command }}</div>
            </details>
          </div>
          <div v-else-if="request.command" class="perm-command">
            <div class="perm-command-label">
              {{ t(isSystemApproval ? "systemApproval.proposal" : "perm.commandLabel") }}
            </div>
            <div v-if="isSystemApproval" class="perm-command-code perm-proposal" tabindex="0">
              {{ request.command }}
            </div>
            <code v-else-if="isMxcApproval" class="perm-command-code">{{ request.command }}</code>
            <code v-else class="perm-command-code" v-html="commandHtml"></code>
          </div>
          <div
            v-if="isMxcApproval && folderChanges.length > 0"
            class="perm-mxc-detail"
            data-testid="mxc-folder-grants"
          >
            <div class="perm-command-label">{{ t("perm.mxcFolderGrantLabel") }}</div>
            <div
              v-for="grant in folderChanges"
              :key="`${grant.access}:${grant.path}`"
              class="perm-mxc-access"
            >
              <span
                >{{ grant.access === "ro" ? t("perm.mxcAccessRo") : t("perm.mxcAccessRw") }} —</span
              >
              <code>{{ grant.path }}</code>
            </div>
          </div>
          <div
            v-if="!isCommandApproval && SHOW_CALLER_STACK && request?.callerStack"
            class="perm-command"
          >
            <div class="perm-command-label">{{ t("perm.callerLabel") }}</div>
            <code class="perm-command-code perm-stack">{{ request.callerStack }}</code>
          </div>
          <p v-if="system?.queued" class="perm-queue">
            {{ t("systemApproval.queue", { count: system.queued }) }}
          </p>
          <p v-if="system?.error" class="perm-body" role="alert">{{ t("systemApproval.error") }}</p>
        </div>
        <div class="perm-countdown-wrap">
          <div class="perm-countdown-row">
            <span role="status">{{ statusLabel }}</span>
            <span v-if="!isCommandApproval" class="perm-risk-label">{{
              riskLevel.toUpperCase()
            }}</span>
          </div>
          <div
            v-if="!isSystemApproval || system?.state === 'pending'"
            class="perm-countdown-bar"
            aria-hidden="true"
          >
            <span :style="{ width: countdownPercent + '%' }"></span>
          </div>
        </div>
        <div class="perm-actions">
          <template v-if="isSystemApproval">
            <button
              v-if="systemPending"
              class="perm-btn perm-btn-outline"
              :disabled="!canDecideSystem"
              @click="respondSystem('deny')"
            >
              {{ t("systemApproval.deny") }}
            </button>
            <button
              v-if="system?.error || system?.state === 'unavailable'"
              class="perm-btn perm-btn-secondary"
              :disabled="responding || system?.refreshing"
              @click="emit('systemRefresh')"
            >
              {{ t("systemApproval.refresh") }}
            </button>
            <button
              v-if="systemPending"
              class="perm-btn perm-btn-filled"
              :disabled="!canDecideSystem"
              @click="respondSystem('allow-once')"
            >
              {{ t("systemApproval.allow") }}
            </button>
            <button
              v-else
              class="perm-btn perm-btn-secondary"
              :disabled="responding"
              @click="close"
            >
              {{ t("systemApproval.close") }}
            </button>
          </template>
          <template v-else>
            <button
              class="perm-btn perm-btn-outline"
              :disabled="responding"
              @click="respond('deny')"
            >
              {{ t("perm.deny") }}
            </button>
            <template v-if="isAttendedApproval">
              <button
                v-if="allowsOnce"
                class="perm-btn perm-btn-filled"
                :disabled="responding"
                @click="respond('allow-once')"
              >
                {{ folderChanges.length > 0 ? t("perm.mxcAllowFolders") : t("perm.allowOnce") }}
              </button>
              <button
                v-if="allowsAlways"
                class="perm-btn perm-btn-filled"
                :disabled="responding"
                @click="respond('allow-always')"
              >
                {{ isMxcApproval ? t("perm.mxcAllowAlways") : t("perm.allowAlways") }}
              </button>
            </template>
            <template v-else>
              <button
                class="perm-btn perm-btn-filled"
                :disabled="responding"
                @click="respond(grantDecision)"
              >
                {{ grantLabel }}
              </button>
            </template>
          </template>
        </div>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
.perm-card button:disabled {
  opacity: 0.6;
  cursor: wait;
}

.perm-overlay {
  position: fixed;
  bottom: 0;
  left: var(--sidebar-width, 240px);
  right: 0;
  display: flex;
  justify-content: center;
  z-index: 10001;
  pointer-events: none;
  padding: 12px 28px 18px;
  background: transparent;
}

.perm-overlay--modal {
  inset: 0;
  left: 0;
  bottom: 0;
  align-items: center;
  background: rgba(0, 0, 0, 0.34);
  padding: 28px;
  pointer-events: auto;
}

html.dark .perm-overlay--modal {
  background: rgba(0, 0, 0, 0.58);
}

.perm-card {
  display: flex;
  flex-direction: column;
  max-height: calc(100dvh - 56px);
  overflow: hidden;
  pointer-events: auto;
  background: var(--bg-secondary);
  border: 1px solid var(--border);
  border-radius: var(--card-radius, 16px);
  box-shadow: var(--card-shadow-hover, var(--card-shadow));
  padding: 18px 20px;
  max-width: 680px;
  width: 100%;
  border-left: 4px solid var(--warning);
}

.perm-content {
  min-height: 0;
  overflow-y: auto;
}
.perm-header,
.perm-countdown-wrap,
.perm-actions {
  flex-shrink: 0;
}
.perm-card:focus {
  outline: none;
}
.perm-card :is(button, summary, [tabindex="0"]):focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 3px;
}

.perm-card--low {
  border-left-color: var(--success);
}

.perm-card--medium {
  border-left-color: var(--warning);
}

.perm-card--high {
  border-left-color: var(--danger);
}

.perm-card--modal {
  max-width: 560px;
  border-radius: 20px;
  padding: 22px 24px;
}

.perm-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 12px;
}

.perm-heading {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  min-width: 0;
}

.perm-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  border-radius: 12px;
  background: var(--accent-subtle);
  font-size: 18px;
  flex: 0 0 auto;
}

.perm-title {
  font-size: 16px;
  font-weight: 800;
  color: var(--text-primary);
}

.perm-subtitle {
  color: var(--text-secondary);
  font-size: 12px;
  line-height: 1.4;
  margin-top: 3px;
}

.perm-close {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: none;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  border-radius: 6px;
  transition:
    background 0.15s,
    color 0.15s;
}

.perm-close:hover {
  background: var(--accent-subtle);
  color: var(--text-primary);
}

.perm-body {
  font-size: 14px;
  color: var(--text-secondary);
  line-height: 1.5;
  margin-bottom: 12px;
}

.perm-body :deep(strong) {
  color: var(--text-primary);
  font-weight: 600;
}

.perm-command {
  margin-bottom: 16px;
}

.perm-mxc-detail {
  margin-bottom: 16px;
}

.perm-mxc-access {
  display: grid;
  grid-template-columns: minmax(100px, auto) 1fr;
  gap: 10px;
  align-items: baseline;
  margin-top: 6px;
  font-size: 12px;
}

.perm-mxc-access span {
  color: var(--text-secondary);
  font-weight: 600;
}

.perm-mxc-access code {
  min-width: 0;
  overflow-wrap: anywhere;
  color: var(--text-primary);
  font-family: "Cascadia Code", "Fira Code", "Consolas", monospace;
}

.perm-command-label {
  font-size: 12px;
  color: var(--text-muted);
  margin-bottom: 4px;
  font-weight: 500;
}

.perm-command-code {
  display: block;
  font-family: "Cascadia Code", "Fira Code", "Consolas", monospace;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-primary);
  background: var(--bg-tertiary, rgba(0, 0, 0, 0.06));
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 12px;
  word-break: break-all;
  white-space: pre-wrap;
  max-height: 80px;
  overflow-y: auto;
}

.perm-proposal {
  max-height: min(38vh, 240px);
  font-family: inherit;
  font-size: 13px;
  line-height: 1.6;
  word-break: normal;
  overflow-wrap: anywhere;
}
.perm-summary {
  margin-bottom: 12px;
}
.perm-facts {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 6px 12px;
  margin: 0 0 12px;
  font-size: 13px;
  line-height: 1.5;
}
.perm-facts dt {
  color: var(--text-muted);
}
.perm-facts dd {
  margin: 0;
  color: var(--text-primary);
  overflow-wrap: anywhere;
}
.perm-details summary {
  width: fit-content;
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
}
.perm-details[open] summary {
  margin-bottom: 8px;
}
.perm-queue {
  margin: 0 0 12px;
  color: var(--text-muted);
  font-size: 12px;
}

.perm-stack {
  font-size: 10px;
  opacity: 0.6;
  max-height: 60px;
}

.perm-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
}

.perm-countdown-wrap {
  margin: 4px 0 14px;
}

.perm-countdown-row {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  font-size: 12px;
  color: var(--text-muted);
  margin-bottom: 7px;
}

.perm-risk-label {
  font-weight: 800;
  letter-spacing: 0.08em;
}

.perm-countdown-bar {
  width: 100%;
  height: 4px;
  overflow: hidden;
  border-radius: 999px;
  background: var(--border-light);
}

.perm-countdown-bar span {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: linear-gradient(90deg, var(--success), var(--warning));
  transition: width 1s linear;
}

.perm-card--high .perm-countdown-bar span {
  background: linear-gradient(90deg, var(--warning), var(--danger));
}

.perm-btn {
  padding: 8px 16px;
  border-radius: 10px;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition:
    opacity 0.15s,
    transform 0.1s;
  white-space: nowrap;
}

.perm-btn:active {
  transform: scale(0.97);
}

.perm-btn-outline,
.perm-btn-secondary {
  background: var(--bg-secondary);
  border: 1px solid var(--border);
  color: var(--text-primary);
}
.perm-btn-outline {
  margin-right: auto;
}

.perm-btn-outline:hover,
.perm-btn-secondary:hover {
  background: var(--bg-tertiary);
}

.perm-btn-filled {
  background: var(--msg-user-bg);
  border: 1px solid transparent;
  color: var(--msg-user-text, #fff);
}

.perm-card--medium .perm-btn-filled {
  background: var(--warning);
  color: #1e1f25;
}

.perm-card--high .perm-btn-filled {
  background: var(--danger);
  color: #fff;
}

.perm-btn-filled:hover {
  opacity: 0.85;
}

/* Slide-up transition */
.perm-slide-enter-active,
.perm-slide-leave-active {
  transition:
    transform 0.25s ease,
    opacity 0.25s ease;
}

.perm-slide-enter-from,
.perm-slide-leave-to {
  transform: translateY(20px);
  opacity: 0;
}

.perm-overlay--modal.perm-slide-enter-from,
.perm-overlay--modal.perm-slide-leave-to {
  transform: none;
}

@media (max-width: 720px) {
  .perm-overlay {
    left: 0;
    padding: 12px;
  }

  .perm-card--modal {
    max-width: 100%;
  }

  .perm-actions {
    flex-direction: column;
  }

  .perm-btn,
  .perm-btn-outline {
    width: 100%;
    margin-right: 0;
  }
}
</style>
