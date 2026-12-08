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

const within = (root, candidate) => {
  const relative = path.relative(root, candidate);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative);
};

const hashFile = async (file) =>
  createHash("sha256")
    .update(await fs.readFile(file))
    .digest("hex");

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

async function waitFor(read, predicate, timeout = 120000, interval = 400) {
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

async function readCloudProviderDiskState(root, providerKey) {
  const configPath = path.join(root, "state", "openclaw.json");
  const parsed = JSON.parse(await fs.readFile(configPath, "utf8"));
  const primary =
    typeof parsed?.agents?.defaults?.model === "string"
      ? parsed.agents.defaults.model
      : (parsed?.agents?.defaults?.model?.primary ?? null);
  const providerConfig = parsed?.models?.providers?.[providerKey] ?? null;
  const rawModels = Array.isArray(providerConfig?.models) ? providerConfig.models : [];
  const models = rawModels
    .map((entry) => (typeof entry?.id === "string" ? entry.id : null))
    .filter(Boolean);
  const primaryModelId =
    typeof primary === "string" && primary.startsWith(`${providerKey}/`)
      ? primary.slice(providerKey.length + 1)
      : null;
  const primaryModelEntry = primaryModelId
    ? (rawModels.find(
        (entry) =>
          typeof entry?.id === "string" && entry.id.toLowerCase() === primaryModelId.toLowerCase(),
      ) ?? null)
    : null;
  const primaryThinking =
    typeof primary === "string"
      ? (parsed?.agents?.defaults?.models?.[primary]?.params?.thinking ?? null)
      : null;
  return {
    primary,
    hasProviderConfig: Boolean(providerConfig),
    api: typeof providerConfig?.api === "string" ? providerConfig.api : null,
    baseUrl: typeof providerConfig?.baseUrl === "string" ? providerConfig.baseUrl : null,
    hasApiKey:
      typeof providerConfig?.apiKey === "string" && providerConfig.apiKey.trim().length > 0,
    configuredModelIds: models,
    primaryThinking: typeof primaryThinking === "string" ? primaryThinking : null,
    primaryContextTokens:
      typeof primaryModelEntry?.contextTokens === "number" ? primaryModelEntry.contextTokens : null,
  };
}

async function installUxAndErrorObserver(page) {
  await page.evaluate(() => {
    window.__harborCloudUx?.dispose?.();
    const state = {
      startedAt: Date.now(),
      uiErrors: [],
      uiSuccessToasts: [],
      stackedBackdropEvents: 0,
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
    const sample = () => {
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
        ".model-setup-panel .error-msg",
        ".provider-error",
        ".connection-error",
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
            state.uiErrors.push({ at: Date.now(), selector, text });
          }
        }
      }

      const backdropSelectors = [
        ".model-setup-overlay:not(.model-setup-inline)",
        ".el-overlay-message-box",
      ];
      const activeBackdrops = backdropSelectors.filter((selector) => isVisible(selector)).length;
      if (activeBackdrops > 1) state.stackedBackdropEvents += 1;
    };

    const mutationObserver = new MutationObserver(sample);
    mutationObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "style", "disabled"],
    });
    const timer = window.setInterval(sample, 500);
    sample();

    state.dispose = () => {
      window.clearInterval(timer);
      mutationObserver.disconnect();
    };
    window.__harborCloudUx = state;
  });
}

