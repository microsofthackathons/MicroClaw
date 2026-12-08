import { DOMWrapper, mount, flushPromises } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBrowserOpenClawMock } from "@/browser-openclaw";
import { setLocale } from "@/i18n";
import type { LocalModelOperation } from "../../../src/local-model-types";
import { LOCAL_MODEL_PRESETS } from "../../../src/local-model-catalog";
import LocalModelDownloadDialog from "./LocalModelDownloadDialog.vue";

const modelRef = LOCAL_MODEL_PRESETS[0].modelRef;
let listener: (operation: LocalModelOperation) => void;
let active: LocalModelOperation;
const wrappers: Array<ReturnType<typeof mount>> = [];
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
beforeEach(() => {
  setLocale("en-US");
  active = {
    id: "download-4b",
    kind: "prepare",
    phase: "step",
    agentId: "main",
    modelRef,
    busy: true,
    cancellationPending: false,
    step: { id: "consent", type: "confirm", initialValue: false },
    download: {
      modelRef,
      modelName: "Qwen3.5 4B",
      modelBytes: 2740937888,
      embeddingBytes: 328577056,
      runtimeDiskBytes: 2 * 1024 ** 3,
      backend: "cpu",
      runtimeNote: "",
    },
  };
  const api = createBrowserOpenClawMock();
  api.model.local.getCapabilities = vi.fn().mockResolvedValue({
    ok: true,
    value: {
      supported: true,
      mutable: true,
      blockers: [],
      gatewayVersion: "2026.9.3",
      plugin: { installed: true, enabled: true, version: "2026.9.3", canInstall: false },
    },
  });
  api.model.local.getSnapshot = vi.fn().mockResolvedValue({
    ok: true,
    value: {
      models: [],
      catalog: LOCAL_MODEL_PRESETS.map((model) => ({
        ...model,
        configured: false,
        fileStatus: "not-downloaded",
      })),
    },
  });
  api.model.local.getOperation = vi.fn().mockResolvedValue({ ok: true, value: null });
  api.model.local.onEvent = vi.fn((callback) => {
    listener = callback;
    return () => {};
  });
  api.model.local.prepare = vi.fn().mockImplementation(async () => ({
    ok: true,
    value: { ...active, phase: "starting", step: undefined, download: undefined },
  }));
  api.model.local.answer = vi
    .fn()
    .mockResolvedValue({ ok: true, value: { ...active, phase: "starting", step: undefined } });
  api.model.local.cancel = vi
    .fn()
    .mockResolvedValue({ ok: true, value: { ...active, phase: "cancelled", busy: false } });
  api.model.local.activate = vi.fn();
  api.model.session.select = vi.fn(async ({ sessionKey, modelRef }) => ({
    sessionKey,
    modelRef,
    overridden: true,
  }));
  api.model.testConnection = vi.fn();
  api.config.write = vi.fn();
  window.openclaw = api;
});
afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
});
async function open(sessionKey: string | null = "agent:main:one", selectedModelRef = modelRef) {
  const wrapper = mount(LocalModelDownloadDialog, {
    props: {
      modelRef: selectedModelRef,
      sessionKey: sessionKey ?? undefined,
      streaming: false,
      downloadRequested: true,
    },
    global: { stubs: { teleport: true } },
  });
  wrappers.push(wrapper);
  await flushPromises();
  return wrapper;
}
describe("fixed local model first-use dialog", () => {
  it("shows download preparation before slow metadata completes", async () => {
    const capabilities = await window.openclaw.model.local.getCapabilities();
    const metadata = deferred<typeof capabilities>();
    vi.mocked(window.openclaw.model.local.getCapabilities).mockReturnValue(metadata.promise);
    const wrapper = await open();
    expect(wrapper.find('[role="dialog"]').exists()).toBe(true);
    expect(wrapper.text()).toContain("Checking download requirements");
    expect(window.openclaw.model.local.prepare).not.toHaveBeenCalled();
    metadata.resolve(capabilities);
    await flushPromises();
    expect(window.openclaw.model.local.prepare).toHaveBeenCalledOnce();
  });

  it("waits for runtime installation before reading capabilities or starting a download", async () => {
    const wrapper = mount(LocalModelDownloadDialog, {
      props: { modelRef, downloadRequested: true, providerPending: true },
      global: { stubs: { teleport: true } },
    });
    wrappers.push(wrapper);
    await flushPromises();
    expect(wrapper.find('[role="dialog"]').exists()).toBe(true);
    expect(wrapper.text()).toContain("Installing and loading runtime components");
    expect(wrapper.get(".close-button").attributes("disabled")).toBeDefined();
    expect(window.openclaw.model.local.getCapabilities).not.toHaveBeenCalled();
    expect(window.openclaw.model.local.prepare).not.toHaveBeenCalled();
    await wrapper.setProps({ providerPending: false });
    await flushPromises();
    expect(window.openclaw.model.local.prepare).toHaveBeenCalledOnce();
    expect(wrapper.text()).not.toContain("Installing and loading runtime components");
  });

  it("does not start a download after closing the initial metadata check", async () => {
    const capabilities = await window.openclaw.model.local.getCapabilities();
    const metadata = deferred<typeof capabilities>();
    vi.mocked(window.openclaw.model.local.getCapabilities).mockReturnValue(metadata.promise);
    const wrapper = await open();
    await wrapper.get(".close-button").trigger("click");
    expect(wrapper.emitted("close")).toHaveLength(1);
    metadata.resolve(capabilities);
    await flushPromises();
    expect(window.openclaw.model.local.prepare).not.toHaveBeenCalled();
    expect(window.openclaw.model.local.activate).not.toHaveBeenCalled();
  });

  it.each(LOCAL_MODEL_PRESETS)(
    "requests the exact $name download with the original click, without another confirmation",
    async (model) => {
      active.modelRef = model.modelRef;
      active.download = {
        ...active.download!,
        modelRef: model.modelRef,
        modelName: model.name,
        modelBytes: model.downloadBytes,
      };
      const wrapper = await open("agent:main:one", model.modelRef);
      expect(wrapper.get("h2").text()).toBe(model.name.replace(/\s+(?:UD-)?Q4_K_M$/u, ""));
      expect(wrapper.get("h2").attributes("title")).toBe(model.name);
      expect(window.openclaw.model.local.prepare).toHaveBeenCalledExactlyOnceWith({
        authChoice: "llama-cpp",
        modelRef: model.modelRef,
        downloadConfirmed: true,
        agentId: "main",
      });
      expect(wrapper.find('[data-testid="confirm-local-download"]').exists()).toBe(false);
      expect(wrapper.find("progress").exists()).toBe(true);
      expect(window.openclaw.model.local.answer).not.toHaveBeenCalled();
      expect(window.openclaw.model.session.select).not.toHaveBeenCalled();
    },
  );
  it.each(["session", "default"])(
    "never mounts a modal during slow metadata or prepared %s selection",
    async (scope) => {
      const capabilities = await window.openclaw.model.local.getCapabilities();
      const metadata = deferred<typeof capabilities>();
      vi.mocked(window.openclaw.model.local.getCapabilities).mockReturnValue(metadata.promise);
      vi.mocked(window.openclaw.model.local.getSnapshot).mockResolvedValue({
        ok: true,
        value: { models: [{ modelRef, name: "Qwen", fileStatus: "present" }] },
      });
      const sessionSelection =
        deferred<Awaited<ReturnType<typeof window.openclaw.model.session.select>>>();
      const defaultSelection =
        deferred<Awaited<ReturnType<typeof window.openclaw.model.local.activate>>>();
      vi.mocked(window.openclaw.model.session.select).mockReturnValue(sessionSelection.promise);
      vi.mocked(window.openclaw.model.local.activate).mockReturnValue(defaultSelection.promise);
      const inserted: Element[] = [];
      const observer = new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (
              node instanceof Element &&
              (node.matches(".download-overlay") || node.querySelector(".download-overlay"))
            )
              inserted.push(node);
          }
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
      try {
        const wrapper = mount(LocalModelDownloadDialog, {
          attachTo: document.body,
          props: { modelRef, sessionKey: scope === "session" ? "agent:main:fresh" : undefined },
        });
        wrappers.push(wrapper);
        await flushPromises();
        expect(document.querySelector('[role="dialog"]')).toBeNull();
        expect(wrapper.emitted("busy")?.at(-1)).toEqual([true]);
        expect(window.openclaw.model.session.select).not.toHaveBeenCalled();
        metadata.resolve(capabilities);
        await flushPromises();
        expect(document.querySelector('[role="dialog"]')).toBeNull();
        expect(wrapper.emitted("busy")?.at(-1)).toEqual([true]);
        if (scope === "session") {
          expect(window.openclaw.model.session.select).toHaveBeenCalledExactlyOnceWith({
            sessionKey: "agent:main:fresh",
            modelRef,
          });
          sessionSelection.resolve({ sessionKey: "agent:main:fresh", modelRef, overridden: true });
        } else {
          expect(window.openclaw.model.local.activate).toHaveBeenCalledExactlyOnceWith({
            kind: "existing-model",
            modelRef,
          });
          defaultSelection.resolve({
            ok: true,
            value: { ...active, id: "apply", kind: "activate", phase: "ready", busy: false },
          });
        }
        await flushPromises();
        expect(wrapper.emitted("selected")).toHaveLength(1);
        expect(wrapper.emitted("close")).toHaveLength(1);
        expect(wrapper.emitted("busy")?.at(-1)).toEqual([false]);
        expect(inserted).toEqual([]);
        expect(window.openclaw.model.local.prepare).not.toHaveBeenCalled();
        expect(window.openclaw.model.testConnection).not.toHaveBeenCalled();
        expect(window.openclaw.config.write).not.toHaveBeenCalled();
      } finally {
        observer.disconnect();
      }
    },
  );

  it("still requests preparation when cached weights are not yet configured", async () => {
    vi.mocked(window.openclaw.model.local.getSnapshot).mockResolvedValue({
      ok: true,
      value: {
        models: [],
        catalog: [{ ...LOCAL_MODEL_PRESETS[0], configured: false, fileStatus: "present" }],
      },
    });
    const wrapper = await open();
    expect(wrapper.find('[role="dialog"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="confirm-local-download"]').exists()).toBe(false);
    expect(window.openclaw.model.local.prepare).toHaveBeenCalledOnce();
    expect(window.openclaw.model.session.select).not.toHaveBeenCalled();
  });

  it("shows recovery instead of leaving an interrupted default selection invisible", async () => {
    vi.mocked(window.openclaw.model.local.getSnapshot).mockResolvedValue({
      ok: true,
      value: { models: [{ modelRef, name: "Qwen", fileStatus: "present" }] },
    });
    const activation: LocalModelOperation = {
      ...active,
      id: "apply",
      kind: "activate",
      phase: "activating",
      step: undefined,
    };
    vi.mocked(window.openclaw.model.local.activate).mockResolvedValue({
      ok: true,
      value: activation,
    });
    const wrapper = await open(null);
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    listener({ ...activation, phase: "interrupted", busy: false });
    await flushPromises();
    expect(wrapper.find('[role="dialog"]').exists()).toBe(true);
    expect(wrapper.text()).toContain("Resume");
    expect(wrapper.emitted("busy")?.at(-1)).toEqual([false]);
    expect(wrapper.emitted("selected")).toBeUndefined();
  });

  it("renders errors and controls at the document root outside the composer stacking context", async () => {
    vi.mocked(window.openclaw.model.local.getSnapshot).mockResolvedValue({
      ok: true,
      value: { models: [{ modelRef, name: "Qwen", fileStatus: "present" }] },
    });
    vi.mocked(window.openclaw.model.session.select).mockRejectedValue(
      new Error("The session model could not be selected"),
    );
    const composer = document.createElement("div");
    composer.style.cssText = "position: relative; z-index: 1; overflow: hidden";
    document.body.appendChild(composer);
    const wrapper = mount(LocalModelDownloadDialog, {
      attachTo: composer,
      props: { modelRef, sessionKey: "agent:main:session-fresh" },
    });
    wrappers.push(wrapper);
    await flushPromises();
    expect(composer.querySelector('[role="dialog"]')).toBeNull();
    const overlay = document.body.querySelector(".download-overlay");
    expect(overlay?.parentElement).toBe(document.body);
    const dialog = new DOMWrapper(document.body).get('[role="dialog"]');
    expect(dialog.attributes("aria-modal")).toBe("true");
    expect(dialog.get('[role="alert"]').text()).toBe("The session model could not be selected");
    await dialog.get('[aria-label="Close"]').trigger("click");
    expect(wrapper.emitted("close")).toHaveLength(1);
    wrapper.unmount();
    expect(document.body.querySelector(".download-overlay")).toBeNull();
  });

  it("keeps explicit confirmation for a recovered operation and replaces it with progress", async () => {
    vi.mocked(window.openclaw.model.local.getOperation).mockResolvedValue({
      ok: true,
      value: active,
    });
    const wrapper = await open();
    window.openclaw.model.local.answer = vi.fn(async () => {
      const progress = {
        ...active,
        step: {
          id: "progress-1",
          type: "progress" as const,
          executor: "gateway" as const,
          message: "Downloading Qwen3.5 4B... 25% (0.7/2.7 GB, 20 MB/s)",
        },
      };
      listener(progress);
      return { ok: true as const, value: progress };
    });
    await wrapper.get('[data-testid="confirm-local-download"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="confirm-local-download"]').exists()).toBe(false);
    expect(wrapper.find("dl").exists()).toBe(false);
    expect(wrapper.get('[data-testid="local-download-progress"]').text()).toContain("25%");
    expect(wrapper.find("progress").exists()).toBe(true);
    expect(wrapper.text()).toContain("Cancel");
    expect(window.openclaw.model.local.answer).toHaveBeenCalledOnce();
    expect(window.openclaw.model.session.select).not.toHaveBeenCalled();
    listener({
      ...active,
      step: {
        id: "progress-2",
        type: "progress",
        executor: "gateway",
        message: "Downloading llama.cpp runtime... 80%",
      },
    });
    await flushPromises();
    expect(wrapper.get('[data-testid="local-download-progress"]').text()).toContain("80%");
    expect(wrapper.find('[data-testid="confirm-local-download"]').exists()).toBe(false);
  });

  it("shows immediate feedback and prevents duplicate confirmation while IPC is pending", async () => {
    vi.mocked(window.openclaw.model.local.getOperation).mockResolvedValue({
      ok: true,
      value: active,
    });
    let resolve!: (result: Awaited<ReturnType<typeof window.openclaw.model.local.answer>>) => void;
    window.openclaw.model.local.answer = vi.fn(
      () =>
        new Promise<Awaited<ReturnType<typeof window.openclaw.model.local.answer>>>((done) => {
          resolve = done;
        }),
    );
    const wrapper = await open();
    const button = wrapper.get('[data-testid="confirm-local-download"]');
    await button.trigger("click");
    expect(wrapper.find('[data-testid="confirm-local-download"]').exists()).toBe(false);
    expect(wrapper.text()).toContain("Starting the confirmed download");
    await button.trigger("click");
    expect(window.openclaw.model.local.answer).toHaveBeenCalledOnce();
    resolve({ ok: true, value: { ...active, phase: "starting", step: undefined } });
    await flushPromises();
    expect(wrapper.find("progress").exists()).toBe(true);
  });

  it("shows runtime installation failure after progress and does not leave old consent visible", async () => {
    const wrapper = await open();
    listener({
      ...active,
      step: {
        id: "runtime",
        type: "progress",
        executor: "gateway",
        message: "Installing llama.cpp runtime",
      },
    });
    await flushPromises();
    listener({
      ...active,
      phase: "error",
      busy: false,
      step: undefined,
      error: "Runtime installation failed: EPERM",
    });
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain("EPERM");
    expect(wrapper.find('[data-testid="confirm-local-download"]').exists()).toBe(false);
    expect(wrapper.find("progress").exists()).toBe(false);
    expect(window.openclaw.model.local.answer).not.toHaveBeenCalled();
    expect(window.openclaw.model.session.select).not.toHaveBeenCalled();
  });

  it("reopens an ongoing download as progress without repeating confirmation or preparation", async () => {
    const progress = {
      ...active,
      step: {
        id: "runtime",
        type: "progress" as const,
        executor: "gateway" as const,
        message: "Preparing runtime",
      },
    };
    vi.mocked(window.openclaw.model.local.getOperation).mockResolvedValue({
      ok: true,
      value: progress,
    });
    const wrapper = await open();
    expect(wrapper.get('[data-testid="local-download-progress"]').text()).toBe("Preparing runtime");
    expect(wrapper.find('[data-testid="confirm-local-download"]').exists()).toBe(false);
    expect(window.openclaw.model.local.answer).not.toHaveBeenCalled();
    expect(window.openclaw.model.local.prepare).not.toHaveBeenCalled();
  });

  it("selects a default only after exact preparation, not when consent opens", async () => {
    window.openclaw.model.local.activate = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        ...active,
        id: "apply-default",
        kind: "activate",
        phase: "ready",
        busy: false,
        modelRef,
      },
    });
    const wrapper = await open(null);
    expect(window.openclaw.model.local.activate).not.toHaveBeenCalled();
    listener({ ...active, phase: "prepared", busy: false, preparedModelRef: modelRef });
    await flushPromises();
    expect(window.openclaw.model.local.activate).toHaveBeenCalledWith({
      kind: "existing-model",
      modelRef,
    });
    expect(window.openclaw.model.session.select).not.toHaveBeenCalled();
    expect(wrapper.emitted("selected")).toHaveLength(1);
  });
  it("passes one scoped download approval without selecting the model before preparation", async () => {
    const wrapper = await open();
    expect(window.openclaw.model.local.prepare).toHaveBeenCalledWith({
      authChoice: "llama-cpp",
      modelRef,
      downloadConfirmed: true,
      agentId: "main",
    });
    expect(wrapper.find('[data-testid="confirm-local-download"]').exists()).toBe(false);
    expect(window.openclaw.model.local.answer).not.toHaveBeenCalled();
    expect(window.openclaw.model.session.select).not.toHaveBeenCalled();
    expect(window.openclaw.model.testConnection).not.toHaveBeenCalled();
  });
  it("does not approve or prepare a new download while a conversation is streaming", async () => {
    const wrapper = mount(LocalModelDownloadDialog, {
      props: { modelRef, sessionKey: "agent:main:one", streaming: true, downloadRequested: true },
      global: { stubs: { teleport: true } },
    });
    wrappers.push(wrapper);
    await flushPromises();
    expect(wrapper.find('[role="alert"]').exists()).toBe(true);
    expect(window.openclaw.model.local.prepare).not.toHaveBeenCalled();
    expect(window.openclaw.model.local.answer).not.toHaveBeenCalled();
  });
  it("does not treat ordinary model selection as explicit download approval", async () => {
    vi.mocked(window.openclaw.model.local.prepare).mockResolvedValue({ ok: true, value: active });
    const wrapper = mount(LocalModelDownloadDialog, {
      props: { modelRef, sessionKey: "agent:main:one" },
      global: { stubs: { teleport: true } },
    });
    wrappers.push(wrapper);
    await flushPromises();
    expect(window.openclaw.model.local.prepare).toHaveBeenCalledExactlyOnceWith({
      authChoice: "llama-cpp",
      modelRef,
      agentId: "main",
    });
    expect(wrapper.find('[data-testid="confirm-local-download"]').exists()).toBe(true);
    expect(window.openclaw.model.local.answer).not.toHaveBeenCalled();
  });
  it("selects only the original conversation after exact preparation succeeds", async () => {
    const wrapper = await open();
    listener({
      ...active,
      phase: "prepared",
      busy: false,
      preparedModelRef: modelRef,
      step: undefined,
    });
    await flushPromises();
    expect(window.openclaw.model.session.select).toHaveBeenCalledWith({
      sessionKey: "agent:main:one",
      modelRef,
    });
    expect(window.openclaw.config.write).not.toHaveBeenCalled();
    expect(window.openclaw.model.local.activate).not.toHaveBeenCalled();
    expect(wrapper.emitted("selected")).toHaveLength(1);
  });
  it("retains the previous selection if preparation fails", async () => {
    const wrapper = await open();
    listener({ ...active, phase: "error", busy: false, error: "Download failed" });
    await flushPromises();
    expect(wrapper.text()).toContain("Download failed");
    expect(window.openclaw.model.session.select).not.toHaveBeenCalled();
    expect(wrapper.emitted("selected")).toBeUndefined();
  });
  it("waits for cancellation acknowledgement before closing", async () => {
    window.openclaw.model.local.cancel = vi
      .fn()
      .mockResolvedValue({ ok: true, value: { ...active, cancellationPending: true } });
    const wrapper = await open();
    await wrapper.get('[aria-label="Close"]').trigger("click");
    await flushPromises();
    expect(wrapper.emitted("close")).toBeUndefined();
    expect(window.openclaw.model.session.select).not.toHaveBeenCalled();
  });
  it("selects a prepared file directly without setup or inference checks", async () => {
    vi.mocked(window.openclaw.model.local.getSnapshot).mockResolvedValue({
      ok: true,
      value: { models: [{ modelRef, name: "Qwen", fileStatus: "present" }] },
    });
    await open();
    expect(window.openclaw.model.session.select).toHaveBeenCalledOnce();
    expect(window.openclaw.model.local.prepare).not.toHaveBeenCalled();
    expect(window.openclaw.model.testConnection).not.toHaveBeenCalled();
  });
  it("does not auto-switch a conversation after its picker has been unmounted", async () => {
    const wrapper = await open();
    wrapper.unmount();
    listener({ ...active, phase: "prepared", busy: false, preparedModelRef: modelRef });
    await flushPromises();
    expect(window.openclaw.model.session.select).not.toHaveBeenCalled();
  });
  it("does not select a different prepared model or cancel another operation", async () => {
    vi.mocked(window.openclaw.model.local.getOperation).mockResolvedValue({
      ok: true,
      value: { ...active, modelRef: LOCAL_MODEL_PRESETS[1].modelRef },
    });
    const wrapper = await open();
    expect(wrapper.find('[role="alert"]').exists()).toBe(true);
    expect(window.openclaw.model.local.prepare).not.toHaveBeenCalled();
    await wrapper.get('[aria-label="Close"]').trigger("click");
    await flushPromises();
    expect(window.openclaw.model.local.cancel).not.toHaveBeenCalled();
  });

  it("renders localized determinate progress for small 0.0/0.0 GB runtime downloads in zh-CN", async () => {
    setLocale("zh-CN");
    const wrapper = await open();
    listener({
      ...active,
      step: {
        id: "runtime-dl",
        type: "progress",
        executor: "gateway",
        message: "Downloading llama.cpp runtime… 56% (0.0/0.0 GB, 39 MB/s)",
      },
    });
    await flushPromises();
    expect(wrapper.get(".progress-label").text()).toBe("正在下载运行组件…");
    expect(wrapper.find(".progress-track.determinate").exists()).toBe(true);
    const metricsText = wrapper.get('[data-testid="local-download-progress"]').text();
    expect(metricsText).toContain("56%");
    expect(metricsText).toContain("39 MB/s");
    expect(metricsText).not.toContain("Downloading");
    expect(metricsText).not.toContain("0.0");
    expect(wrapper.get(".actions button").text()).toBe("取消下载");
  });

  it("explains non-cancellable runtime installation instead of showing a disabled bottom close button", async () => {
    setLocale("zh-CN");
    const wrapper = mount(LocalModelDownloadDialog, {
      props: { modelRef, downloadRequested: true, providerPending: true },
      global: { stubs: { teleport: true } },
    });
    wrappers.push(wrapper);
    await flushPromises();
    expect(wrapper.text()).toContain("此阶段暂不可取消");
    expect(wrapper.find(".actions").exists()).toBe(false);
    expect(wrapper.get(".close-button").attributes("disabled")).toBeDefined();
  });

  it("ticks live elapsed seconds during indeterminate runtime installation and resets across stages", async () => {
    vi.useFakeTimers();
    try {
      setLocale("zh-CN");
      const wrapper = mount(LocalModelDownloadDialog, {
        props: { modelRef, downloadRequested: true, providerPending: true },
        global: { stubs: { teleport: true } },
      });
      wrappers.push(wrapper);
      await flushPromises();
      expect(wrapper.find('[data-testid="local-download-elapsed"]').exists()).toBe(false);

      await vi.advanceTimersByTimeAsync(12_000);
      expect(wrapper.get('[data-testid="local-download-elapsed"]').text()).toBe("已用 12 秒");

      await wrapper.setProps({ providerPending: false });
      await flushPromises();
      // Transitions to preparing stage with elapsed reset until at least 1s passes.
      expect(wrapper.find('[data-testid="local-download-elapsed"]').exists()).toBe(false);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(wrapper.get('[data-testid="local-download-elapsed"]').text()).toBe("已用 3 秒");

      // Determinate download hides elapsed counter and shows segmented step badge instead.
      listener({
        ...active,
        step: {
          id: "runtime-dl",
          type: "progress",
          executor: "gateway",
          message: "Downloading llama.cpp runtime… 40% (0.0/0.0 GB, 12 MB/s)",
        },
      });
      await flushPromises();
      expect(wrapper.find('[data-testid="local-download-elapsed"]').exists()).toBe(false);
      expect(wrapper.get('[data-testid="local-download-step"]').text()).toBe("步骤 1/3");
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders segmented step indicator and preserves completed segments across runtime, chat, and embedding stages", async () => {
    setLocale("zh-CN");
    const wrapper = await open();

    listener({
      ...active,
      step: {
        id: "runtime-dl",
        type: "progress",
        executor: "gateway",
        message: "Downloading llama.cpp runtime… 60% (0.0/0.0 GB, 15 MB/s)",
      },
    });
    await flushPromises();
    expect(wrapper.get('[data-testid="local-download-step"]').text()).toBe("步骤 1/3");
    expect(wrapper.findAll(".progress-segment").map((seg) => seg.attributes("data-state"))).toEqual(
      ["active", "pending", "pending"],
    );

    listener({
      ...active,
      step: {
        id: "chat-dl",
        type: "progress",
        executor: "gateway",
        message: "Downloading Qwen3.5 4B Q4_K_M… 35% (1.0/2.7 GB, 25 MB/s)",
      },
    });
    await flushPromises();
    expect(wrapper.get('[data-testid="local-download-step"]').text()).toBe("步骤 2/3");
    expect(wrapper.findAll(".progress-segment").map((seg) => seg.attributes("data-state"))).toEqual(
      ["done", "active", "pending"],
    );
    expect(wrapper.findAll(".progress-segment span")[0].attributes("style")).toContain(
      "width: 100%",
    );
    expect(wrapper.findAll(".progress-segment span")[1].attributes("style")).toContain(
      "width: 35%",
    );

    listener({
      ...active,
      step: {
        id: "embed-dl",
        type: "progress",
        executor: "gateway",
        message: "Downloading EmbeddingGemma… 80% (0.2/0.3 GB, 18 MB/s)",
      },
    });
    await flushPromises();
    expect(wrapper.get('[data-testid="local-download-step"]').text()).toBe("步骤 3/3");
    expect(wrapper.findAll(".progress-segment").map((seg) => seg.attributes("data-state"))).toEqual(
      ["done", "done", "active"],
    );
  });

  it("omits segmented step indicator when only a single component needs downloading", async () => {
    active.download = {
      ...active.download!,
      runtimeDiskBytes: 0,
      embeddingBytes: 0,
    };
    const wrapper = await open();
    listener({
      ...active,
      step: {
        id: "chat-only",
        type: "progress",
        executor: "gateway",
        message: "Downloading Qwen3.5 4B Q4_K_M… 50% (1.4/2.7 GB, 22 MB/s)",
      },
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="local-download-step"]').exists()).toBe(false);
    expect(wrapper.find(".progress-track.determinate.segmented").exists()).toBe(false);
    expect(wrapper.find(".progress-track.determinate").exists()).toBe(true);
  });
});
