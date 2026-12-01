import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale, t } from "@/i18n";
import SidePanel from "./SidePanel.vue";
import type { Session } from "@/stores/sessions";
import { isMainSessionKey } from "../../../src/main-session-key";

const mocks = vi.hoisted(() => ({
  getStats: vi.fn(),
  push: vi.fn(),
  replace: vi.fn(),
  confirm: vi.fn(),
  error: vi.fn(),
  success: vi.fn(),
  route: { name: "chat", path: "/chat/main" },
  gateway: { ready: true, status: "running", refreshWeixinStatus: vi.fn() },
  chat: {
    wsConnected: true,
    messages: [],
    sessionKey: "test-session",
    currentSessionAgentId: "main",
    sessionTitleRefreshRevision: 0,
    mainSessionKey: "agent:main:main",
    isMainSession: vi.fn(),
    resetSession: vi.fn(),
    deleteSession: vi.fn(),
    switchSession: vi.fn(),
    switchAgentSession: vi.fn(),
    forgetDeletedAgent: vi.fn(),
  },
  sessions: {
    sessions: [] as Session[],
    setGatewayTitles: vi.fn(),
    getDisplayTitle: vi.fn((session: Session) => session.title),
  },
  listSessionTitles: vi.fn(),
  agents: {
    currentAgentId: "main",
    agents: [{ id: "main", name: "MicroClaw", avatar: "" }],
    selectAgent: vi.fn(),
    canDeleteAgent: vi.fn(),
    deleteAgent: vi.fn(),
  },
}));

vi.mock("vue-router", () => ({
  useRouter: () => ({ push: mocks.push, replace: mocks.replace }),
  useRoute: () => mocks.route,
}));
vi.mock("@/stores/gateway", () => ({ useGatewayStore: () => mocks.gateway }));
vi.mock("@/stores/chat", () => ({ useChatStore: () => mocks.chat }));
vi.mock("@/stores/sessions", () => ({ useSessionStore: () => mocks.sessions }));
vi.mock("@/stores/agents", () => ({ useAgentStore: () => mocks.agents }));
vi.mock("element-plus", () => ({
  ElMessageBox: { confirm: mocks.confirm },
  ElMessage: { error: mocks.error, success: mocks.success },
}));

const wrappers: Array<ReturnType<typeof mount>> = [];
const storage = new Map<string, string>();

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.route.name = "chat";
  mocks.route.path = "/chat/main";
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
    clear: () => storage.clear(),
  });
  mocks.sessions.sessions = [];
  mocks.chat.mainSessionKey = "agent:main:main";
  mocks.chat.isMainSession.mockImplementation((key: string) =>
    isMainSessionKey(key, mocks.chat.mainSessionKey),
  );
  mocks.chat.resetSession.mockResolvedValue(undefined);
  mocks.chat.deleteSession.mockResolvedValue(undefined);
  mocks.listSessionTitles.mockResolvedValue({ titles: {} });
  mocks.agents.currentAgentId = "main";
  mocks.agents.agents = [{ id: "main", name: "MicroClaw", avatar: "" }];
  mocks.agents.selectAgent.mockImplementation((agentId: string) => {
    mocks.agents.currentAgentId = agentId;
  });
  mocks.gateway.ready = true;
  mocks.confirm.mockReset().mockResolvedValue("confirm");
  mocks.agents.canDeleteAgent.mockImplementation(
    (id: string) => id !== "main" && mocks.agents.agents.length > 1,
  );
  mocks.agents.deleteAgent.mockReset().mockImplementation(async (id: string) => {
    mocks.agents.agents = mocks.agents.agents.filter((agent) => agent.id !== id);
    if (mocks.agents.currentAgentId === id) mocks.agents.currentAgentId = "main";
  });
  localStorage.clear();
  setLocale("en-US");
  vi.stubGlobal("openclaw", {
    usage: { getStats: mocks.getStats },
    chat: { listSessionTitles: mocks.listSessionTitles },
  });
});

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount());
  localStorage.clear();
  setLocale("en-US");
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function mountPanel() {
  const wrapper = mount(SidePanel, {
    global: {
      stubs: {
        teleport: true,
        WeixinConnectionShortcut: {
          name: "WeixinConnectionShortcut",
          template: '<button data-testid="weixin-shortcut" />',
        },
      },
    },
  });
  wrappers.push(wrapper);
  await flushPromises();
  return wrapper;
}

