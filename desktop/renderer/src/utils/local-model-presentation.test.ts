import { describe, expect, it } from "vitest";
import type { LocalModelStep } from "../../../src/local-model-types";
import {
  formatModelError,
  hasOnlyTransientLocalModelBlockers,
  localizeLocalModelBlocker,
  parseManagedDownloadProgress,
  resolveManagedDownloadStep,
  summarizeManagedDownload,
} from "./local-model-presentation";

const prompt = [
  "Runs on Gateway host desktop-host (win32/x64), using the CPU.",
  "64 GiB RAM; 1721.3 GiB free disk.",
  "Qwen3.5 9B (Q4_K_M) fits the 39.2 GiB CPU memory budget with a 64K context. Runtime verification checks the actual model before activation.",
  "OpenClaw will check a real tool call before making this your default model.",
  "",
  "Download Qwen3.5 9B (Q4_K_M) (5.7 GB), the local embedding model (about 0.3 GB), and the verified CPU runtime, then use this model?",
].join("\n");
const step: LocalModelStep = {
  id: "download",
  type: "confirm",
  executor: "client",
  message: prompt,
};

describe("managed download progress presentation", () => {
  const modelName = "Qwen3.5 9B Q4_K_M";

  it("keeps partial chat progress separate from the embedding download", () => {
    expect(
      parseManagedDownloadProgress(`Downloading ${modelName}… 5% (0.3/5.7 GB, 17 MB/s)`, modelName),
    ).toEqual({
      stage: "chat",
      percent: 5,
      downloadedGB: "0.3",
      totalGB: "5.7",
      speedMBps: 17,
    });
    expect(
      parseManagedDownloadProgress(
        "Downloading EmbeddingGemma… 100% (0.3/0.3 GB, 12 MB/s)",
        modelName,
      )?.stage,
    ).toBe("embedding");
  });

  it("recognizes runtime progress including small 0.0/0.0 GB archives and percent-only lines", () => {
    expect(
      parseManagedDownloadProgress(
        "Downloading llama.cpp runtime... 0% (0.0/0.2 GB, 0 MB/s)",
        modelName,
      )?.stage,
    ).toBe("runtime");
    expect(
      parseManagedDownloadProgress(
        "Downloading llama.cpp runtime… 56% (0.0/0.0 GB, 39 MB/s)",
        modelName,
      ),
    ).toEqual({
      stage: "runtime",
      percent: 56,
      speedMBps: 39,
    });
    expect(parseManagedDownloadProgress("Downloading llama.cpp runtime... 80%", modelName)).toEqual(
      {
        stage: "runtime",
        percent: 80,
      },
    );
  });

  it("computes segmented download steps only when multiple stages need downloading", () => {
    const allThree = {
      runtimeDiskBytes: 2 * 1024 ** 3,
      modelBytes: 2740937888,
      embeddingBytes: 328577056,
    };
    expect(resolveManagedDownloadStep("runtime", allThree)).toEqual({ current: 1, total: 3 });
    expect(resolveManagedDownloadStep("chat", allThree)).toEqual({ current: 2, total: 3 });
    expect(resolveManagedDownloadStep("embedding", allThree)).toEqual({ current: 3, total: 3 });

    const twoStages = { runtimeDiskBytes: 0, modelBytes: 2740937888, embeddingBytes: 328577056 };
    expect(resolveManagedDownloadStep("chat", twoStages)).toEqual({ current: 1, total: 2 });
    expect(resolveManagedDownloadStep("embedding", twoStages)).toEqual({ current: 2, total: 2 });

    const singleStage = { runtimeDiskBytes: 0, modelBytes: 2740937888, embeddingBytes: 0 };
    expect(resolveManagedDownloadStep("chat", singleStage)).toBeNull();
    expect(resolveManagedDownloadStep("chat", undefined)).toBeNull();
  });

  it("classifies transient blockers and localizes known backend blocker messages", () => {
    expect(
      hasOnlyTransientLocalModelBlockers([
        "Wait for the active chat response before changing the model",
      ]),
    ).toBe(true);
    expect(hasOnlyTransientLocalModelBlockers(["MXC config lock"])).toBe(false);
    expect(hasOnlyTransientLocalModelBlockers([])).toBe(false);
    expect(
      localizeLocalModelBlocker(
        "Wait for the active chat response before changing the model",
        (key) => `tr:${key}`,
      ),
    ).toBe("tr:localModel.streaming");
    expect(localizeLocalModelBlocker("Unknown upstream blocker", (key) => `tr:${key}`)).toBe(
      "Unknown upstream blocker",
    );
    expect(
      formatModelError(
        new Error(
          "Error invoking remote method 'model:apply-config': Error: Wait for the active chat response before changing Gateway configuration",
        ),
        (key) => `tr:${key}`,
      ),
    ).toBe("tr:localModel.streaming");
    expect(
      formatModelError(
        new Error(
          "Error invoking remote method 'model:apply-config': Error: Configuration changed",
        ),
        (key) => `tr:${key}`,
      ),
    ).toBe("Configuration changed");
  });

  it.each([
    "Preparing runtime",
    "Managed llama.cpp server prepared",
    "Downloading other model… 5% (0.3/5.7 GB, 17 MB/s)",
    `Downloading ${modelName}… 101% (5.7/5.7 GB, 17 MB/s)`,
    `Downloading ${modelName}… 5% (6.0/5.7 GB, 17 MB/s)`,
    `Downloading ${modelName}… 0% (0.0/0.0 GB, 0 MB/s)`,
  ])("leaves unknown or invalid progress messages unchanged: %s", (message) => {
    expect(parseManagedDownloadProgress(message, modelName)).toBeNull();
  });
});

