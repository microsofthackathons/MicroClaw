import { computed, onMounted, onUnmounted, ref } from "vue";
import { ElMessage } from "element-plus";
import { t } from "@/i18n";
import { useAgentStore } from "@/stores/agents";
import type { PermissionDialogRequest } from "@/permission-dialog-types";
import { systemApprovalSummary } from "@/approval-summary";
import type {
  SystemApprovalResponse,
  SystemApprovalSnapshot,
  SystemApproval,
} from "../../../src/system-approvals/types";

const needsReview = (entry: SystemApproval) =>
  ["pending", "submitting", "unavailable"].includes(entry.state);

/** Approval decisions close the review surface; execution is tracked independently. */
export function useSystemApprovals() {
  const agents = useAgentStore();
  const snapshot = ref<SystemApprovalSnapshot>({
    revision: -1,
    connected: false,
    unavailable: false,
    requests: [],
  });
  const failed = ref(false);
  const refreshing = ref(false);
  const submittingToken = ref<string | null>(null);
  const notified = new Set<string>();
  const cleaning = new Set<string>();
  const cleaned = new Set<string>();
  let unsubscribe: (() => void) | undefined;
  let alive = true;
  const reviews = computed(() => snapshot.value.requests.filter(needsReview));
  const current = computed(() => reviews.value[0]);
  const responding = computed(
    () =>
      current.value?.state === "submitting" ||
      (current.value !== undefined && submittingToken.value === current.value.reviewToken),
  );
  const unavailable = computed(() => snapshot.value.connected && snapshot.value.unavailable);
  const request = computed<PermissionDialogRequest | null>(() => {
    const entry = current.value;
    if (!entry) return null;
    return {
      requestId: entry.id,
      type: "system-approval",
      command: entry.description,
      summary: systemApprovalSummary(entry.display),
      expiresAtUnixMs: entry.expiresAtMs,
      allowedDecisions: ["deny", "allow-once"],
      system: {
        reviewToken: entry.reviewToken,
        state: entry.state,
        createdAtMs: entry.createdAtMs,
        agentName: agents.agents.find((agent) => agent.id === entry.agentId)?.name ?? entry.agentId,
        queued: reviews.value.length - 1,
        connected: snapshot.value.connected,
        error: failed.value || snapshot.value.unavailable,
        refreshing: refreshing.value,
      },
    };
  });

  function receive(next: SystemApprovalSnapshot) {
    if (!alive || next.revision <= snapshot.value.revision) return;
    if (next.requests.find(needsReview)?.reviewToken !== current.value?.reviewToken)
      failed.value = false;
    snapshot.value = next;
    for (const entry of next.requests) {
      if (needsReview(entry)) continue;
      const key = `${entry.id}:${entry.state}`;
      if (!notified.has(key)) {
        notified.add(key);
        const type =
          entry.state === "applied"
            ? "success"
            : entry.state === "not-applied" || entry.state === "expired"
              ? "warning"
              : "info";
        ElMessage({ message: t(`systemApproval.${entry.state}`), type, showClose: true });
        if (entry.state === "applied") void agents.fetchAgents();
      }
      // An accepted decision must remain subscribed to its eventual execution result.
      if (entry.state !== "approved") void clearSettled(entry);
    }
  }

  async function clearSettled(entry: SystemApproval) {
    if (cleaning.has(entry.reviewToken) || cleaned.has(entry.reviewToken)) return;
    cleaning.add(entry.reviewToken);
    try {
      await window.openclaw.systemApprovals.dismiss({
        id: entry.id,
        reviewToken: entry.reviewToken,
      });
      cleaned.add(entry.reviewToken);
    } catch {
      // A stale token or unavailable IPC cannot reopen a settled approval.
      // A later snapshot may retry cleanup, never the decision itself.
    } finally {
      cleaning.delete(entry.reviewToken);
    }
  }

  async function refresh() {
    if (refreshing.value) return;
    refreshing.value = true;
    try {
      receive(await window.openclaw.systemApprovals.refresh());
      failed.value = false;
    } catch {
      failed.value = true;
    } finally {
      refreshing.value = false;
    }
  }

  async function respond(input: SystemApprovalResponse) {
    const entry = current.value;
    if (
      !entry ||
      entry.id !== input.id ||
      entry.reviewToken !== input.reviewToken ||
      !snapshot.value.connected ||
      entry.state !== "pending" ||
      entry.expiresAtMs <= Date.now() ||
      responding.value ||
      !["deny", "allow-once"].includes(input.decision)
    )
      return;
    submittingToken.value = entry.reviewToken;
    failed.value = false;
    try {
      await window.openclaw.systemApprovals.respond(input);
    } catch {
      if (alive && current.value?.reviewToken === entry.reviewToken) failed.value = true;
    } finally {
      if (submittingToken.value === entry.reviewToken) submittingToken.value = null;
      if (alive) {
        try {
          receive(await window.openclaw.systemApprovals.getSnapshot());
        } catch {
          failed.value = true;
        }
      }
    }
  }

  async function dismiss(input: { id: string; reviewToken: string }) {
    const entry = current.value;
    if (
      !entry ||
      entry.id !== input.id ||
      entry.reviewToken !== input.reviewToken ||
      ["pending", "submitting"].includes(entry.state) ||
      responding.value
    )
      return;
    try {
      await window.openclaw.systemApprovals.dismiss(input);
    } catch {
      failed.value = true;
    }
  }

  onMounted(async () => {
    const api = window.openclaw.systemApprovals;
    if (!api) return;
    unsubscribe = api.onChanged(receive);
    try {
      receive(await api.getSnapshot());
    } catch {
      failed.value = true;
    }
  });
  onUnmounted(() => {
    alive = false;
    unsubscribe?.();
  });
  return { request, responding, unavailable, refreshing, respond, refresh, dismiss };
}