async function auditSurfaceUx(page, screenName, selector, primarySelector, options = {}) {
  const isInline = options.inline === true;
  return page.evaluate(
    ({ screenName, selector, primarySelector, isInline }) => {
      const el = document.querySelector(selector);
      if (!el) return { screen: screenName, selector, inline: isInline, present: false };
      const rect = el.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const text = (el.textContent || "").replace(/\s+/g, " ").trim();
      const untranslatedMatches =
        text.match(/\b(?:modelSetup|modelManager|localModel|settings)\.[a-zA-Z0-9_.]+\b/g) ?? [];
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
      const rawStackPattern =
        /\b(?:TypeError|ReferenceError|RangeError|ENOENT|ECONNREFUSED|at\s+\w+\s*\()\b/;
      const hasRawTechnicalError = rawStackPattern.test(text);
      const hasChineseCopy = /[\u4e00-\u9fff]/.test(text);
      const strippedText = text
        .replace(/https?:\/\/[^\s]+/gi, "")
        .replace(/Qwen\d*(?:\.\d+)?(?:-[A-Za-z0-9._-]+)?|MiniMax(?:-[A-Za-z0-9._-]+)?/gi, "")
        .replace(/API\s*Key|Base\s*URL|OpenClaw|MicroClaw|OpenAI|GitHub\s*Copilot|sk-\.{3}/gi, "");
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
        clippedByViewport: isInline ? horizontalClipped : horizontalClipped || verticalClipped,
        belowViewportFold: rect.bottom > vh + 2,
        horizontalOverflow: el.scrollWidth > el.clientWidth + 2,
        verticalScrollNeeded: el.scrollHeight > el.clientHeight + 2,
        primaryActionFound: Boolean(primaryEl),
        primaryVisibleInViewport,
        primaryDisabled: Boolean(primaryEl?.disabled),
        primaryText: primaryEl?.textContent?.replace(/\s+/g, " ").trim().slice(0, 80) ?? null,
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

async function sendCloudChatTurn(page, { prompt, waitTimeoutMs = 180000 }) {
  const startedAt = Date.now();
  await page.evaluate(() => {
    const previous = window.__harborCloudTurn;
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
    window.__harborCloudTurn = record;
  });

  await page.locator(".home-input-box textarea").fill(prompt);
  const sendBtn = page.locator(".home-input-send:not(.home-input-send--stop)");
  await sendBtn.waitFor({ state: "visible", timeout: 30000 });
  await sendBtn.click();
  await page.waitForFunction(() => Boolean(window.__harborCloudTurn?.runId), null, {
    timeout: 60000,
  });
  await page.waitForFunction(() => Boolean(window.__harborCloudTurn?.final), null, {
    timeout: waitTimeoutMs,
  });

  const observed = await bounded(
    page.evaluate(async () => {
      const record = window.__harborCloudTurn;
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
    "CLOUD_CHAT_HISTORY_TIMEOUT",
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

export function chooseDiscoveredModel(
  availableModelRefs,
  providerKey,
  preferredIds = [],
  override,
) {
  const prefix = `${providerKey}/`;
  const candidates = (availableModelRefs ?? []).filter(
    (entry) =>
      entry &&
      typeof entry.modelRef === "string" &&
      entry.modelRef.startsWith(prefix) &&
      entry.disabled !== true,
  );
  if (!candidates.length) return null;
  if (typeof override === "string" && override.trim()) {
    const normalized = override.startsWith(prefix)
      ? override.trim()
      : `${prefix}${override.trim()}`;
    const exact = candidates.find(
      (entry) => entry.modelRef.toLowerCase() === normalized.toLowerCase(),
    );
    if (exact) return exact.modelRef;
  }
  for (const preferred of preferredIds) {
    const expected = preferred.startsWith(prefix) ? preferred : `${prefix}${preferred}`;
    const exact = candidates.find(
      (entry) => entry.modelRef.toLowerCase() === expected.toLowerCase(),
    );
    if (exact) return exact.modelRef;
  }
  // Allow dated snapshot variants of preferred low-cost flash models (e.g. qwen3.8-flash-2026-...).
  for (const preferred of preferredIds) {
    const expected = (
      preferred.startsWith(prefix) ? preferred : `${prefix}${preferred}`
    ).toLowerCase();
    const snapshot = candidates.find((entry) =>
      entry.modelRef.toLowerCase().startsWith(`${expected}-`),
    );
    if (snapshot) return snapshot.modelRef;
  }
  const lowCost = candidates.find((entry) =>
    /(?:flash|turbo|highspeed|mini|lite)/i.test(entry.modelRef.slice(prefix.length)),
  );
  if (lowCost) return lowCost.modelRef;
  return candidates[0].modelRef;
}

export async function executeCloudModelLifecycle(
  config,
  work,
  checkpoint,
  progress,
  capture,
  task,
) {
  const { _electron } = await import("playwright");
  assert.equal(task.family, "cloud-model");
  assert.ok(path.isAbsolute(work));
  const root = path.join(work, "profile");
  await progress("prepare-profile");

  const providerKey = task.providerKey;
  const providerConfig = config?.[providerKey] ?? {};
  const apiKey = typeof providerConfig.apiKey === "string" ? providerConfig.apiKey.trim() : "";
  assert.ok(apiKey.length > 0, `MISSING_${providerKey.toUpperCase()}_API_KEY`);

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

  const secretValues = [apiKey, config.model?.apiKey].filter(Boolean);
  const sanitize = (value) => JSON.parse(redactCredentials(JSON.stringify(value), secretValues));
  const safeCapture = (page, name, facts) => capture(page, name, sanitize(facts));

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
        const safeLine = redactCredentials(trimmed.slice(0, 260), secretValues);
        if (mainProcessLogs.length >= 100) mainProcessLogs.shift();
        mainProcessLogs.push(`${prefix}${safeLine}`);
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
      if (pageErrors.length < 30) {
        pageErrors.push(redactCredentials(String(err).slice(0, 300), secretValues));
      }
    });
    page.on("console", (msg) => {
      const text = redactCredentials(msg.text().slice(0, 300), secretValues);
      if (msg.type() === "error" && consoleErrors.length < 30) consoleErrors.push(text);
      else if (msg.type() === "warning" && consoleWarnings.length < 30) consoleWarnings.push(text);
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
      providerKey,
      appSha256: await hashFile(config.appPath),
    });

    // 1. Open Settings -> Models and verify clean unconfigured state for providerKey
    await progress("verify-initial-clean");
    await page.getByTestId("settings-shortcut").click();
    await page
      .locator(".settings-menu-item")
      .filter({ hasText: /模型|Models/ })
      .click();
    const providerCard = page.locator(`section.provider-card[data-provider="${providerKey}"]`);
    await providerCard.waitFor({ state: "visible", timeout: 30000 });

    const initialCardState =
      (await providerCard.locator(".provider-state").textContent())?.trim() ?? "";
    const initialDisk = await readCloudProviderDiskState(root, providerKey);
    const initialCleanOk =
      /未配置/.test(initialCardState) &&
      initialDisk.hasProviderConfig === false &&
      !(
        typeof initialDisk.primary === "string" && initialDisk.primary.startsWith(`${providerKey}/`)
      );

    await safeCapture(page, "initial-clean", {
      providerKey,
      initialCardState,
      initialDisk,
    });
    await checkpoint("initial-clean", {
      ok: initialCleanOk,
      providerKey,
      initialCardState,
      hasProviderConfig: initialDisk.hasProviderConfig,
      primaryBefore: initialDisk.primary,
    });
    assert.ok(initialCleanOk, "INITIAL_CLOUD_PROVIDER_STATE_NOT_CLEAN");

    // 2. Expand provider card and audit inline key-entry form UX
    await progress("open-provider-form");
    const manageToggle = page.getByTestId(`manage-provider-${providerKey}`);
    await manageToggle.click();
    const providerPanel = page.locator(`#provider-panel-${providerKey}`);
    await providerPanel.waitFor({ state: "visible", timeout: 30000 });
    await providerPanel.scrollIntoViewIfNeeded();
    await delay(200);

    const baseInput = providerPanel.locator('[data-testid="provider-base-field"] input');
    const keyInput = providerPanel.locator(
      '[data-testid="provider-key-field"] input[type="password"]',
    );
    const saveButton = providerPanel.locator(".key-actions button.primary-action");
    await keyInput.waitFor({ state: "visible", timeout: 15000 });

    const formInfo = {
      baseUrlValue: await baseInput.inputValue(),
      baseUrlDisabled: await baseInput.isDisabled(),
      hasSignupLink: await providerPanel.locator(".provider-api-key-link").isVisible(),
      hasConnectionHint: await providerPanel.getByTestId("provider-connection-hint").isVisible(),
      saveDisabledWhileEmpty: await saveButton.isDisabled(),
      saveLabel: ((await saveButton.textContent()) ?? "").trim(),
    };
    const formAudit = await auditSurfaceUx(
      page,
      "provider-form-opened",
      `#provider-panel-${providerKey} .model-setup-panel`,
      ".key-actions button.primary-action",
      { inline: true },
    );
    uxAudits.push(formAudit);
    await safeCapture(page, "provider-form-opened", { formInfo, formAudit });
    const formOk =
      formInfo.baseUrlValue === task.expectedBaseUrl &&
      formInfo.baseUrlDisabled === true &&
      formInfo.hasSignupLink === true &&
      formInfo.hasConnectionHint === true &&
      formInfo.saveDisabledWhileEmpty === true &&
      formAudit.present === true &&
      !formAudit.clippedByViewport &&
      !formAudit.horizontalOverflow &&
      formAudit.untranslatedKeys.length === 0;
    await checkpoint("provider-form-opened", {
      ok: formOk,
      ...formInfo,
      audit: formAudit,
    });
    assert.ok(formOk, "CLOUD_PROVIDER_FORM_CHECK_FAILED");

    // 3. Fill API key (masked in screenshots!) and verify & save connection
    await progress("connect-provider");
    const connectStartedAt = Date.now();
    await keyInput.fill(apiKey);
    await waitFor(
      () => saveButton.isDisabled(),
      (disabled) => disabled === false,
      10000,
      100,
    );
    await safeCapture(page, "provider-key-filled", { providerKey });
    await saveButton.click();

    await waitFor(
      async () => {
        const errorLocator = providerPanel.locator(".error-msg");
        const inlineError = (await errorLocator.count().catch(() => 0))
          ? await errorLocator
              .first()
              .textContent({ timeout: 500 })
              .then((txt) => txt?.trim() || "")
              .catch(() => "")
          : "";
        if (inlineError) {
          throw new Error(`PROVIDER_CONNECT_ERROR:${redactCredentials(inlineError, secretValues)}`);
        }
        const panelVisible = await providerPanel.isVisible().catch(() => false);
        const cardState =
          (
            await providerCard
              .locator(".provider-state")
              .textContent({ timeout: 1000 })
              .catch(() => "")
          )?.trim() ?? "";
        const disk = await readCloudProviderDiskState(root, providerKey);
        return { panelVisible, cardState, disk };
      },
      (s) =>
        !s.panelVisible &&
        /已配置连接/.test(s.cardState) &&
        s.disk.hasProviderConfig === true &&
        s.disk.hasApiKey === true,
      90000,
      500,
    );

    const connectDurationMs = Date.now() - connectStartedAt;
    const afterConnectDisk = await readCloudProviderDiskState(root, providerKey);
    const connectedCardState =
      (await providerCard.locator(".provider-state").textContent())?.trim() ?? "";
    const connectOk =
      /已配置连接/.test(connectedCardState) &&
      afterConnectDisk.hasProviderConfig === true &&
      afterConnectDisk.hasApiKey === true &&
      afterConnectDisk.baseUrl === task.expectedBaseUrl;

    await safeCapture(page, "provider-connected", {
      providerKey,
      connectDurationMs,
      connectedCardState,
      baseUrl: afterConnectDisk.baseUrl,
    });
    await checkpoint("provider-connected", {
      ok: connectOk,
      providerKey,
      connectDurationMs,
      connectedCardState,
      hasProviderConfig: afterConnectDisk.hasProviderConfig,
      hasApiKey: afterConnectDisk.hasApiKey,
      baseUrl: afterConnectDisk.baseUrl,
    });
    assert.ok(connectOk, "CLOUD_PROVIDER_CONNECT_FAILED");

    // 4. Open DefaultModelPicker, inspect live discovered models, and select a model as default
    await progress("select-default-model");
    const defaultPicker = page.getByTestId("default-model-picker");
    await defaultPicker.waitFor({ state: "visible", timeout: 30000 });
    await waitFor(
      async () => (await defaultPicker.getAttribute("aria-busy")) === "true",
      (busy) => busy === false,
      45000,
      300,
    );
    await defaultPicker.click();

    const groupTrigger = page.locator(`[data-provider-group="${providerKey}"]`);
    await groupTrigger.waitFor({ state: "visible", timeout: 30000 });
    const inspectCascadeMenu = () =>
      page.evaluate((key) => {
        const trigger = document.querySelector(`[data-provider-group="${key}"]`);
        const pickerPopper = document.querySelector(".model-picker-dialog");
        const popups = [...document.querySelectorAll(".model-cascade-popup")].map((el) => {
          const r = el.getBoundingClientRect();
          return {
            placement: el.getAttribute("data-popper-placement"),
            ariaHidden: el.getAttribute("aria-hidden"),
            display: window.getComputedStyle(el).display,
            rect: {
              top: Math.round(r.top),
              left: Math.round(r.left),
              width: Math.round(r.width),
              height: Math.round(r.height),
            },
            modelCount: el.querySelectorAll(`[data-model-ref^="${key}/"]`).length,
          };
        });
        const pickerRect = pickerPopper?.getBoundingClientRect();
        const triggerRect = trigger?.getBoundingClientRect();
        return {
          ariaExpanded: trigger?.getAttribute("aria-expanded") ?? null,
          submenuOpenClass: trigger?.classList.contains("submenu-open") ?? false,
          pickerRect: pickerRect
            ? {
                top: Math.round(pickerRect.top),
                left: Math.round(pickerRect.left),
                width: Math.round(pickerRect.width),
                height: Math.round(pickerRect.height),
              }
            : null,
          triggerRect: triggerRect
            ? {
                top: Math.round(triggerRect.top),
                left: Math.round(triggerRect.left),
                width: Math.round(triggerRect.width),
                height: Math.round(triggerRect.height),
              }
            : null,
          popups,
        };
      }, providerKey);

    if ((await groupTrigger.getAttribute("aria-expanded")) !== "true") {
      await groupTrigger.hover();
      await delay(150);
    }
    const diagAfterHover150 = await inspectCascadeMenu();
    await delay(250);
    const diagAfterHover400 = await inspectCascadeMenu();
    let cascadeHoverSelfClosed = false;
    if (diagAfterHover150.ariaExpanded === "true" && diagAfterHover400.ariaExpanded !== "true") {
      cascadeHoverSelfClosed = true;
    }
    if ((await groupTrigger.getAttribute("aria-expanded")) !== "true") {
      await groupTrigger.focus();
      await groupTrigger.press("ArrowRight");
      await delay(250);
    }

    const submenu = page.locator(`section[role="menu"]`).filter({
      has: page.locator(`[data-model-ref^="${providerKey}/"]`),
    });
    await submenu.first().waitFor({ state: "visible", timeout: 30000 });
    const diagWhenOpen = await inspectCascadeMenu();

    // Collect all discovered models (both primary and the "More models" submenu) so low-cost flash
    // models outside the top 5 are still selected first.
    const readMenuChoices = async () =>
      page.evaluate((prefix) => {
        return [...document.querySelectorAll(`[data-model-ref^="${prefix}"]`)].map((btn) => ({
          modelRef: btn.getAttribute("data-model-ref") ?? "",
          label: (btn.textContent || "").replace(/\s+/g, " ").trim(),
          disabled: btn.disabled,
          inMoreMenu: Boolean(btn.closest(".remaining-models")),
        }));
      }, `${providerKey}/`);

    let choices = await readMenuChoices();
    await safeCapture(page, "model-catalog-menu", {
      providerKey,
      discoveredCount: choices.length,
      sampleModels: choices.slice(0, 8).map((c) => c.modelRef),
      cascadeHoverSelfClosed,
      diagAfterHover150,
      diagAfterHover400,
      diagWhenOpen,
    });

    const userOverride =
      typeof providerConfig.model === "string" ? providerConfig.model.trim() : "";
    let chosenModelRef = chooseDiscoveredModel(
      choices,
      providerKey,
      task.preferredModels ?? [],
      userOverride,
    );
    let chosenEntry = choices.find((c) => c.modelRef === chosenModelRef) ?? null;

    const moreTrigger = page.locator(`[data-more-models="${providerKey}"]`);
    const needsMoreMenu = Boolean(chosenEntry?.inMoreMenu) || !chosenModelRef;
    if (needsMoreMenu && (await moreTrigger.isVisible().catch(() => false))) {
      await moreTrigger.focus();
      await moreTrigger.press("ArrowRight");
      await delay(250);
      if ((await moreTrigger.getAttribute("aria-expanded")) !== "true") {
        await moreTrigger.click();
        await delay(250);
      }
      choices = await readMenuChoices();
      chosenModelRef = chooseDiscoveredModel(
        choices,
        providerKey,
        task.preferredModels ?? [],
        userOverride,
      );
      chosenEntry = choices.find((c) => c.modelRef === chosenModelRef) ?? null;
    }
    assert.ok(chosenModelRef, `NO_DISCOVERED_MODELS_FOR_${providerKey.toUpperCase()}`);

    const modelOption = page.locator(`button[data-model-ref="${chosenModelRef}"]`).first();
    await modelOption.waitFor({ state: "visible", timeout: 15000 });
    await modelOption.click();

    await waitFor(
      async () => {
        const disk = await readCloudProviderDiskState(root, providerKey);
        const busy = (await defaultPicker.getAttribute("aria-busy").catch(() => "true")) === "true";
        return { disk, busy };
      },
      (s) => s.disk.primary === chosenModelRef && s.busy === false,
      60000,
      400,
    );

    const pickerLabelAfterSelect = ((await defaultPicker.textContent()) ?? "")
      .replace(/\s+/g, " ")
      .trim();
    const afterSelectDisk = await readCloudProviderDiskState(root, providerKey);

    // 4b. Verify automatic Gateway capabilities (thinking levels & native context window),
    // inline reasoning-effort selector on the same row as the default model picker,
    // and real UI round-trip persistence (set explicit level -> restore model default).
    const capabilities = await page
      .evaluate((ref) => window.openclaw.model.getDefaultCapabilities(ref), chosenModelRef)
      .catch(() => null);
    const exposedThinkingLevels = Array.isArray(capabilities?.thinkingLevels)
      ? capabilities.thinkingLevels.map((level) => level.id)
      : [];
    const expectThinkingControl = Boolean(
      capabilities?.canConfigureThinking && exposedThinkingLevels.length > 1,
    );
    if (expectThinkingControl) {
      await page
        .getByTestId("default-thinking-select")
        .waitFor({ state: "visible", timeout: 15000 });
    }
    const controlLayout = await page.evaluate(() => {
      const picker = document.querySelector('[data-testid="default-model-picker"]');
      const thinking = document.querySelector('[data-testid="default-thinking-select"]');
      const pickerRect = picker?.getBoundingClientRect() ?? null;
      const thinkingRect = thinking?.getBoundingClientRect() ?? null;
      const thinkingVisible = Boolean(
        thinkingRect && thinkingRect.width > 0 && thinkingRect.height > 0,
      );
      const sameRowAsModelPicker = Boolean(
        pickerRect &&
        thinkingVisible &&
        Math.abs(pickerRect.top - thinkingRect.top) < 12 &&
        thinkingRect.left >= pickerRect.right - 2,
      );
      const contextControlsHidden =
        !document.querySelector('[data-testid="default-context-select"]') &&
        !document.querySelector('[data-testid="default-context-readonly"]');
      const thinkingText = thinking?.textContent?.replace(/\s+/g, " ").trim() ?? "";
      return {
        thinkingVisible,
        sameRowAsModelPicker,
        contextControlsHidden,
        thinkingText,
      };
    });

    const defaultCardAudit = await auditSurfaceUx(
      page,
      "default-model-selected",
      ".default-model-card",
      '[data-testid="default-model-picker"]',
      { inline: true },
    );
    uxAudits.push(defaultCardAudit);

    await safeCapture(page, "default-model-selected", {
      chosenModelRef,
      pickerLabelAfterSelect,
      discoveredCount: choices.length,
      controlLayout,
    });

    // Exercise inline reasoning effort override -> restore default through the real UI.
    const zhThinkingOptionLabel = {
      off: "关闭",
      on: "开启",
      minimal: "极低",
      low: "低",
      medium: "中",
      high: "高",
      xhigh: "超高",
      max: "最高",
      adaptive: "自适应",
    };
    let thinkingRoundTripOk = !expectThinkingControl;
    let appliedThinkingLevel = null;
    let restoredThinkingDefault = !expectThinkingControl;
    let thinkingSwitchMs = 0;
    if (expectThinkingControl) {
      const targetLevel =
        exposedThinkingLevels.find((id) => id === "low" && id !== capabilities?.thinkingDefault) ??
        exposedThinkingLevels.find((id) => id !== capabilities?.thinkingDefault) ??
        null;
      const targetOption = capabilities?.thinkingLevels?.find((item) => item.id === targetLevel);
      const targetLabel = targetOption
        ? zhThinkingOptionLabel[targetOption.label?.toLowerCase() === "on" ? "on" : targetOption.id]
        : null;
      if (targetLevel && targetLabel) {
        const waitForThinkingSelectEnabled = () =>
          waitFor(
            () =>
              page.evaluate(() => {
                const el = document.querySelector('[data-testid="default-thinking-select"]');
                if (!el) return false;
                const wrapper = el.querySelector(".el-select__wrapper");
                const input = el.querySelector("input");
                return (
                  !el.classList.contains("is-disabled") &&
                  !wrapper?.classList.contains("is-disabled") &&
                  !input?.disabled
                );
              }),
            (enabled) => enabled === true,
            30000,
            200,
          );
        const switchStarted = Date.now();
        const thinkingSelect = page.getByTestId("default-thinking-select");
        await thinkingSelect.locator(".el-select__wrapper").click();
        const optionItem = page
          .locator(".el-select-dropdown:visible .el-select-dropdown__item")
          .filter({ hasText: new RegExp(`^${targetLabel}$`) })
          .first();
        await optionItem.waitFor({ state: "visible", timeout: 10000 });
        await optionItem.click();
        await waitFor(
          () => readCloudProviderDiskState(root, providerKey),
          (disk) => disk.primaryThinking === targetLevel,
          60000,
          400,
        );
        await waitForThinkingSelectEnabled();
        const capAfterOverride = await waitFor(
          () =>
            page.evaluate(
              (ref) => window.openclaw.model.getDefaultCapabilities(ref),
              chosenModelRef,
            ),
          (cap) => cap?.configuredThinking === targetLevel,
          15000,
          300,
        );
        appliedThinkingLevel = capAfterOverride?.configuredThinking ?? null;

        await thinkingSelect.locator(".el-select__wrapper").click();
        const defaultOption = page
          .locator(".el-select-dropdown:visible .el-select-dropdown__item")
          .filter({ hasText: /^跟随模型默认$/ })
          .first();
        await defaultOption.waitFor({ state: "visible", timeout: 10000 });
        await defaultOption.click();
        await waitFor(
          () => readCloudProviderDiskState(root, providerKey),
          (disk) => disk.primaryThinking === null,
          60000,
          400,
        );
        await waitForThinkingSelectEnabled();
        const capAfterReset = await waitFor(
          () =>
            page.evaluate(
              (ref) => window.openclaw.model.getDefaultCapabilities(ref),
              chosenModelRef,
            ),
          (cap) => cap?.configuredThinking === null,
          15000,
          300,
        );
        restoredThinkingDefault = capAfterReset?.configuredThinking === null;
        thinkingSwitchMs = Date.now() - switchStarted;
        thinkingRoundTripOk = appliedThinkingLevel === targetLevel && restoredThinkingDefault;
      }
    }

    const defaultModelParams = {
      ok:
        Boolean(capabilities?.live) &&
        capabilities?.contextMode === "budget" &&
        typeof capabilities?.nativeContextWindow === "number" &&
        capabilities.nativeContextWindow >= 128_000 &&
        controlLayout.contextControlsHidden &&
        (!expectThinkingControl ||
          (controlLayout.thinkingVisible &&
            controlLayout.sameRowAsModelPicker &&
            thinkingRoundTripOk)) &&
        defaultCardAudit.untranslatedKeys.length === 0,
      live: Boolean(capabilities?.live),
      canConfigureThinking: Boolean(capabilities?.canConfigureThinking),
      exposedThinkingLevels,
      thinkingDefault: capabilities?.thinkingDefault ?? null,
      contextMode: capabilities?.contextMode ?? null,
      nativeContextWindow: capabilities?.nativeContextWindow ?? null,
      thinkingControlVisible: controlLayout.thinkingVisible,
      sameRowAsModelPicker: controlLayout.sameRowAsModelPicker,
      thinkingText: controlLayout.thinkingText,
      contextControlsHidden: controlLayout.contextControlsHidden,
      thinkingRoundTripOk,
      appliedThinkingLevel,
      restoredThinkingDefault,
      thinkingSwitchMs,
    };

    const selectOk =
      afterSelectDisk.primary === chosenModelRef &&
      afterSelectDisk.hasProviderConfig === true &&
      !/切换中/.test(pickerLabelAfterSelect) &&
      defaultModelParams.ok;

    await checkpoint("default-model-selected", {
      ok: selectOk,
      providerKey,
      chosenModelRef,
      pickerLabel: pickerLabelAfterSelect,
      discoveredModelCount: choices.length,
      discoveredSampleModels: choices.slice(0, 10).map((c) => c.modelRef),
      defaultModelParams,
      cascadeHoverSelfClosed,
      cascadeMenuDiag: diagWhenOpen,
    });
    assert.ok(selectOk, "DEFAULT_MODEL_SELECTION_FAILED");

    // 5. Navigate to ChatView and verify 1 ultra-short real turn to minimize token spend
    await progress("chat-with-cloud-model");
    await page.locator(".sp-create-btn").click();
    await page.locator(".home-input-box textarea").waitFor({ state: "visible", timeout: 30000 });

    const verifyToken = `OK-${randomUUID().slice(0, 4).toUpperCase()}`;
    const turn1 = await sendCloudChatTurn(page, {
      prompt: `只回复 ${verifyToken}`,
      waitTimeoutMs: 120000,
    });

    const tokenMatched = turn1.assistantText.includes(verifyToken);
    const modelMatched = turn1.sessionModelRef === chosenModelRef;
    const chatOk = turn1.finalState === "final" && tokenMatched && modelMatched;

    await safeCapture(page, "cloud-chat-verified", {
      chosenModelRef,
      sessionModelRef: turn1.sessionModelRef,
      turn1DurationMs: turn1.durationMs,
      conversation: {
        user: turn1.userText,
        assistant: turn1.assistantText,
      },
    });
    await checkpoint("cloud-chat-verified", {
      ok: chatOk,
      providerKey,
      chosenModelRef,
      sessionKey: turn1.sessionKey,
      sessionModelRef: turn1.sessionModelRef,
      turn1RunId: turn1.runId,
      turn1FinalState: turn1.finalState,
      turn1DurationMs: turn1.durationMs,
      tokenMatched,
    });
    assert.ok(chatOk, "CLOUD_MODEL_CHAT_FAILED");

    // 6. Return to Settings -> Models and remove the provider connection
    await progress("remove-provider");
    await page.getByTestId("settings-shortcut").click();
    await page
      .locator(".settings-menu-item")
      .filter({ hasText: /模型|Models/ })
      .click();
    await providerCard.waitFor({ state: "visible", timeout: 30000 });
    const removeBtn = page.getByTestId(`remove-provider-${providerKey}`);
    if (!(await removeBtn.isVisible().catch(() => false))) {
      await manageToggle.click();
      await removeBtn.waitFor({ state: "visible", timeout: 30000 });
    }
    await removeBtn.scrollIntoViewIfNeeded();
    await delay(200);
    await safeCapture(page, "provider-panel-connected", {
      providerKey,
      removeButtonText: ((await removeBtn.textContent()) ?? "").trim(),
    });
    await removeBtn.click();

    const confirmBox = page.locator(".el-message-box");
    await confirmBox.waitFor({ state: "visible", timeout: 15000 });
    const removeDialogAudit = await auditSurfaceUx(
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
      () => readCloudProviderDiskState(root, providerKey),
      (disk) =>
        disk.hasProviderConfig === false &&
        !(typeof disk.primary === "string" && disk.primary.startsWith(`${providerKey}/`)),
      60000,
      500,
    );
    const removedCardState = await waitFor(
      async () =>
        (
          await providerCard
            .locator(".provider-state")
            .textContent()
            .catch(() => "")
        )?.trim() ?? "",
      (stateText) => /未配置/.test(stateText),
      30000,
      400,
    ).catch(async () =>
      ((await providerCard.locator(".provider-state").textContent()) ?? "").trim(),
    );
    const wsStillConnected = await waitFor(
      () => page.evaluate(() => window.openclaw.chat.isConnected()),
      (connected) => connected === true,
      30000,
      500,
    ).catch(() => false);

    const removeOk =
      afterRemoveDisk.hasProviderConfig === false &&
      !(
        typeof afterRemoveDisk.primary === "string" &&
        afterRemoveDisk.primary.startsWith(`${providerKey}/`)
      ) &&
      /未配置/.test(removedCardState) &&
      wsStillConnected === true;

    await safeCapture(page, "provider-removed", {
      providerKey,
      removedCardState,
      afterRemoveDisk,
      wsStillConnected,
    });
    await checkpoint("provider-removed", {
      ok: removeOk,
      providerKey,
      removedCardState,
      hasProviderConfig: afterRemoveDisk.hasProviderConfig,
      primaryAfterRemove: afterRemoveDisk.primary,
      wsStillConnected: wsStillConnected === true,
      audit: removeDialogAudit,
    });
    assert.ok(removeOk, "CLOUD_PROVIDER_REMOVE_FAILED");

    // 7. Collect full zero-error & UX telemetry
    await progress("collect-ux-audit");
    const uxSnapshot = await page.evaluate(() => {
      const state = window.__harborCloudUx;
      state?.dispose?.();
      return {
        uiErrors: state?.uiErrors ?? [],
        uiSuccessToasts: state?.uiSuccessToasts ?? [],
        stackedBackdropEvents: state?.stackedBackdropEvents ?? 0,
      };
    });
    const lifecycleFile = path.join(root, "userData/diagnostics/electron-lifecycle.jsonl");
    const lifecycleEvents = parseLifecycleEvents(
      await fs.readFile(lifecycleFile, "utf8").catch(() => ""),
    );
    const unexpectedGatewayExits = lifecycleEvents.filter(
      (entry) => entry.event === "gateway-exit",
    ).length;

    const viewportClips = uxAudits.filter((a) => a.present && a.clippedByViewport).length;
    const horizontalOverflows = uxAudits.filter((a) => a.present && a.horizontalOverflow).length;
    const untranslatedKeyCount = uxAudits.reduce(
      (sum, a) => sum + (Array.isArray(a.untranslatedKeys) ? a.untranslatedKeys.length : 0),
      0,
    );
    const rawTechnicalErrorCount = uxAudits.filter((a) => a.hasRawTechnicalError).length;

    const uxWarnings = [];
    if (cascadeHoverSelfClosed) {
      uxWarnings.push("cascade-submenu-self-closed-on-hover");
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
        uiErrors: sanitize(uxSnapshot.uiErrors.slice(0, 10)),
        uiSuccessToasts: sanitize(uxSnapshot.uiSuccessToasts.slice(0, 10)),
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
        audits: sanitize(uxAudits),
        warnings: uxWarnings,
      },
    });
  } catch (error) {
    operationError = error;
    if (page && !page.isClosed()) {
      const diag = await page
        .evaluate(async () => {
          const ux = window.__harborCloudUx;
          return {
            url: location.hash,
            wsConnected: Boolean(await window.openclaw?.chat?.isConnected?.().catch(() => false)),
            uiErrors: ux?.uiErrors ?? [],
            uiSuccessToasts: ux?.uiSuccessToasts ?? [],
          };
        })
        .catch(() => ({ diagUnavailable: true }));
      diag.pageErrors = pageErrors;
      diag.consoleErrors = consoleErrors;
      diag.mainProcessLogs = mainProcessLogs.slice(-30);
      const safeErrorMsg = redactCredentials(
        String(error?.message ?? "").slice(0, 240),
        secretValues,
      );
      await safeCapture(page, "failure", {
        errorName: error?.name ?? "Error",
        errorMessage: safeErrorMsg,
        diag: sanitize(diag),
      }).catch(() => {});
      await checkpoint(
        "failure-diag",
        sanitize({
          ok: false,
          errorName: error?.name ?? "Error",
          errorMessage: safeErrorMsg,
          diag,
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