describe("managed download presentation", () => {
  it("summarizes model files separately from the additional runtime download", () => {
    expect(summarizeManagedDownload(step, true)).toEqual({
      modelName: "Qwen3.5 9B",
      downloadGB: 6,
      backend: "cpu",
    });
    expect(step.message).toBe(prompt);
  });

  it("supports declared GPU backends and separate runtime volumes", () => {
    const message = prompt
      .replace("the CPU.", "NVIDIA CUDA.")
      .replace("CPU memory budget", "GPU memory budget")
      .replace("verified CPU runtime", "verified CUDA runtime")
      .replace(
        "1721.3 GiB free disk.",
        "1721.3 GiB free disk.\n40 GiB free on the runtime volume.",
      );
    expect(summarizeManagedDownload({ ...step, message }, true)?.backend).toBe("gpu");
  });

  it.each([
    prompt + "\nAccept additional license terms.",
    prompt.replace(
      "OpenClaw will check",
      "Additional permissions are required.\nOpenClaw will check",
    ),
    prompt.replace("5.7 GB", "5700 MB"),
    prompt.replace("verified CPU runtime", "verified CUDA runtime"),
    prompt.replace("0.3 GB", "0 GB"),
    prompt.replace("Qwen3.5 9B (Q4_K_M) fits", "A different model fits"),
    "Download a model and allow access to all files?",
  ])("keeps unfamiliar or extended consent messages unabridged", (message) => {
    expect(summarizeManagedDownload({ ...step, message }, true)).toBeNull();
  });

  it("does not summarize other flows, sensitive steps, or gateway-owned work", () => {
    expect(summarizeManagedDownload(step, false)).toBeNull();
    expect(summarizeManagedDownload({ ...step, type: "note" }, true)).toBeNull();
    expect(summarizeManagedDownload({ ...step, sensitive: true }, true)).toBeNull();
    expect(
      summarizeManagedDownload({ ...step, title: "Additional permission review" }, true),
    ).toBeNull();
    expect(
      summarizeManagedDownload(
        { ...step, options: [{ label: "Extra permission", value: true }] },
        true,
      ),
    ).toBeNull();
    expect(summarizeManagedDownload({ ...step, executor: "gateway" }, true)).toBeNull();
    expect(summarizeManagedDownload(undefined, true)).toBeNull();
  });
});
