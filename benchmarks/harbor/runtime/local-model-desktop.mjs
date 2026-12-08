import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  createProfile,
  waitForDesktopWindow,
  startupFailed,
  closeOwnedDesktop,
} from "./desktop.mjs";
import { restoreModelProfile } from "./models.mjs";
import { bounded } from "./bounded.mjs";
import { redactCredentials } from "./visual-evidence.mjs";

function parseLifecycleEvents(text) {
  const events = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") events.push(parsed);
    } catch {
      /* Ignore partial line while writer is flushing. */
    }
  }
  return events;
}

const within = (root, candidate) => {
  const relative = path.relative(root, candidate);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative);
};

const hashFile = async (file) =>
  createHash("sha256")
    .update(await fs.readFile(file))
    .digest("hex");

async function waitFor(read, predicate, timeout = 120000, interval = 500) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeout) {
    last = await read();
    if (predicate(last)) return last;
    await delay(interval);
  }
  throw new Error("WAIT_TIMEOUT");
}

function extractMessageText(message) {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .filter((part) => part && part.type === "text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("\n");
  }
  return "";
}

async function readLocalModelDiskState(root, expectedCacheFile) {
  const configPath = path.join(root, "state", "openclaw.json");
  const parsed = JSON.parse(await fs.readFile(configPath, "utf8"));
  const primary =
    typeof parsed?.agents?.defaults?.model === "string"
      ? parsed.agents.defaults.model
      : (parsed?.agents?.defaults?.model?.primary ?? null);
  const providerConfig = parsed?.models?.providers?.["llama-cpp"] ?? null;
  const pluginEntry = parsed?.plugins?.entries?.["llama-cpp"] ?? null;
  const pluginAllow = Array.isArray(parsed?.plugins?.allow) ? parsed.plugins.allow : [];

  const extensionDir = path.join(root, "state", "extensions", "llama-cpp");
  const extensionInstalled = await fs
    .stat(extensionDir)
    .then((s) => s.isDirectory())
    .catch(() => false);

  const modelDir = path.join(root, "state", "models", "llama.cpp");
  const modelFiles = await fs
    .readdir(modelDir)
    .then(async (names) => {
      const stats = [];
      for (const name of names) {
        if (!name.toLowerCase().endsWith(".gguf")) continue;
        const info = await fs.stat(path.join(modelDir, name)).catch(() => null);
        if (info?.isFile()) stats.push({ name, size: info.size });
      }
      return stats;
    })
    .catch(() => []);

  const targetFile = expectedCacheFile
    ? (modelFiles.find((file) => file.name === expectedCacheFile) ?? null)
    : (modelFiles.find((file) => !file.name.toLowerCase().includes("embedding")) ?? null);

  return {
    primary,
    hasProviderConfig: Boolean(providerConfig),
    pluginEnabledInConfig: typeof pluginEntry?.enabled === "boolean" ? pluginEntry.enabled : null,
    inPluginAllow: pluginAllow.includes("llama-cpp"),
    extensionInstalled,
    ggufFiles: modelFiles,
    targetGgufSize: targetFile?.size ?? 0,
    targetGgufPresent: Boolean(targetFile && targetFile.size > 0),
  };
}

/**
 * Installs a persistent in-page observer that tracks:
 * - Every LocalModelOperation phase transition via window.openclaw.model.local.onEvent
 * - Every modal/dialog/overlay appearance & dismissal (for flicker detection)
 * - Every transient or persistent UI error toast / alert element
 * - Every progress label, percentage, downloaded GB, and MB/s sample during download
 */
