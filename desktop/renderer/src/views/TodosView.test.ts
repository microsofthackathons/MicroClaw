import { mount, flushPromises } from "@vue/test-utils";
import { reactive } from "vue";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/i18n";
import TodosView from "./TodosView.vue";
import type { TodoItem } from "../../../src/todos/types";

const context = vi.hoisted(() => ({
  route: { params: { agentId: "main" } },
  agents: {
    currentAgentId: "main",
    agents: [] as Array<{ id: string; name: string }>,
    selectAgent: vi.fn(),
  },
  chat: { newSession: vi.fn(), getDraft: vi.fn() },
  goalDraft: { text: "" },
  push: vi.fn(),
}));
vi.mock("vue-router", () => ({
  useRoute: () => context.route,
  useRouter: () => ({ push: context.push }),
}));
vi.mock("@/stores/agents", () => ({ useAgentStore: () => context.agents }));
vi.mock("@/stores/chat", () => ({ useChatStore: () => context.chat }));
vi.mock("element-plus", () => ({
  ElDialog: {
    props: ["modelValue", "title"],
    emits: ["update:modelValue"],
    template:
      '<div v-if="modelValue" role="dialog" :aria-label="title"><slot name="header" title-id="dialog-title" :close="() => $emit(\'update:modelValue\', false)" /><slot /></div>',
  },
  ElDropdown: { template: '<div><slot /><slot name="dropdown" /></div>' },
  ElDropdownMenu: { template: "<div><slot /></div>" },
  ElDropdownItem: { template: '<button type="button"><slot /></button>' },
}));
const item: TodoItem = {
  id: "task-1",
  agentId: "main",
  text: "Submit expenses",
  done: false,
  revision: 3,
  createdAt: "2026-11-30T00:00:00Z",
  updatedAt: "2026-11-30T00:00:00Z",
  reminder: null,
};
describe("TodosView", () => {
  const list = vi.fn();
  const add = vi.fn();
  const update = vi.fn();
  const remove = vi.fn();
  beforeEach(() => {
    setLocale("en-US");
    vi.clearAllMocks();
    context.goalDraft = { text: "" };
    context.chat.getDraft.mockReturnValue(context.goalDraft);
    context.route = reactive({ params: { agentId: "main" } });
    context.agents = reactive({
      currentAgentId: "main",
      agents: [
        { id: "main", name: "Assistant" },
        { id: "specialist", name: "Specialist" },
      ],
      selectAgent: vi.fn(),
    });
    list.mockResolvedValue({ items: [structuredClone(item)], now: "2026-11-30T00:00:00Z" });
    add.mockResolvedValue({ item });
    update.mockResolvedValue({ item });
    remove.mockResolvedValue({ deleted: item.id });
    window.openclaw = {
      todos: { list, add, update, delete: remove },
    } as unknown as typeof window.openclaw;
  });
  it.each([
    ["health", "Create a health goal"],
    ["relationships", "Create a relationship goal"],
    ["finance", "Create a finance goal"],
    ["career", "Create a career goal"],
    ["interests", "Create a personal interest goal"],
    ["productivity", "Create a productivity goal"],
    ["other", "Create a goal"],
  ])("introduces the %s category before starting a conversation", async (category, title) => {
    const wrapper = mount(TodosView);
    await flushPromises();
    await wrapper.get(`[data-category="${category}"]`).trigger("click");
    const dialog = wrapper.get(".todo-create-dialog");
    expect(dialog.attributes("aria-label")).toBe(title);
    expect(dialog.text()).toContain("First, we'll refine the goal together in chat.");
    expect(dialog.find("textarea").exists()).toBe(false);
    expect(context.chat.newSession).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
    await dialog.get(".todo-create-close").trigger("click");
    expect(wrapper.find(".todo-create-dialog").exists()).toBe(false);
    expect(context.push).not.toHaveBeenCalled();
    wrapper.unmount();
  });
  it("starts a separate chat for the selected agent with a localized goal draft", async () => {
    setLocale("zh-CN");
    context.route.params.agentId = "specialist";
    const wrapper = mount(TodosView);
    await flushPromises();
    await wrapper.get('[data-category="health"]').trigger("click");
    expect(wrapper.get(".todo-create-header h2").text()).toBe("创建健康目标");
    expect(wrapper.get(".todo-create-start").text()).toBe("开始吧");
    await wrapper.get(".todo-create-start").trigger("click");
    expect(context.chat.newSession).toHaveBeenCalledExactlyOnceWith("specialist");
    expect(context.goalDraft.text).toContain("我想创建一个健康目标");
    expect(context.goalDraft.text).toContain("等我们确认后，再把目标添加到目标列表");
    expect(context.push).toHaveBeenCalledWith({ name: "chat", params: { agentId: "specialist" } });
    expect(wrapper.find(".todo-create-dialog").exists()).toBe(false);
    expect(add).not.toHaveBeenCalled();
    wrapper.unmount();
  });
  it("keeps the other category open-ended and dismisses the intro on agent changes", async () => {
    const wrapper = mount(TodosView);
    await flushPromises();
    await wrapper.get('[data-category="health"]').trigger("click");
    context.route.params.agentId = "specialist";
    await flushPromises();
    expect(wrapper.find(".todo-create-dialog").exists()).toBe(false);
    await wrapper.get('[data-category="other"]').trigger("click");
    await wrapper.get(".todo-create-start").trigger("click");
    expect(context.goalDraft.text).toContain("I'd like to create a goal.");
    expect(context.goalDraft.text).not.toContain("health");
    wrapper.unmount();
  });
  it("keeps the empty message stable during background polling", async () => {
    vi.useFakeTimers();
    const visible = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    let finishRefresh!: (value: unknown) => void;
    list.mockResolvedValueOnce({ items: [] }).mockReturnValueOnce(
      new Promise((resolve) => {
        finishRefresh = resolve;
      }),
    );
    const wrapper = mount(TodosView);
    try {
      await flushPromises();
      const message = wrapper.find(".todos-empty").element;
      expect(message.textContent).toBe("No goals being tracked yet.");
      await vi.advanceTimersByTimeAsync(5000);
      expect(list).toHaveBeenCalledTimes(2);
      expect(wrapper.find(".todos-empty").text()).toBe("No goals being tracked yet.");
      expect(wrapper.find(".todos-empty").element).toBe(message);
      finishRefresh({ items: [] });
      await flushPromises();
      expect(wrapper.find(".todos-empty").element).toBe(message);
    } finally {
      wrapper.unmount();
      visible.mockRestore();
      vi.useRealTimers();
    }
  });
  it("records a todo without inventing a reminder and refreshes after the write", async () => {
    const wrapper = mount(TodosView);
    await flushPromises();
    expect(wrapper.find(".todo-compose").exists()).toBe(false);
    await wrapper.find(".todo-create-manually").trigger("click");
    await wrapper.find(".todo-compose textarea").setValue("Buy paper");
    await wrapper.find(".todo-compose").trigger("submit");
    await flushPromises();
    expect(add).toHaveBeenCalledWith({
      agentId: "main",
      requestId: expect.any(String),
      text: "Buy paper",
      remindAt: null,
    });
    expect(list.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(wrapper.find(".todo-compose").exists()).toBe(false);
    wrapper.unmount();
  });
  it("completes the correct agent's todo with the observed revision", async () => {
    const wrapper = mount(TodosView);
    await flushPromises();
    await wrapper.find('.todo-row input[type="checkbox"]').setValue(true);
    await flushPromises();
    expect(update).toHaveBeenCalledWith({
      agentId: "main",
      requestId: expect.any(String),
      id: "task-1",
      revision: 3,
      done: true,
    });
    wrapper.unmount();
  });
  it("reuses the add request identity after an uncertain response", async () => {
    add.mockRejectedValueOnce(new Error("Response lost")).mockResolvedValueOnce({ item });
    const wrapper = mount(TodosView);
    await flushPromises();
    await wrapper.find(".todo-create-manually").trigger("click");
    await wrapper.find(".todo-compose textarea").setValue("Do not duplicate");
    await wrapper.find(".todo-compose").trigger("submit");
    await flushPromises();
    await wrapper.find(".todo-compose").trigger("submit");
    await flushPromises();
    expect(add.mock.calls[0][0].requestId).toBe(add.mock.calls[1][0].requestId);
    wrapper.unmount();
  });
  it("does not move or rearm an existing phone reminder when only editing text", async () => {
    list.mockResolvedValue({
      items: [
        {
          ...item,
          reminder: {
            id: "reminder",
            at: "2026-01-01T09:00:00Z",
            status: "sent",
            route: { channel: "openclaw-weixin", accountId: "a", to: "owner" },
          },
        },
      ],
    });
    const wrapper = mount(TodosView);
    await flushPromises();
    await wrapper.find(".todo-content").trigger("click");
    expect(wrapper.find('[role="dialog"]').text()).toContain("WeChat");
    await wrapper.find(".todo-edit textarea").setValue("Updated text");
    await wrapper.find(".todo-edit").trigger("submit");
    await flushPromises();
    expect(update).toHaveBeenCalledWith({
      agentId: "main",
      requestId: expect.any(String),
      id: "task-1",
      revision: 3,
      text: "Updated text",
    });
    wrapper.unmount();
  });
  it("ignores a delayed response after switching to another agent", async () => {
    let resolve!: (value: unknown) => void;
    list
      .mockReturnValueOnce(
        new Promise((r) => {
          resolve = r;
        }),
      )
      .mockResolvedValue({
        items: [{ ...item, id: "other", agentId: "specialist", text: "Specialist todo" }],
      });
    const wrapper = mount(TodosView);
    context.route.params.agentId = "specialist";
    await flushPromises();
    resolve({ items: [item] });
    await flushPromises();
    expect(wrapper.text()).toContain("Specialist todo");
    expect(wrapper.text()).not.toContain("Submit expenses");
    wrapper.unmount();
  });
  it("preserves a rejected add's draft and does not claim completion on stale-write errors", async () => {
    add.mockRejectedValue(new Error("Gateway disconnected"));
    update.mockRejectedValue(new Error("Todo changed. List again."));
    const wrapper = mount(TodosView);
    await flushPromises();
    await wrapper.find(".todo-create-manually").trigger("click");
    await wrapper.find(".todo-compose textarea").setValue("Keep this draft");
    await wrapper.find(".todo-compose").trigger("submit");
    await flushPromises();
    expect((wrapper.find(".todo-compose textarea").element as HTMLTextAreaElement).value).toBe(
      "Keep this draft",
    );
    await wrapper.find(".todo-editor-actions button").trigger("click");
    await wrapper.find('.todo-row input[type="checkbox"]').setValue(true);
    await flushPromises();
    expect(wrapper.find('[role="alert"]').text()).toContain("Todo changed");
    expect(wrapper.find(".todo-label").classes()).not.toContain("done");
    expect(
      (wrapper.find('.todo-row input[type="checkbox"]').element as HTMLInputElement).checked,
    ).toBe(false);
    wrapper.unmount();
  });
});