describe("SidePanel footer actions", () => {
  it.each(["en-US", "zh-CN"] as const)(
    "shows icon-only settings and phone shortcuts in the footer in %s",
    async (locale) => {
      setLocale(locale);
      const wrapper = await mountPanel();
      expect(
        wrapper.get(".sp-footer").findComponent({ name: "WeixinConnectionShortcut" }).exists(),
      ).toBe(true);
      const settings = wrapper.get('.sp-footer [data-testid="settings-shortcut"]');
      expect(settings.attributes("title")).toBe(t("sidebar.settings"));
      expect(settings.attributes("aria-label")).toBe(t("sidebar.settings"));
      expect(settings.attributes("aria-current")).toBeUndefined();
      expect(settings.text()).toBe("");
      expect(settings.get("svg").attributes("aria-hidden")).toBe("true");
      expect(settings.get("svg").attributes("width")).toBe("16");
      expect(settings.get("svg").attributes("height")).toBe("16");
      expect(wrapper.find('.sp-nav [data-testid="settings-shortcut"]').exists()).toBe(false);
      expect(wrapper.get(".sp-footer").text()).toBe("");
      expect(wrapper.find(".sp-usage-snapshot").exists()).toBe(false);
      expect(wrapper.text()).not.toContain(t("sidebar.usageSnapshotTitle"));
      expect(wrapper.text()).not.toContain("Tokens");
    },
  );

  it("does not fetch usage or start its former background polling", async () => {
    localStorage.setItem(
      "microclaw:usageSnapshot",
      JSON.stringify({ totalTokens: 123, updatedAt: Date.now() }),
    );
    const wrapper = await mountPanel();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(mocks.getStats).not.toHaveBeenCalled();
    expect(mocks.gateway.refreshWeixinStatus).not.toHaveBeenCalled();
    expect(wrapper.find(".sp-usage-card").exists()).toBe(false);
  });

  it("keeps chat creation and settings navigation available", async () => {
    const wrapper = await mountPanel();
    await wrapper.get(".sp-create-btn").trigger("click");
    expect(mocks.push).toHaveBeenLastCalledWith("/chat/main");
    await wrapper.get('[data-testid="settings-shortcut"]').trigger("click");
    expect(mocks.push).toHaveBeenLastCalledWith("/settings");
  });

  it("navigates between agents without requesting a draft clear or a fresh session", async () => {
    mocks.agents.agents.push({ id: "writer", name: "Writer", avatar: "" });
    const clearDraft = vi.fn();
    window.addEventListener("microclaw:clear-compose", clearDraft);
    try {
      const wrapper = await mountPanel();
      await wrapper.get(".sp-brand-inner").trigger("click");
      await wrapper.findAll(".sp-agent-avatar-item")[1].trigger("click");
      expect(mocks.chat.switchAgentSession).toHaveBeenLastCalledWith("writer");
      expect(mocks.push).toHaveBeenLastCalledWith("/chat/writer");
      await wrapper.get(".sp-brand-inner").trigger("click");
      await wrapper.findAll(".sp-agent-avatar-item")[0].trigger("click");
      expect(mocks.chat.switchAgentSession).toHaveBeenLastCalledWith("main");
      expect(clearDraft).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("microclaw:clear-compose", clearDraft);
    }
  });

  it.each(["/settings", "/settings/security"])(
    "marks the settings icon as current on %s",
    async (path) => {
      mocks.route.path = path;
      const wrapper = await mountPanel();
      const settings = wrapper.get('[data-testid="settings-shortcut"]');
      expect(settings.classes()).toContain("active");
      expect(settings.attributes("aria-current")).toBe("page");
    },
  );
});