async function installUxAndErrorObserver(page) {
  await page.evaluate(() => {
    window.__harborLocalUx?.dispose?.();
    const state = {
      startedAt: Date.now(),
      operations: [],
      operationErrors: [],
      modalEvents: [],
      uiErrors: [],
      uiSuccessToasts: [],
      progressSamples: [],
      visibleStates: {
        providerSetup: false,
        downloadOverlay: false,
        confirmDownload: false,
        messageBox: false,
      },
      stackedBackdropEvents: 0,
      lastProgressKey: "",
      lastProgressChangedAt: 0,
      maxStallMs: 0,
      maxStallLabel: "",
    };

    const isVisible = (selector) => {
      const el = document.querySelector(selector);
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return (
        rect.width > 0 &&
        rect.height > 0 &&
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        Number.parseFloat(style.opacity || "1") > 0
      );
    };

    const seenErrors = new Set();
    const seenSuccesses = new Set();
    const recordUiErrors = () => {
      for (const el of document.querySelectorAll(".el-message--success")) {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        if (rect.width <= 0 || rect.height <= 0 || style.display === "none") continue;
        const text = (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 160);
        if (text && !seenSuccesses.has(text)) {
          seenSuccesses.add(text);
          state.uiSuccessToasts.push({ at: Date.now(), text });
        }
      }

      const selectors = [
        ".el-message--error",
        ".el-alert--error",
        ".local-model-panel .error",
        ".download-panel .error",
        ".connection-error",
        ".provider-error",
        '[role="alert"]:not(.el-message--success):not(.el-message--info):not(.el-message--warning)',
      ];
      for (const selector of selectors) {
        for (const el of document.querySelectorAll(selector)) {
          if (
            el.closest(".el-message--success, .el-message--info, .el-message--warning") ||
            el.classList.contains("el-message--success") ||
            el.classList.contains("el-message--info") ||
            el.classList.contains("el-message--warning")
          ) {
            continue;
          }
          const rect = el.getBoundingClientRect();
          const style = window.getComputedStyle(el);
          if (
            rect.width <= 0 ||
            rect.height <= 0 ||
            style.display === "none" ||
            style.visibility === "hidden"
          ) {
            continue;
          }
          const text = (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 240);
          if (!text) continue;
          const key = `${selector}:${text}`;
          if (!seenErrors.has(key)) {
            seenErrors.add(key);
            state.uiErrors.push({
              at: Date.now(),
              selector,
              text,
            });
          }
        }
      }
    };

    const sample = () => {
      const now = Date.now();
      const current = {
        providerSetup: isVisible('[data-testid="provider-setup"]'),
        downloadOverlay: isVisible(".download-overlay"),
        confirmDownload: isVisible('[data-testid="confirm-local-download"]'),
        messageBox: isVisible(".el-message-box"),
      };
      for (const [name, visible] of Object.entries(current)) {
        if (visible !== state.visibleStates[name]) {
          state.visibleStates[name] = visible;
          state.modalEvents.push({
            at: now,
            modal: name,
            visible,
            label:
              name === "downloadOverlay"
                ? (document.querySelector(".download-panel .progress-label")?.textContent?.trim() ??
                  document.querySelector(".download-panel .consent-copy")?.textContent?.trim() ??
                  null)
                : null,
          });
        }
      }

      // Detect stacked full-screen fixed backdrops visible simultaneously.
      const backdropSelectors = [
        ".local-model-overlay:not(.local-model-inline):not(.download-active)",
        ".download-overlay",
        ".el-overlay-message-box",
      ];
      const activeBackdrops = backdropSelectors.filter((selector) => isVisible(selector)).length;
      if (activeBackdrops > 1) {
        state.stackedBackdropEvents += 1;
      }

      if (current.downloadOverlay && !current.confirmDownload) {
        const label =
          document.querySelector(".download-panel .progress-label")?.textContent?.trim() ?? "";
        const stepText =
          document.querySelector('[data-testid="local-download-step"]')?.textContent?.trim() ?? "";
        const elapsedText =
          document.querySelector('[data-testid="local-download-elapsed"]')?.textContent?.trim() ??
          "";
        const metricsText =
          document
            .querySelector('[data-testid="local-download-progress"]')
            ?.textContent?.replace(/\s+/g, " ")
            .trim() ?? "";
        const percentText =
          document
            .querySelector('[data-testid="local-download-progress"] .download-amount strong')
            ?.textContent?.trim() ?? "";
        const speedText =
          document
            .querySelector('[data-testid="local-download-progress"] .download-speed')
            ?.textContent?.trim() ?? "";
        const determinate = Boolean(
          document.querySelector(".download-panel .progress-track.determinate"),
        );
        const percentMatch = /^(\d{1,3})%$/.exec(percentText);
        const percent = percentMatch ? Number.parseInt(percentMatch[1], 10) : null;
        const key = `${label}|${stepText}|${elapsedText}|${metricsText}|${determinate}`;
        if (key !== state.lastProgressKey) {
          if (state.lastProgressChangedAt > 0) {
            const stall = now - state.lastProgressChangedAt;
            if (stall > state.maxStallMs) {
              state.maxStallMs = stall;
              state.maxStallLabel = state.lastProgressKey;
            }
          }
          state.lastProgressKey = key;
          state.lastProgressChangedAt = now;
          if (state.progressSamples.length < 1000) {
            state.progressSamples.push({
              at: now,
              label,
              stepText,
              elapsedText,
              metricsText: metricsText.slice(0, 140),
              percent,
              speedText,
              determinate,
            });
          }
        } else if (state.lastProgressChangedAt > 0) {
          const stall = now - state.lastProgressChangedAt;
          if (stall > state.maxStallMs) {
            state.maxStallMs = stall;
            state.maxStallLabel = state.lastProgressKey;
          }
        }
      } else {
        state.lastProgressKey = "";
        state.lastProgressChangedAt = 0;
      }

      recordUiErrors();
    };

    const offLocal =
      window.openclaw?.model?.local?.onEvent?.((op) => {
        if (!op) return;
        const entry = {
          at: Date.now(),
          id: op.id,
          kind: op.kind,
          phase: op.phase,
          modelRef: op.modelRef ?? null,
          stepType: op.step?.type ?? null,
          stepId: op.step?.id ?? null,
          error: op.error ? String(op.error).slice(0, 240) : null,
        };
        if (state.operations.length < 200) state.operations.push(entry);
        if (op.phase === "error" || op.phase === "interrupted" || op.error) {
          state.operationErrors.push(entry);
        }
      }) ?? (() => {});

    const mutationObserver = new MutationObserver(() => {
      recordUiErrors();
      sample();
    });
    mutationObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "style", "disabled", "aria-busy"],
    });
    const timer = window.setInterval(sample, 500);
    sample();

    state.dispose = () => {
      window.clearInterval(timer);
      mutationObserver.disconnect();
      offLocal();
    };
    window.__harborLocalUx = state;
  });
}

