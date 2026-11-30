import { createPinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";
import { createMemoryHistory, createRouter, RouterView } from "vue-router";
import { beforeEach, expect, it, vi } from "vitest";
import { createBrowserOpenClawMock } from "@/browser-openclaw";
import { setLocale } from "@/i18n";
import { useChatStore } from "@/stores/chat";
import ChatView from "./ChatView.vue";
import TodosView from "./TodosView.vue";

beforeEach(() => {
  setLocale("en-US");
  window.openclaw = createBrowserOpenClawMock();
  vi.spyOn(window.openclaw.todos, "list").mockResolvedValue({
    items: [],
    now: new Date().toISOString(),
  });
});

it("keeps goal and existing drafts separate when chat navigation is interrupted during lazy loading", async () => {
  let finishLoading!: (component: typeof ChatView) => void;
  let loadingStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    loadingStarted = resolve;
  });
  const component = new Promise<typeof ChatView>((resolve) => {
    finishLoading = resolve;
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/todos/:agentId", component: TodosView },
      {
        path: "/chat/:agentId",
        name: "chat",
        component: () => {
          loadingStarted();
          return component;
        },
      },
    ],
  });
  const pinia = createPinia();
  const chat = useChatStore(pinia);
  chat.wsConnected = true;
  const previousKey = chat.sessionKey;
  const previousDraft = chat.getDraft();
  previousDraft.text = "Existing draft that must survive";
  await router.push("/todos/main");
  const wrapper = mount(RouterView, {
    attachTo: document.body,
    global: {
      plugins: [pinia, router],
      stubs: {
        ElDialog: { props: ["modelValue"], template: '<div v-if="modelValue"><slot /></div>' },
        ChatWelcome: true,
        ChatMessageList: true,
        ModelSetupDialog: true,
      },
    },
  });
  try {
    await flushPromises();
    await wrapper.get('[data-category="health"]').trigger("click");
    await wrapper.get(".todo-create-start").trigger("click");
    await started;
    const goalKey = chat.sessionKey;

    // Match the sidebar: switch the active session before the route finishes loading.
    await chat.switchSession(previousKey);
    const navigation = router.push({ name: "chat", params: { agentId: "main" } });
    finishLoading(ChatView);
    await navigation;
    await flushPromises();
    expect(wrapper.get("textarea").element.value).toBe("Existing draft that must survive");
    expect(previousDraft.text).toBe("Existing draft that must survive");

    await chat.switchSession(goalKey);
    await flushPromises();
    expect(wrapper.get("textarea").element.value).toContain("I'd like to create a health goal.");
    expect(chat.getDraft(previousKey).text).toBe("Existing draft that must survive");
  } finally {
    finishLoading(ChatView);
    wrapper.unmount();
  }
});
