import { createPinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import { createBrowserOpenClawMock } from "@/browser-openclaw";
import { setLocale } from "@/i18n";
import PermissionDialog from "@/components/PermissionDialog.vue";
import { useSystemApprovals } from "./useSystemApprovals";
import type { SystemApproval, SystemApprovalSnapshot } from "../../../src/system-approvals/types";

const notify = vi.hoisted(() => vi.fn());
vi.mock("element-plus", () => ({ ElMessage: notify }));

const entry = (state: SystemApproval["state"] = "pending"): SystemApproval => ({
  id: "system-agent:one",
  reviewToken: "review-one",
  description: "创建账房先生 <script>alert(1)</script>",
  proposalHash: "a".repeat(64),
  agentId: "main",
  createdAtMs: 1_000,
  expiresAtMs: 61_000,
  state,
});
const snapshot = (
  revision: number,
  state: SystemApproval["state"] = "pending",
): SystemApprovalSnapshot => ({
  revision,
  connected: true,
  unavailable: false,
  requests: [entry(state)],
});
let listener: (snapshot: SystemApprovalSnapshot) => void;
const unsubscribe = vi.fn();
let wrapper: ReturnType<typeof mount>;
const Harness = defineComponent({
  props: { suspended: Boolean },
  setup(props) {
    const approvals = useSystemApprovals();
    return () =>
      h(PermissionDialog, {
        request: props.suspended ? null : approvals.request.value,
        responding: approvals.responding.value,
        onSystemRespond: approvals.respond,
        onSystemDismiss: approvals.dismiss,
        onSystemRefresh: approvals.refresh,
      });
  },
});
function render() {
  wrapper = mount(Harness, {
    global: {
      plugins: [createPinia()],
    },
  });
  return wrapper;
}
const button = (label: string) => wrapper.findAll("button").find((item) => item.text() === label)!;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  setLocale("zh-CN");
  window.openclaw = createBrowserOpenClawMock();
  unsubscribe.mockClear();
  notify.mockClear();
  window.openclaw.systemApprovals = {
    getSnapshot: vi.fn(async () => snapshot(1)),
    refresh: vi.fn(async () => snapshot(3)),
    respond: vi.fn(async () => undefined),
    dismiss: vi.fn(async () => undefined),
    onChanged: vi.fn((callback) => {
      listener = callback;
      return unsubscribe;
    }),
  };
});
afterEach(() => {
  wrapper?.unmount();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("System approvals through PermissionDialog", () => {
  it("shows a short typed summary and keeps the exact proposal in collapsed details", async () => {
    render();
    await flushPromises();
    listener({
      ...snapshot(2),
      requests: [
        {
          ...entry(),
          display: {
            contract: "microclaw.system-approval-display.v1",
            proposalHash: entry().proposalHash,
            operation: "create-agent",
            target: "Example",
            facts: [{ label: "role", value: "writer" }],
          },
        },
      ],
    });
    await flushPromises();
    expect(wrapper.get(".perm-title").text()).toBe("创建智能体「Example」");
    expect(wrapper.get(".perm-summary > .perm-body").text()).toBe(
      "新增一个智能体，并保存它的工作指令。",
    );
    expect(wrapper.get(".perm-facts").text()).toContain("写作助手");
    const details = wrapper.get("details");
    expect((details.element as HTMLDetailsElement).open).toBe(false);
    expect(details.get(".perm-proposal").text()).toBe(entry().description);
    expect(details.find("script").exists()).toBe(false);
    await button("允许此次变更").trigger("click");
    expect(window.openclaw.systemApprovals.respond).toHaveBeenCalledExactlyOnceWith({
      id: entry().id,
      reviewToken: entry().reviewToken,
      decision: "allow-once",
    });
  });
  it("renders the complete proposal as text and offers only once or deny", async () => {
    render();
    await flushPromises();
    expect(wrapper.text()).toContain(entry().description);
    expect(wrapper.find("script").exists()).toBe(false);
    expect(wrapper.findAll(".perm-actions button").map((item) => item.text())).toEqual([
      "拒绝",
      "允许此次变更",
    ]);
    await button("允许此次变更").trigger("click");
    expect(window.openclaw.systemApprovals.respond).toHaveBeenCalledExactlyOnceWith({
      id: entry().id,
      reviewToken: "review-one",
      decision: "allow-once",
    });
  });

  it("subscribes before loading and rejects an older initial snapshot", async () => {
    let resolve!: (value: SystemApprovalSnapshot) => void;
    window.openclaw.systemApprovals.getSnapshot = vi.fn(
      () =>
        new Promise<SystemApprovalSnapshot>((done) => {
          resolve = done;
        }),
    );
    render();
    listener(snapshot(5, "denied"));
    resolve(snapshot(1));
    await flushPromises();
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ message: "已拒绝此变更" }));
    expect(button("允许此次变更")).toBeUndefined();
  });

  it("disables immediate repeated clicks while the decision is in flight", async () => {
    window.openclaw.systemApprovals.respond = vi.fn(() => new Promise<void>(() => {}));
    render();
    await flushPromises();
    const allow = button("允许此次变更");
    await allow.trigger("click");
    await allow.trigger("click");
    expect(window.openclaw.systemApprovals.respond).toHaveBeenCalledTimes(1);
    expect(wrapper.get('[data-testid="system-approval"]').attributes("aria-busy")).toBe("true");
    expect(button("拒绝").attributes("disabled")).toBeDefined();
  });

  it("releases local submission state when IPC fails before any state event", async () => {
    window.openclaw.systemApprovals.respond = vi.fn(async () => {
      throw new Error("IPC failed");
    });
    render();
    await flushPromises();
    await button("允许此次变更").trigger("click");
    await flushPromises();
    expect(wrapper.get('[data-testid="system-approval"]').attributes("aria-busy")).toBe("false");
    expect(button("刷新状态").attributes("disabled")).toBeUndefined();
    expect(wrapper.text()).toContain("无法确认审批状态");
  });

  it("closes after approval but retains execution tracking and only refreshes the roster on application", async () => {
    const roster = vi.spyOn(window.openclaw.agents, "list").mockResolvedValue({ agents: [] });
    render();
    await flushPromises();
    listener(snapshot(2, "approved"));
    await flushPromises();
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    expect(notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("执行结果尚未确认"),
        type: "info",
      }),
    );
    expect(window.openclaw.systemApprovals.dismiss).not.toHaveBeenCalled();
    expect(roster).not.toHaveBeenCalled();
    listener(snapshot(3, "applied"));
    await flushPromises();
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    expect(notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: "变更已应用", type: "success" }),
    );
    expect(roster).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(window.openclaw.systemApprovals.dismiss).toHaveBeenCalledTimes(1);
    listener(snapshot(4, "applied"));
    await flushPromises();
    expect(roster).toHaveBeenCalledTimes(1);
  });

  it("lets the Gateway expire approvals without sending a synthesized deny", async () => {
    window.openclaw.systemApprovals.refresh = vi.fn(async () => snapshot(2, "expired"));
    render();
    await flushPromises();
    await vi.advanceTimersByTimeAsync(52_000);
    await flushPromises();
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("审批已过期") }),
    );
    expect(window.openclaw.systemApprovals.respond).not.toHaveBeenCalled();
    expect(window.openclaw.systemApprovals.refresh).toHaveBeenCalledTimes(1);
  });

  it("leaves command approvals in front and retains its own queue", async () => {
    render();
    await flushPromises();
    await wrapper.setProps({ suspended: true });
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    await wrapper.setProps({ suspended: false });
    expect(wrapper.text()).toContain(entry().description);
    expect(window.openclaw.systemApprovals.respond).not.toHaveBeenCalled();
  });

  it("unsubscribes on teardown and keeps uncertain results distinct from rejection", async () => {
    render();
    await flushPromises();
    listener({ ...snapshot(2, "unavailable"), unavailable: true });
    await flushPromises();
    expect(button("刷新状态")).toBeDefined();
    expect(wrapper.text()).not.toContain("已拒绝此变更");
    wrapper.unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("routes the close control to an exact deny and closes automatically after confirmation", async () => {
    render();
    await flushPromises();
    await wrapper.get(".perm-close").trigger("click");
    expect(window.openclaw.systemApprovals.respond).toHaveBeenCalledExactlyOnceWith({
      id: entry().id,
      reviewToken: entry().reviewToken,
      decision: "deny",
    });
    listener(snapshot(2, "denied"));
    await flushPromises();
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    expect(window.openclaw.systemApprovals.dismiss).toHaveBeenCalledExactlyOnceWith({
      id: entry().id,
      reviewToken: entry().reviewToken,
    });
    expect(window.openclaw.systemApprovals.respond).toHaveBeenCalledTimes(1);
  });

  it("shows execution failure without reopening the modal or declaring creation successful", async () => {
    const roster = vi.spyOn(window.openclaw.agents, "list").mockResolvedValue({ agents: [] });
    render();
    await flushPromises();
    listener(snapshot(2, "approved"));
    await flushPromises();
    listener(snapshot(3, "not-applied"));
    await flushPromises();
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    expect(notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: expect.stringContaining("未确认完成"), type: "warning" }),
    );
    expect(roster).not.toHaveBeenCalled();
    expect(window.openclaw.systemApprovals.dismiss).toHaveBeenCalledTimes(1);
  });

  it("moves straight to the next review while the preceding change is still executing", async () => {
    render();
    await flushPromises();
    listener({
      ...snapshot(2),
      requests: [entry("approved"), { ...entry(), id: "two", reviewToken: "review-two" }],
    });
    await flushPromises();
    expect(wrapper.getComponent(PermissionDialog).props("request")).toMatchObject({
      requestId: "two",
      system: { queued: 0 },
    });
    await button("允许此次变更").trigger("click");
    expect(window.openclaw.systemApprovals.respond).toHaveBeenCalledExactlyOnceWith({
      id: "two",
      reviewToken: "review-two",
      decision: "allow-once",
    });
  });

  it("retains an application event arriving before the decision reply", async () => {
    let acknowledge!: () => void;
    window.openclaw.systemApprovals.respond = vi.fn(
      () =>
        new Promise<void>((done) => {
          acknowledge = done;
        }),
    );
    render();
    await flushPromises();
    await button("允许此次变更").trigger("click");
    listener(snapshot(3, "applied"));
    await flushPromises();
    acknowledge();
    await flushPromises();
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ type: "success" }));
  });

  it("keeps an uncertain submission open without resending the decision", async () => {
    render();
    await flushPromises();
    listener(snapshot(2, "unavailable"));
    await flushPromises();
    expect(wrapper.find('[role="dialog"]').exists()).toBe(true);
    expect(button("刷新状态")).toBeDefined();
    expect(window.openclaw.systemApprovals.respond).not.toHaveBeenCalled();
    expect(window.openclaw.systemApprovals.dismiss).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("retries failed settlement cleanup without repeating the notification or reopening the modal", async () => {
    vi.mocked(window.openclaw.systemApprovals.dismiss).mockRejectedValueOnce(
      new Error("IPC failed"),
    );
    render();
    await flushPromises();
    listener(snapshot(2, "denied"));
    await flushPromises();
    listener(snapshot(3, "denied"));
    await flushPromises();
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    expect(window.openclaw.systemApprovals.dismiss).toHaveBeenCalledTimes(2);
    expect(window.openclaw.systemApprovals.respond).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("ignores a decision from a replaced review token", async () => {
    render();
    await flushPromises();
    listener({ ...snapshot(2), requests: [{ ...entry(), reviewToken: "replacement" }] });
    await flushPromises();
    wrapper.getComponent(PermissionDialog).vm.$emit("systemRespond", {
      id: entry().id,
      reviewToken: "review-one",
      decision: "allow-once",
    });
    expect(window.openclaw.systemApprovals.respond).not.toHaveBeenCalled();
  });
});