async function auditDialogUx(page, screenName, selector, primarySelector, options = {}) {
  const isInline = options.inline === true;
  return page.evaluate(
    ({ screenName, selector, primarySelector, isInline }) => {
      const el = document.querySelector(selector);
      if (!el) {
        return { screen: screenName, selector, present: false, inline: isInline };
      }
      const rect = el.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const text = (el.textContent || "").replace(/\s+/g, " ").trim();
      const untranslatedMatches =
        text.match(
          /\b(?:localModel|fixedLocal|localCatalog|modelManager|settings)\.[a-zA-Z0-9_.]+\b/g,
        ) ?? [];
      const primaryEl = primarySelector ? el.querySelector(primarySelector) : null;
      const primaryRect = primaryEl?.getBoundingClientRect() ?? null;
      const primaryVisibleInViewport = Boolean(
        primaryRect &&
        primaryRect.width > 0 &&
        primaryRect.height > 0 &&
        primaryRect.top >= 0 &&
        primaryRect.left >= 0 &&
        primaryRect.bottom <= vh + 1 &&
        primaryRect.right <= vw + 1,
      );
      const closeBtn = el.querySelector(".close-button, .el-message-box__headerbtn");
      const rawStackPattern =
        /\b(?:TypeError|ReferenceError|RangeError|ENOENT|ECONNREFUSED|at\s+\w+\s*\()\b/;
      const hasRawTechnicalError = rawStackPattern.test(text);
      const hasChineseCopy = /[\u4e00-\u9fff]/.test(text);

      // Check for unexpected full English sentences inside a zh-CN UI surface (excluding model/brand tokens).
      const strippedText = text
        .replace(/Qwen\d+(?:\.\d+)?(?:\s+\d+B(?:-A\d+B)?)?(?:\s+(?:UD-)?Q\d_[A-Z0-9_]+)?/gi, "")
        .replace(
          /EmbeddingGemma|llama\.cpp|ModelScope|Hugging\s*Face|OpenClaw|MicroClaw|CPU|CUDA|GPU|Metal|VRAM|GB|GiB|MB\/s|64K/gi,
          "",
        );
      const englishSentenceLeak =
        /\b[A-Za-z]{4,}(?:\s+[A-Za-z]{3,}){3,}\b/.exec(strippedText)?.[0] ?? null;

      const horizontalClipped = rect.left < -2 || rect.right > vw + 2;
      const verticalClipped = rect.top < -2 || rect.bottom > vh + 2;

      return {
        screen: screenName,
        selector,
        inline: isInline,
        present: true,
        viewport: { width: vw, height: vh },
        rect: {
          top: Math.round(rect.top),
          left: Math.round(rect.left),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          right: Math.round(rect.right),
          bottom: Math.round(rect.bottom),
        },
        // Inline accordion panels inside a scrollable page are expected to extend below the fold;
        // report belowViewportFold separately and reserve clippedByViewport for true modals or horizontal clips.
        clippedByViewport: isInline ? horizontalClipped : horizontalClipped || verticalClipped,
        belowViewportFold: rect.bottom > vh + 2,
        horizontalOverflow: el.scrollWidth > el.clientWidth + 2,
        verticalScrollNeeded: el.scrollHeight > el.clientHeight + 2,
        primaryActionFound: Boolean(primaryEl),
        primaryVisibleInViewport,
        primaryDisabled: Boolean(primaryEl?.disabled),
        primaryText: primaryEl?.textContent?.replace(/\s+/g, " ").trim().slice(0, 80) ?? null,
        closeButtonFound: Boolean(closeBtn),
        closeButtonDisabled: Boolean(closeBtn?.disabled),
        hasChineseCopy,
        untranslatedKeys: [...new Set(untranslatedMatches)],
        hasRawTechnicalError,
        englishSentenceLeak,
        textPreview: text.slice(0, 400),
      };
    },
    { screenName, selector, primarySelector, isInline },
  );
}

export function analyzeModalUxTimeline(modalEvents, progressSamples) {
  const flickerDetails = [];
  const lastShown = new Map();
  let downloadOverlayOpens = 0;

  for (const event of modalEvents ?? []) {
    if (event.visible) {
      lastShown.set(event.modal, event.at);
      if (event.modal === "downloadOverlay") downloadOverlayOpens += 1;
    } else if (lastShown.has(event.modal)) {
      const durationMs = event.at - lastShown.get(event.modal);
      lastShown.delete(event.modal);
      if (event.modal === "downloadOverlay" && durationMs < 2500) {
        flickerDetails.push({
          modal: event.modal,
          durationMs,
          reason: "transient-flash-under-2.5s",
        });
      }
    }
  }
  if (downloadOverlayOpens > 1) {
    flickerDetails.push({
      modal: "downloadOverlay",
      opens: downloadOverlayOpens,
      reason: "download-dialog-reopened-multiple-times",
    });
  }

  const distinctLabels = [];
  const stepLabelsSeen = [];
  const nonMonotonicTransitions = [];
  let determinateSeen = false;
  let speedSeen = false;
  let percentMonotonic = true;
  let currentStageLabel = null;
  let maxPercentInStage = -1;

  for (const sample of progressSamples ?? []) {
    if (sample.label && !distinctLabels.includes(sample.label)) {
      distinctLabels.push(sample.label);
    }
    if (sample.stepText && !stepLabelsSeen.includes(sample.stepText)) {
      stepLabelsSeen.push(sample.stepText);
    }
    if (sample.determinate) determinateSeen = true;
    if (sample.speedText && /\d+\s*MB\/s/i.test(sample.speedText)) speedSeen = true;
    if (sample.label !== currentStageLabel) {
      currentStageLabel = sample.label;
      maxPercentInStage = -1;
    }
    if (typeof sample.percent === "number") {
      if (sample.percent + 1 < maxPercentInStage) {
        percentMonotonic = false;
        if (nonMonotonicTransitions.length < 5) {
          nonMonotonicTransitions.push({
            at: sample.at ?? null,
            label: sample.label ?? "",
            stepText: sample.stepText ?? "",
            fromPercent: maxPercentInStage,
            toPercent: sample.percent,
            metricsText: sample.metricsText ?? "",
          });
        }
      }
      if (sample.percent > maxPercentInStage) maxPercentInStage = sample.percent;
    }
  }

  return {
    downloadOverlayOpens,
    flickerCount: flickerDetails.length,
    flickerDetails,
    distinctProgressLabels: distinctLabels,
    stepLabelsSeen,
    progressSampleCount: (progressSamples ?? []).length,
    determinateSeen,
    speedSeen,
    percentMonotonic,
    nonMonotonicTransitions,
  };
}

async function sendLocalChatTurn(page, { prompt, waitTimeoutMs = 300000 }) {
  const startedAt = Date.now();
  await page.evaluate(() => {
    const previous = window.__harborLocalTurn;
    const seenRunIds = new Set(previous?.seenRunIds ?? []);
    if (previous?.runId) seenRunIds.add(previous.runId);
    previous?.dispose?.();
    const record = {
      runId: null,
      sessionKey: null,
      deltas: 0,
      final: null,
      seenRunIds,
    };
    const eligible = (event) =>
      event.sessionKey?.startsWith("agent:main:") &&
      !seenRunIds.has(event.runId) &&
      !/:(?:microclaw-title-|cron:|subagent:|incognito-|__)/.test(event.sessionKey) &&
      !event.runId?.startsWith("inject-") &&
      !event.runId?.startsWith("microclaw-todo:");
    const select = (event) => {
      if (!eligible(event) || !event.runId) return false;
      if (!record.runId) {
        record.runId = event.runId;
        record.sessionKey = event.sessionKey;
      }
      return event.runId === record.runId && event.sessionKey === record.sessionKey;
    };
    const offChat = window.openclaw.chat.onEvent((event) => {
      if (!select(event)) return;
      if (event.state === "delta") record.deltas += 1;
      if (["final", "aborted", "error"].includes(event.state)) record.final = event;
    });
    record.dispose = () => offChat();
    window.__harborLocalTurn = record;
  });

  await page.locator(".home-input-box textarea").fill(prompt);
  const sendBtn = page.locator(".home-input-send:not(.home-input-send--stop)");
  await sendBtn.waitFor({ state: "visible", timeout: 30000 });
  await sendBtn.click();
  await page.waitForFunction(() => Boolean(window.__harborLocalTurn?.runId), null, {
    timeout: 90000,
  });
  await page.waitForFunction(() => Boolean(window.__harborLocalTurn?.final), null, {
    timeout: waitTimeoutMs,
  });

  const observed = await bounded(
    page.evaluate(async () => {
      const record = window.__harborLocalTurn;
      record.dispose();
      const history = await window.openclaw.chat.loadHistory(record.final.sessionKey, {
        toolResultMaxChars: 65536,
      });
      const sessionModel = await window.openclaw.model.session
        .get(record.final.sessionKey)
        .catch(() => null);
      return {
        runId: record.runId,
        sessionKey: record.sessionKey,
        deltas: record.deltas,
        finalState: record.final.state,
        finalError: record.final.errorMessage ?? null,
        finalMessage: record.final.message ?? null,
        messages: history?.messages ?? [],
        sessionModelRef: sessionModel?.modelRef ?? null,
      };
    }),
    45000,
    "LOCAL_CHAT_HISTORY_TIMEOUT",
  );

  const userMessages = observed.messages.filter((m) => m?.role === "user");
  const assistantMessages = observed.messages.filter((m) => m?.role === "assistant");
  const assistantText =
    extractMessageText(observed.finalMessage) || extractMessageText(assistantMessages.at(-1));
  const userText = extractMessageText(userMessages.at(-1));

  return {
    durationMs: Date.now() - startedAt,
    runId: observed.runId,
    sessionKey: observed.sessionKey,
    sessionModelRef: observed.sessionModelRef,
    deltas: observed.deltas,
    finalState: observed.finalState,
    finalError: observed.finalError,
    userText,
    assistantText,
  };
}

export async function executeLocalModelLifecycle(
  config,
  work,
  checkpoint,
  progress,
  capture,
  task,
) {
  const { _electron } = await import("playwright");
  assert.equal(task.family, "local-model");
  assert.ok(path.isAbsolute(work));
  const root = path.join(work, "profile");
  await progress("prepare-profile");

  const profileConfig =
    config.uiOnly === true
      ? {
          ...config,
          model: {
            provider: "openai-compatible",
            baseUrl: "http://127.0.0.1:9/v1",
            id: "ui-only-unused",
            apiKey: "ui-only-unused",
          },
        }
      : config;
  const env = await createProfile(root, profileConfig, process.env, { task });
  try {
    if (profileConfig.model.provider === "github-copilot") {
      await restoreModelProfile(root, profileConfig.model, env);
    }
  } catch (error) {
    assert.equal(path.dirname(await fs.realpath(root)), await fs.realpath(work));
    await fs.rm(root, { recursive: true, force: true });
    throw error;
  }

  const sanitize = (value) =>
    JSON.parse(redactCredentials(JSON.stringify(value), [config.model?.apiKey]));
  const safeCapture = (page, name, facts) => capture(page, name, sanitize(facts));

  const targetModelRef = task.targetModelRef;
  const expectedCacheFile = task.expectedCacheFile;
  const expectedDownloadBytes = task.expectedDownloadBytes;

  let application;
  let ownedChild;
  let page;
  let operationError;
  const pageErrors = [];
  const consoleErrors = [];
  const consoleWarnings = [];
  const mainProcessLogs = [];
  const uxAudits = [];

  try {
    await progress("launch-desktop");
    application = await _electron.launch({
      executablePath: config.appPath,
      args: ["--user-data-dir=" + path.join(root, "userData")],
      env,
      timeout: 120000,
    });
    ownedChild = application.process();
    const collectMainLog = (prefix) => (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (mainProcessLogs.length >= 100) mainProcessLogs.shift();
        mainProcessLogs.push(`${prefix}${trimmed.slice(0, 260)}`);
      }
    };
    ownedChild.stdout?.on("data", collectMainLog("[out] "));
    ownedChild.stderr?.on("data", collectMainLog("[err] "));

    const paths = await application.evaluate(({ app }) => ({
      userData: app.getPath("userData"),
      home: app.getPath("home"),
    }));
    assert.ok(within(root, paths.userData) && within(root, paths.home));

    await progress("wait-for-window");
    page = await waitForDesktopWindow(application, safeCapture, 600000, () =>
      startupFailed(path.join(root, "userData/diagnostics/electron-lifecycle.jsonl")),
    );
    await page.getByTestId("settings-shortcut").waitFor({ state: "visible", timeout: 180000 });
    await page.waitForFunction(
      async () => Boolean(await window.openclaw?.chat?.isConnected?.()),
      null,
      { timeout: 180000 },
    );

    page.on("pageerror", (err) => {
      if (pageErrors.length < 30) pageErrors.push(String(err).slice(0, 300));
    });
    page.on("console", (msg) => {
      const text = msg.text().slice(0, 300);
      if (msg.type() === "error" && consoleErrors.length < 30) {
        consoleErrors.push(text);
      } else if (msg.type() === "warning" && consoleWarnings.length < 30) {
        consoleWarnings.push(text);
      }
    });

    await installUxAndErrorObserver(page);
    assert.equal(
      path.resolve(await page.evaluate(() => window.openclaw.config.getStateDir())),
      path.join(root, "state"),
    );

    const localeSetting = await page.evaluate(
      async () => (await window.openclaw.settings.get())?.language ?? null,
    );
    await checkpoint("isolated", {
      ok: localeSetting === (task.language ?? "zh-CN"),
      language: localeSetting,
      appSha256: await hashFile(config.appPath),
    });

    // 1. Verify completely clean fresh-user state (no llama-cpp plugin, config, or GGUF)
    await progress("verify-initial-clean");
    const initialCap = await page.evaluate(() => window.openclaw.model.local.getCapabilities());
    const initialSnap = await page.evaluate(() => window.openclaw.model.local.getSnapshot());
    const initialDisk = await readLocalModelDiskState(root, expectedCacheFile);
    const initialCleanOk =
      initialCap?.ok === true &&
      initialCap.value.supported === true &&
      initialCap.value.mutable === true &&
      initialCap.value.plugin.installed === false &&
      initialCap.value.plugin.enabled === false &&
      initialSnap?.ok === true &&
      initialSnap.value.models.length === 0 &&
      !initialDisk.hasProviderConfig &&
      !initialDisk.extensionInstalled &&
      initialDisk.ggufFiles.length === 0;
    await checkpoint("initial-clean", {
      ok: initialCleanOk,
      supported: initialCap?.ok ? initialCap.value.supported : false,
      mutable: initialCap?.ok ? initialCap.value.mutable : false,
      canInstall: initialCap?.ok ? initialCap.value.plugin.canInstall : false,
      pluginInstalled: initialCap?.ok ? initialCap.value.plugin.installed : null,
      pluginEnabled: initialCap?.ok ? initialCap.value.plugin.enabled : null,
      catalogCount: initialSnap?.ok ? (initialSnap.value.catalog?.length ?? 0) : 0,
      hasProviderConfig: initialDisk.hasProviderConfig,
      extensionInstalled: initialDisk.extensionInstalled,
      ggufCount: initialDisk.ggufFiles.length,
    });
    assert.ok(initialCleanOk, "INITIAL_LOCAL_MODEL_STATE_NOT_CLEAN");

    // 2. Open Settings -> Models -> Local Model catalog (zh-CN)
    await progress("open-local-model-catalog");
    await page.getByTestId("settings-shortcut").click();
    await page
      .locator(".settings-menu-item")
      .filter({ hasText: /模型|Models/ })
      .click();
    const localToggle = page.getByTestId("add-local-model");
    await localToggle.waitFor({ state: "visible", timeout: 30000 });
    await localToggle.click();

    await page.getByTestId("fixed-local-models").waitFor({ state: "visible", timeout: 30000 });
    const targetModelButton = page.locator(`button[data-model-ref="${targetModelRef}"]`);
    await targetModelButton.waitFor({ state: "visible", timeout: 30000 });
    // Wait briefly for hardware detection to populate RAM + CPU/GPU summary.
    await page
      .locator(".machine-memory")
      .waitFor({ state: "visible", timeout: 15000 })
      .catch(() => {});

    const catalogInfo = await page.evaluate((modelRef) => {
      const summary =
        document.querySelector(".machine-summary")?.textContent?.replace(/\s+/g, " ").trim() ?? "";
      const recommended =
        document.querySelector('[data-testid="recommended-local-model"] h3')?.textContent?.trim() ??
        null;
      const modelButtons = [...document.querySelectorAll("[data-model-ref]")].map((btn) => ({
        modelRef: btn.getAttribute("data-model-ref"),
        label: btn.textContent?.trim() ?? "",
        disabled: btn.disabled,
      }));
      const targetBtn = modelButtons.find((item) => item.modelRef === modelRef) ?? null;
      return {
        hardwareSummary: summary,
        recommendedModelName: recommended,
        modelCount: modelButtons.length,
        targetButton: targetBtn,
        hasChineseHeading: /本地模型/.test(
          document.querySelector("#local-model-title")?.textContent ?? "",
        ),
      };
    }, targetModelRef);
    const catalogAudit = await auditDialogUx(
      page,
      "catalog-opened",
      ".local-model-panel",
      `button[data-model-ref="${targetModelRef}"]`,
      { inline: true },
    );
    uxAudits.push(catalogAudit);
    await safeCapture(page, "catalog-opened", { catalogInfo, catalogAudit });
    // Scroll the inline catalog panel into view so screenshots show all 4 model cards + disk notice.
    await page.locator(".local-model-panel").scrollIntoViewIfNeeded();
    await delay(200);
    await safeCapture(page, "catalog-scrolled", { catalogInfo });
    await checkpoint("catalog-opened", {
      ok:
        catalogInfo.hasChineseHeading === true &&
        catalogInfo.modelCount >= 4 &&
        Boolean(catalogInfo.targetButton) &&
        catalogInfo.targetButton.disabled === false &&
        catalogAudit.present === true &&
        !catalogAudit.clippedByViewport &&
        !catalogAudit.horizontalOverflow &&
        catalogAudit.untranslatedKeys.length === 0,
      ...catalogInfo,
      audit: catalogAudit,
    });

    // 3. Click download on recommended 4B local model, observe every modal & UX transition
    await progress("install-and-download-local-model");
    const installStartedAt = Date.now();
    await targetModelButton.click();

    // Measure time until first visible feedback (download dialog, capability review, or busy button).
    await waitFor(
      () =>
        page.evaluate((modelRef) => {
          const btn = document.querySelector(`button[data-model-ref="${modelRef}"]`);
          const dl = document.querySelector(".download-overlay");
          const consent = document.querySelector('[data-testid="provider-setup"]');
          return {
            busyAttr: btn?.getAttribute("aria-busy") === "true",
            downloadVisible: Boolean(dl && dl.getBoundingClientRect().height > 0),
            consentVisible: Boolean(consent && consent.getBoundingClientRect().height > 0),
          };
        }, targetModelRef),
      (s) => s.busyAttr || s.downloadVisible || s.consentVisible,
      15000,
      50,
    );
    const firstFeedbackMs = Date.now() - installStartedAt;

    let providerConsentShown = false;
    let providerConsentConfirmed = false;
    let downloadConsentShown = false;
    let downloadConsentConfirmed = false;
    let capturedRuntimeInstall = false;
    let capturedRuntimeDownload = false;
    let capturedDownloadProgress = false;
    let capturedActivating = false;

    const installTimeoutMs = 2100000; // 35 minutes ceiling for ~3.1 GB cold download + verification
    const deadline = Date.now() + installTimeoutMs;
    while (Date.now() < deadline) {
      // Fail fast if any fatal error appeared in the dialog or local model operation.
      const fatalCheck = await page.evaluate(() => {
        const panelErr =
          document
            .querySelector(".download-panel .error, .local-model-panel .error")
            ?.textContent?.trim() ?? null;
        const opErr = window.__harborLocalUx?.operationErrors?.[0] ?? null;
        return { panelErr, opErr };
      });
      if (fatalCheck.panelErr || fatalCheck.opErr) {
        throw new Error(
          `LOCAL_MODEL_INSTALL_ERROR:${fatalCheck.panelErr || fatalCheck.opErr?.error || fatalCheck.opErr?.phase}`,
        );
      }

      // Branch A: Plugin capability review appeared
      const providerSetupVisible = await page
        .getByTestId("provider-permissions")
        .isVisible()
        .catch(() => false);
      if (providerSetupVisible && !providerConsentConfirmed) {
        providerConsentShown = true;
        const consentAudit = await auditDialogUx(
          page,
          "provider-consent",
          '[data-testid="provider-setup"]',
          '[data-testid="provider-install"]',
        );
        uxAudits.push(consentAudit);
        await safeCapture(page, "provider-consent", { consentAudit });
        await page.getByTestId("provider-install").click();
        providerConsentConfirmed = true;
        await delay(400);
        continue;
      }

      // Branch B: Download consent dialog appeared
      const downloadConfirmVisible = await page
        .getByTestId("confirm-local-download")
        .isVisible()
        .catch(() => false);
      if (downloadConfirmVisible && !downloadConsentConfirmed) {
        downloadConsentShown = true;
        const dlConsentAudit = await auditDialogUx(
          page,
          "download-consent",
          ".download-panel",
          '[data-testid="confirm-local-download"]',
        );
        uxAudits.push(dlConsentAudit);
        await safeCapture(page, "download-consent", { dlConsentAudit });
        await page.getByTestId("confirm-local-download").click();
        downloadConsentConfirmed = true;
        await delay(400);
        continue;
      }

      // Branch C: Download / runtime installation overlay visible
      const downloadPanelVisible = await page
        .locator(".download-panel")
        .isVisible()
        .catch(() => false);
      if (downloadPanelVisible) {
        const progressState = await page.evaluate(() => {
          const label =
            document.querySelector(".download-panel .progress-label")?.textContent?.trim() ?? "";
          const hasDeterminate = Boolean(
            document.querySelector(".download-panel .progress-track.determinate"),
          );
          const metrics =
            document
              .querySelector('[data-testid="local-download-progress"]')
              ?.textContent?.replace(/\s+/g, " ")
              .trim() ?? "";
          return { label, hasDeterminate, metrics };
        });
        if (!capturedRuntimeInstall && /安装|准备|正在/.test(progressState.label)) {
          const rtAudit = await auditDialogUx(
            page,
            "download-installing-runtime",
            ".download-panel",
            ".download-panel .actions button",
          );
          uxAudits.push(rtAudit);
          await safeCapture(page, "download-installing-runtime", { progressState, rtAudit });
          capturedRuntimeInstall = true;
        }
        if (
          !capturedRuntimeDownload &&
          /Downloading|runtime/i.test(progressState.metrics) &&
          !progressState.hasDeterminate
        ) {
          const rtDlAudit = await auditDialogUx(
            page,
            "download-runtime-progress",
            ".download-panel",
            ".download-panel .actions button",
          );
          uxAudits.push(rtDlAudit);
          await safeCapture(page, "download-runtime-progress", { progressState, rtDlAudit });
          capturedRuntimeDownload = true;
        }
        if (!capturedDownloadProgress && progressState.hasDeterminate) {
          const progAudit = await auditDialogUx(
            page,
            "download-progress",
            ".download-panel",
            ".download-panel .actions button",
          );
          uxAudits.push(progAudit);
          await safeCapture(page, "download-progress", { progressState, progAudit });
          capturedDownloadProgress = true;
        }
        if (
          !capturedActivating &&
          /切换|选择|就绪|验证|激活|应用/.test(progressState.label) &&
          !progressState.hasDeterminate
        ) {
          const actAudit = await auditDialogUx(
            page,
            "model-activating",
            ".download-panel",
            ".download-panel .actions button",
          );
          uxAudits.push(actAudit);
          await safeCapture(page, "model-activating", { progressState, actAudit });
          capturedActivating = true;
        }
        await delay(750);
        continue;
      }

      // Check completion: overlay gone & primary model switched to targetModelRef
      const diskNow = await readLocalModelDiskState(root, expectedCacheFile);
      if (diskNow.primary === targetModelRef && diskNow.targetGgufPresent) {
        const capNow = await page.evaluate(() => window.openclaw.model.local.getCapabilities());
        const snapNow = await page.evaluate(() => window.openclaw.model.local.getSnapshot());
        const targetSnap = snapNow?.ok
          ? snapNow.value.models.find((m) => m.modelRef === targetModelRef)
          : null;
        if (
          capNow?.ok &&
          capNow.value.plugin.installed &&
          capNow.value.plugin.enabled &&
          snapNow?.ok &&
          snapNow.value.configuredModel === targetModelRef &&
          targetSnap?.fileStatus === "present"
        ) {
          break;
        }
      }
      await delay(750);
    }

    const installDurationMs = Date.now() - installStartedAt;
    const afterInstallDisk = await readLocalModelDiskState(root, expectedCacheFile);
    const afterInstallCap = await page.evaluate(() =>
      window.openclaw.model.local.getCapabilities(),
    );
    const afterInstallSnap = await page.evaluate(() => window.openclaw.model.local.getSnapshot());
    const targetInstalledOk =
      afterInstallDisk.primary === targetModelRef &&
      afterInstallDisk.hasProviderConfig === true &&
      afterInstallDisk.extensionInstalled === true &&
      afterInstallDisk.targetGgufPresent === true &&
      (!expectedDownloadBytes || afterInstallDisk.targetGgufSize === expectedDownloadBytes) &&
      afterInstallCap?.ok === true &&
      afterInstallCap.value.plugin.installed === true &&
      afterInstallCap.value.plugin.enabled === true &&
      afterInstallSnap?.ok === true &&
      afterInstallSnap.value.configuredModel === targetModelRef;

    await safeCapture(page, "model-installed", {
      targetModelRef,
      installDurationMs,
      firstFeedbackMs,
      afterInstallDisk,
    });
    await checkpoint("install-and-download", {
      ok: targetInstalledOk,
      targetModelRef,
      installDurationMs,
      firstFeedbackMs,
      providerConsentShown,
      providerConsentConfirmed,
      downloadConsentShown,
      downloadConsentConfirmed,
      primaryModel: afterInstallDisk.primary,
      extensionInstalled: afterInstallDisk.extensionInstalled,
      targetGgufPresent: afterInstallDisk.targetGgufPresent,
      targetGgufSize: afterInstallDisk.targetGgufSize,
      ggufFileCount: afterInstallDisk.ggufFiles.length,
      pluginVersion: afterInstallCap?.ok ? (afterInstallCap.value.plugin.version ?? null) : null,
    });
    assert.ok(targetInstalledOk, "LOCAL_MODEL_INSTALL_VERIFICATION_FAILED");

    const defaultModelLabel = await page
      .locator(".model-picker-select")
      .textContent()
      .then((text) => text?.replace(/\s+/g, " ").trim() ?? "")
      .catch(() => "");

    // 4. Navigate to ChatView and verify real local model inference (2 turns: cold load + warm follow-up)
    await progress("chat-with-local-model");
    await page.locator(".sp-create-btn").click();
    await page.locator(".home-input-box textarea").waitFor({ state: "visible", timeout: 30000 });

    const verifyToken = `LOCAL-${randomUUID().slice(0, 6).toUpperCase()}`;
    const turn1 = await sendLocalChatTurn(page, {
      prompt: `请只原样回复下面这个验证码，不要输出任何其他解释：${verifyToken}`,
      waitTimeoutMs: 420000,
    });
    const turn2 = await sendLocalChatTurn(page, {
      prompt: "12 加 23 等于多少？请只回复一个阿拉伯数字。",
      waitTimeoutMs: 420000,
    });

    const tokenMatched = turn1.assistantText.includes(verifyToken);
    const mathMatched = /\b35\b/.test(turn2.assistantText);
    const localModelUsed =
      turn1.sessionModelRef === targetModelRef && turn2.sessionModelRef === targetModelRef;
    const chatOk =
      turn1.finalState === "final" &&
      turn2.finalState === "final" &&
      tokenMatched &&
      mathMatched &&
      localModelUsed;

    await safeCapture(page, "local-chat-verified", {
      defaultModelLabel,
      turn1DurationMs: turn1.durationMs,
      turn2DurationMs: turn2.durationMs,
      sessionModelRef: turn1.sessionModelRef,
      conversation: {
        user: `${turn1.userText}\n\n${turn2.userText}`,
        assistant: `${turn1.assistantText}\n\n---\n\n${turn2.assistantText}`,
      },
    });
    await checkpoint("local-chat-verified", {
      ok: chatOk,
      defaultModelLabel,
      sessionKey: turn2.sessionKey,
      sessionModelRef: turn1.sessionModelRef,
      turn1RunId: turn1.runId,
      turn1FinalState: turn1.finalState,
      turn1DurationMs: turn1.durationMs,
      tokenMatched,
      turn2RunId: turn2.runId,
      turn2FinalState: turn2.finalState,
      turn2DurationMs: turn2.durationMs,
      mathMatched,
    });
    assert.ok(chatOk, "LOCAL_MODEL_CHAT_FAILED");

    // 5. Return to Settings -> Models -> Local Model and remove the local model connection
    await progress("remove-local-model-provider");
    await page.getByTestId("settings-shortcut").click();
    await page
      .locator(".settings-menu-item")
      .filter({ hasText: /模型|Models/ })
      .click();
    const removeBtn = page.getByTestId("remove-provider-llama-cpp");
    const alreadyExpanded = await removeBtn.isVisible().catch(() => false);
    if (!alreadyExpanded) {
      await page.getByTestId("add-local-model").click();
      await removeBtn.waitFor({ state: "visible", timeout: 30000 });
    }
    await removeBtn.scrollIntoViewIfNeeded();
    await delay(200);
    await safeCapture(page, "local-panel-installed", {
      removeButtonText: (await removeBtn.textContent())?.trim() ?? "",
    });
    await removeBtn.click();

    const confirmBox = page.locator(".el-message-box");
    await confirmBox.waitFor({ state: "visible", timeout: 15000 });
    const removeDialogAudit = await auditDialogUx(
      page,
      "remove-confirm-dialog",
      ".el-message-box",
      ".el-message-box__btns .el-button--primary",
    );
    uxAudits.push(removeDialogAudit);
    await safeCapture(page, "remove-confirm-dialog", { removeDialogAudit });

    await page.locator(".el-message-box__btns .el-button--primary").click();
    await page.locator(".el-message--success").waitFor({ state: "visible", timeout: 60000 });
    await confirmBox.waitFor({ state: "hidden", timeout: 15000 }).catch(() => {});

    const afterRemoveDisk = await waitFor(
      () => readLocalModelDiskState(root, expectedCacheFile),
      (disk) =>
        disk.hasProviderConfig === false &&
        disk.pluginEnabledInConfig === false &&
        !(typeof disk.primary === "string" && disk.primary.startsWith("llama-cpp/")),
      60000,
      500,
    );
    const afterRemoveCap = await page.evaluate(() => window.openclaw.model.local.getCapabilities());
    const wsStillConnected = await waitFor(
      () => page.evaluate(() => window.openclaw.chat.isConnected()),
      (connected) => connected === true,
      30000,
      500,
    ).catch(() => false);
    const removeOk =
      afterRemoveDisk.hasProviderConfig === false &&
      afterRemoveDisk.pluginEnabledInConfig === false &&
      !(
        typeof afterRemoveDisk.primary === "string" &&
        afterRemoveDisk.primary.startsWith("llama-cpp/")
      ) &&
      afterRemoveCap?.ok === true &&
      afterRemoveCap.value.plugin.enabled === false &&
      wsStillConnected === true;

    await safeCapture(page, "provider-removed", {
      afterRemoveDisk,
      wsStillConnected,
    });
    await checkpoint("provider-removed", {
      ok: removeOk,
      hasProviderConfig: afterRemoveDisk.hasProviderConfig,
      pluginEnabledInConfig: afterRemoveDisk.pluginEnabledInConfig,
      primaryAfterRemove: afterRemoveDisk.primary,
      capabilityPluginEnabled: afterRemoveCap?.ok ? afterRemoveCap.value.plugin.enabled : null,
      ggufPreservedOnDisk: afterRemoveDisk.targetGgufPresent,
      wsStillConnected: wsStillConnected === true,
      audit: removeDialogAudit,
    });
    assert.ok(removeOk, "LOCAL_MODEL_REMOVE_FAILED");

    // 6. Harvest full UX & Zero-Error telemetry
    await progress("collect-ux-audit");
    const uxSnapshot = await page.evaluate(() => {
      const state = window.__harborLocalUx;
      state?.dispose?.();
      return {
        operations: state?.operations ?? [],
        operationErrors: state?.operationErrors ?? [],
        modalEvents: state?.modalEvents ?? [],
        uiErrors: state?.uiErrors ?? [],
        uiSuccessToasts: state?.uiSuccessToasts ?? [],
        progressSamples: state?.progressSamples ?? [],
        stackedBackdropEvents: state?.stackedBackdropEvents ?? 0,
        maxStallMs: state?.maxStallMs ?? 0,
        maxStallLabel: state?.maxStallLabel ?? "",
      };
    });
    const lifecycleFile = path.join(root, "userData/diagnostics/electron-lifecycle.jsonl");
    const lifecycleEvents = parseLifecycleEvents(
      await fs.readFile(lifecycleFile, "utf8").catch(() => ""),
    );
    const unexpectedGatewayExits = lifecycleEvents.filter(
      (entry) => entry.event === "gateway-exit",
    ).length;
    const timelineAnalysis = analyzeModalUxTimeline(
      uxSnapshot.modalEvents,
      uxSnapshot.progressSamples,
    );

    const viewportClips = uxAudits.filter((a) => a.present && a.clippedByViewport).length;
    const horizontalOverflows = uxAudits.filter((a) => a.present && a.horizontalOverflow).length;
    const untranslatedKeyCount = uxAudits.reduce(
      (sum, a) => sum + (Array.isArray(a.untranslatedKeys) ? a.untranslatedKeys.length : 0),
      0,
    );
    const rawTechnicalErrorCount = uxAudits.filter((a) => a.hasRawTechnicalError).length;

    const uxWarnings = [];
    if (timelineAnalysis.flickerCount > 0) {
      uxWarnings.push(`modal-flicker:${timelineAnalysis.flickerCount}`);
    }
    if (firstFeedbackMs > 500) {
      uxWarnings.push(`slow-first-feedback:${firstFeedbackMs}ms`);
    }
    if (uxSnapshot.maxStallMs > 30000) {
      uxWarnings.push(`progress-stall:${Math.round(uxSnapshot.maxStallMs / 1000)}s`);
    }
    if (!timelineAnalysis.determinateSeen) {
      uxWarnings.push("no-determinate-download-progress");
    }
    if (!timelineAnalysis.percentMonotonic) {
      uxWarnings.push("non-monotonic-progress-percent");
    }
    const englishProgressSample = uxSnapshot.progressSamples.find((s) =>
      /\b(?:Downloading|Installing|Verifying|Loading)\s+[A-Za-z0-9._-]+/i.test(
        `${s.label ?? ""} ${s.metricsText ?? ""}`,
      ),
    );
    if (englishProgressSample) {
      uxWarnings.push(
        `english-progress-leak:${(englishProgressSample.metricsText || englishProgressSample.label).slice(0, 60)}`,
      );
    }
    const zeroGbSample = uxSnapshot.progressSamples.find((s) =>
      /0\.0\s*\/\s*0\.0\s*GB/i.test(s.metricsText ?? ""),
    );
    if (zeroGbSample) {
      uxWarnings.push(`zero-gb-progress-format:${zeroGbSample.metricsText.slice(0, 60)}`);
    }
    if (mainProcessLogs.some((line) => /session title generation timed out/i.test(line))) {
      uxWarnings.push("main-process-session-title-timeout-on-local-cpu");
    }
    for (const audit of uxAudits) {
      if (audit.inline && audit.belowViewportFold) {
        uxWarnings.push(`inline-panel-below-fold:${audit.screen}`);
      }
      if (audit.englishSentenceLeak) {
        uxWarnings.push(`english-leak:${audit.screen}:${audit.englishSentenceLeak.slice(0, 40)}`);
      }
      if (audit.verticalScrollNeeded) {
        uxWarnings.push(`vertical-scroll:${audit.screen}`);
      }
      if (audit.primaryActionFound && !audit.primaryVisibleInViewport) {
        uxWarnings.push(`primary-offscreen:${audit.screen}`);
      }
    }

    const zeroErrorsOk =
      pageErrors.length === 0 &&
      consoleErrors.length === 0 &&
      uxSnapshot.uiErrors.length === 0 &&
      uxSnapshot.operationErrors.length === 0 &&
      unexpectedGatewayExits === 0;
    const layoutCriticalOk =
      viewportClips === 0 &&
      horizontalOverflows === 0 &&
      untranslatedKeyCount === 0 &&
      rawTechnicalErrorCount === 0 &&
      uxSnapshot.stackedBackdropEvents === 0;

    await checkpoint("ux-audit", {
      ok: zeroErrorsOk && layoutCriticalOk,
      errors: {
        pageErrorCount: pageErrors.length,
        pageErrors: pageErrors.slice(0, 10),
        consoleErrorCount: consoleErrors.length,
        consoleErrors: consoleErrors.slice(0, 10),
        consoleWarningCount: consoleWarnings.length,
        uiErrorCount: uxSnapshot.uiErrors.length,
        uiErrors: uxSnapshot.uiErrors.slice(0, 10),
        uiSuccessToasts: uxSnapshot.uiSuccessToasts.slice(0, 10),
        operationErrorCount: uxSnapshot.operationErrors.length,
        operationErrors: uxSnapshot.operationErrors.slice(0, 10),
        unexpectedGatewayExits,
      },
      layout: {
        viewportClips,
        horizontalOverflows,
        untranslatedKeyCount,
        rawTechnicalErrorCount,
        stackedBackdropEvents: uxSnapshot.stackedBackdropEvents,
      },
      ux: {
        firstFeedbackMs,
        maxStallSec: Math.round((uxSnapshot.maxStallMs / 1000) * 10) / 10,
        maxStallLabel: uxSnapshot.maxStallLabel,
        ...timelineAnalysis,
        modalEvents: uxSnapshot.modalEvents,
        operationPhaseCount: uxSnapshot.operations.length,
        audits: uxAudits,
        warnings: uxWarnings,
      },
    });
  } catch (error) {
    operationError = error;
    if (page && !page.isClosed()) {
      const diag = await page
        .evaluate(async () => {
          const ux = window.__harborLocalUx;
          const cap = await window.openclaw?.model?.local?.getCapabilities?.().catch(() => null);
          const op = await window.openclaw?.model?.local?.getOperation?.().catch(() => null);
          return {
            url: location.hash,
            wsConnected: Boolean(await window.openclaw?.chat?.isConnected?.().catch(() => false)),
            capabilities: cap,
            operation: op,
            uiErrors: ux?.uiErrors ?? [],
            operationErrors: ux?.operationErrors ?? [],
            modalEvents: ux?.modalEvents ?? [],
            lastProgress: (ux?.progressSamples ?? []).slice(-5),
          };
        })
        .catch(() => ({ diagUnavailable: true }));
      diag.pageErrors = pageErrors;
      diag.consoleErrors = consoleErrors;
      diag.mainProcessLogs = mainProcessLogs.slice(-30);
      await safeCapture(page, "failure", {
        errorName: error?.name ?? "Error",
        errorMessage: String(error?.message ?? "").slice(0, 240),
        diag,
      }).catch(() => {});
      await checkpoint(
        "failure-diag",
        sanitize({
          ok: false,
          errorName: error?.name ?? "Error",
          errorMessage: String(error?.message ?? "").slice(0, 240),
          diag,
        }),
      ).catch(() => {});
    } else if (mainProcessLogs.length > 0) {
      await checkpoint(
        "failure-diag",
        sanitize({
          ok: false,
          errorName: error?.name ?? "Error",
          diag: { pageUnavailable: true, mainProcessLogs: mainProcessLogs.slice(-30) },
        }),
      ).catch(() => {});
    }
    throw error;
  } finally {
    await progress("cleanup");
    const closed = await closeOwnedDesktop(application, ownedChild, root);
    if (closed.ok) {
      await checkpoint("cleanup", { ok: true, forced: closed.forced });
    } else if (!operationError) {
      await checkpoint("cleanup", { ok: false, forced: closed.forced });
      throw new Error("DESKTOP_CLEANUP_FAILED");
    } else {
      await checkpoint("cleanup", { ok: false, forced: closed.forced });
    }
  }
}