describe("SidePanel agent deletion", () => {
  async function openAgents() {
    mocks.agents.agents.push({ id: "bookkeeper", name: "账房先生", avatar: "" });
    const wrapper = await mountPanel();
    await wrapper.get(".sp-brand-inner").trigger("click");
    return wrapper;
  }

  it("shows a separate accessible delete button only for removable agents", async () => {
    const wrapper = await openAgents();
    expect(wrapper.findAll(".sp-agent-delete")).toHaveLength(1);
    const button = wrapper.get(".sp-agent-delete");
    expect(button.element.tagName).toBe("BUTTON");
    expect(button.attributes("aria-label")).toBe("Delete 账房先生");
    expect(button.element.closest(".sp-agent-avatar-item")).toBeNull();
    await button.trigger("click");
    await flushPromises();
    expect(mocks.confirm.mock.calls[0][0]).toContain("bookkeeper");
    expect(mocks.confirm.mock.calls[0][0]).toContain("Workspace files will be kept");
    expect(mocks.agents.deleteAgent).toHaveBeenCalledExactlyOnceWith("bookkeeper");
    expect(mocks.agents.selectAgent).not.toHaveBeenCalled();
    expect(mocks.chat.switchAgentSession).not.toHaveBeenCalled();
    expect(mocks.push).not.toHaveBeenCalled();
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it("does nothing when confirmation is cancelled", async () => {
    mocks.confirm.mockRejectedValueOnce("cancel");
    const wrapper = await openAgents();
    await wrapper.get(".sp-agent-delete").trigger("click");
    await flushPromises();
    expect(mocks.agents.deleteAgent).not.toHaveBeenCalled();
    expect(mocks.chat.forgetDeletedAgent).not.toHaveBeenCalled();
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it.each(["chat", "todos"])(
    "replaces the deleted agent's %s route only after success",
    async (page) => {
      mocks.route.name = page;
      mocks.route.path = `/${page}/bookkeeper`;
      mocks.agents.currentAgentId = "bookkeeper";
      const wrapper = await openAgents();
      await wrapper.get(".sp-agent-delete").trigger("click");
      await flushPromises();
      expect(mocks.chat.forgetDeletedAgent).toHaveBeenCalledExactlyOnceWith("bookkeeper", "main");
      expect(mocks.replace).toHaveBeenCalledExactlyOnceWith(`/${page}/main`);
      expect(mocks.success).toHaveBeenCalledOnce();
    },
  );

  it("keeps local history and the current page when deletion fails", async () => {
    mocks.agents.deleteAgent.mockRejectedValueOnce(new Error("Shared credentials"));
    const wrapper = await openAgents();
    await wrapper.get(".sp-agent-delete").trigger("click");
    await flushPromises();
    expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining("Shared credentials"));
    expect(mocks.chat.forgetDeletedAgent).not.toHaveBeenCalled();
    expect(mocks.replace).not.toHaveBeenCalled();
    expect(mocks.success).not.toHaveBeenCalled();
    expect(wrapper.get(".sp-agent-delete").attributes("disabled")).toBeUndefined();
  });

  it("prevents repeated requests while awaiting confirmation or deletion", async () => {
    let confirm!: (value: string) => void;
    mocks.confirm.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          confirm = resolve;
        }),
    );
    let finish!: () => void;
    mocks.agents.deleteAgent.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const wrapper = await openAgents();
    await wrapper.get(".sp-agent-delete").trigger("click");
    await wrapper.get(".sp-agent-delete").trigger("click");
    expect(mocks.confirm).toHaveBeenCalledOnce();
    confirm("confirm");
    await flushPromises();
    await wrapper.get(".sp-agent-delete").trigger("click");
    expect(mocks.agents.deleteAgent).toHaveBeenCalledOnce();
    expect(wrapper.get(".sp-agent-delete").attributes("aria-busy")).toBe("true");
    finish();
    await flushPromises();
  });

  it("disables deletion when the Gateway is unavailable", async () => {
    mocks.gateway.ready = false;
    const wrapper = await openAgents();
    expect(wrapper.get(".sp-agent-delete").attributes("disabled")).toBeDefined();
    await wrapper.get(".sp-agent-delete").trigger("click");
    expect(mocks.confirm).not.toHaveBeenCalled();
  });
});

describe("SidePanel session actions", () => {
  function addSession(key: string, agentId = "main") {
    mocks.sessions.sessions.push({
      key,
      agentId,
      title: "Existing conversation",
      preview: "hello",
      createdAt: 1,
      updatedAt: 1,
    });
    mocks.agents.currentAgentId = agentId;
    mocks.agents.agents = [{ id: agentId, name: agentId, avatar: "" }];
  }

  it.each(["main", "writer"])("offers Reset for the %s agent's main session", async (agentId) => {
    addSession(`agent:${agentId}:main`, agentId);
    const wrapper = await mountPanel();
    const action = wrapper.get(".sp-chat-item-reset");

    expect(action.attributes("title")).toBe("Reset");
    expect(action.attributes("aria-label")).toBe("Reset");
    expect(action.findComponent({ name: "IconReset" }).exists()).toBe(true);
    expect(wrapper.find(".sp-chat-item-delete").exists()).toBe(false);
    await action.trigger("click");

    expect(mocks.chat.resetSession).toHaveBeenCalledExactlyOnceWith(`agent:${agentId}:main`);
    expect(mocks.chat.deleteSession).not.toHaveBeenCalled();
    expect(mocks.chat.switchSession).not.toHaveBeenCalled();
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it("keeps Delete for ordinary sessions", async () => {
    addSession("agent:main:session-123");
    const wrapper = await mountPanel();
    const action = wrapper.get(".sp-chat-item-delete");

    expect(action.attributes("title")).toBe("Delete");
    expect(action.findComponent({ name: "IconClose" }).exists()).toBe(true);
    expect(wrapper.find(".sp-chat-item-reset").exists()).toBe(false);
    await action.trigger("click");

    expect(mocks.chat.deleteSession).toHaveBeenCalledExactlyOnceWith("agent:main:session-123");
    expect(mocks.chat.resetSession).not.toHaveBeenCalled();
    expect(mocks.chat.switchSession).not.toHaveBeenCalled();
  });

  it("also shows the requested Reset tooltip in Chinese", async () => {
    setLocale("zh-CN");
    addSession("agent:main:main");
    const wrapper = await mountPanel();
    expect(wrapper.get(".sp-chat-item-reset").attributes("title")).toBe("Reset");
  });
});
