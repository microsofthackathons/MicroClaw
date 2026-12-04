import { createPinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/i18n";
import { useAgentStore } from "@/stores/agents";
import { useChatStore } from "@/stores/chat";
import AgentMarketView from "./AgentMarketView.vue";

const { successMessage, errorMessage, confirmDialog } = vi.hoisted(() => ({
  successMessage: vi.fn(),
  errorMessage: vi.fn(),
  confirmDialog: vi.fn(),
}));

vi.mock("element-plus", () => ({
  ElMessage: {
    success: successMessage,
    error: errorMessage,
  },
  ElMessageBox: {
    confirm: confirmDialog,
  },
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe("AgentMarketView", () => {
  const agentsAdd = vi.fn();
  const agentsRemove = vi.fn();
  const agentsList = vi.fn();

  beforeEach(() => {
    setLocale("en-US");
    successMessage.mockReset();
    errorMessage.mockReset();
    confirmDialog.mockReset().mockResolvedValue("confirm");
    agentsAdd.mockReset();
    agentsRemove.mockReset();
    agentsList.mockReset();
    window.openclaw = {
      agents: {
        list: agentsList,
        add: agentsAdd,
        remove: agentsRemove,
      },
    } as unknown as typeof window.openclaw;
  });

  it("shows progress and confirms a successful agent addition", async () => {
    const addition = deferred<{
      agents: { id: string; name: string }[];
    }>();
    agentsAdd.mockReturnValueOnce(addition.promise);
    const wrapper = mount(AgentMarketView, {
      global: { plugins: [createPinia()] },
    });
    const addButton = wrapper.find(".agent-card-action");

    await addButton.trigger("click");

    expect(addButton.attributes("disabled")).toBeDefined();
    expect(addButton.attributes("aria-busy")).toBe("true");
    expect(addButton.text()).toBe("Adding...");

    addition.resolve({
      agents: [
        { id: "main", name: "Assistant" },
        { id: "master-archive", name: "Master Archive" },
      ],
    });
    await flushPromises();

    expect(agentsAdd).toHaveBeenCalledWith("master-archive");
    expect(successMessage).toHaveBeenCalledWith("Master Archive was added.");
    expect(wrapper.find(".agent-card-action").text()).toBe("Remove");
  });

  it("shows a coming-soon empty state on the Custom Agents tab", async () => {
    const wrapper = mount(AgentMarketView, {
      global: { plugins: [createPinia()] },
    });

    const tabs = wrapper.findAll(".agent-catalog-tab");
    expect(tabs.map((tab) => tab.text())).toEqual(["Agent Marketplace", "Custom Agents"]);
    await tabs[1].trigger("click");

    expect(wrapper.find(".custom-agent-empty").text()).toContain("No custom agents yet");
    expect(wrapper.find(".custom-agent-empty").text()).toContain(
      "Custom agent creation will be available in a future update.",
    );
    expect(wrapper.find("form").exists()).toBe(false);
  });

  it("removes an added agent, prevents duplicate clicks, and clears deleted agent chat state", async () => {
    const pinia = createPinia();
    agentsList.mockResolvedValueOnce({
      agents: [
        { id: "main", name: "Assistant" },
        { id: "master-archive", name: "Master Archive" },
      ],
    });
    const wrapper = mount(AgentMarketView, {
      global: { plugins: [pinia] },
    });
    const agentStore = useAgentStore(pinia);
    const chatStore = useChatStore(pinia);
    const forgetSpy = vi.spyOn(chatStore, "forgetDeletedAgent");
    await agentStore.fetchAgents();
    await flushPromises();

    const removal = deferred<{ agents: { id: string; name: string }[] }>();
    agentsRemove.mockReturnValueOnce(removal.promise);

    const removeButton = wrapper.find(".agent-card-action-danger");
    await removeButton.trigger("click");
    await flushPromises();
    expect(confirmDialog).toHaveBeenCalledOnce();
    expect(confirmDialog.mock.calls[0][0]).toContain("Workspace files will be kept");
    expect(removeButton.attributes("disabled")).toBeDefined();
    expect(removeButton.attributes("aria-busy")).toBe("true");

    await removeButton.trigger("click");
    expect(agentsRemove).toHaveBeenCalledTimes(1);

    removal.resolve({ agents: [{ id: "main", name: "Assistant" }] });
    await flushPromises();

    expect(agentsRemove).toHaveBeenCalledWith("master-archive");
    expect(forgetSpy).toHaveBeenCalledExactlyOnceWith("master-archive", "main");
    expect(successMessage).toHaveBeenCalledWith("Master Archive was removed.");
  });

  it("surfaces native deletion errors without forgetting the agent on failure", async () => {
    const pinia = createPinia();
    agentsList.mockResolvedValueOnce({
      agents: [
        { id: "main", name: "Assistant" },
        { id: "master-archive", name: "Master Archive" },
      ],
    });
    const wrapper = mount(AgentMarketView, {
      global: { plugins: [pinia] },
    });
    const agentStore = useAgentStore(pinia);
    const chatStore = useChatStore(pinia);
    const forgetSpy = vi.spyOn(chatStore, "forgetDeletedAgent");
    await agentStore.fetchAgents();
    await flushPromises();

    agentsRemove.mockRejectedValueOnce(new Error("Agent owns inherited credentials"));
    await wrapper.find(".agent-card-action-danger").trigger("click");
    await flushPromises();

    expect(forgetSpy).not.toHaveBeenCalled();
    expect(errorMessage).toHaveBeenCalledWith(
      "Could not confirm deletion: Agent owns inherited credentials",
    );
  });
});
