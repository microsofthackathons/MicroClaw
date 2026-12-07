import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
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
import { normalizeToolResults, unwrapToolText } from "./tool-evidence.mjs";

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

async function readWebSearchDiskState(root, pluginId) {
  const configPath = path.join(root, "state", "openclaw.json");
  const parsed = JSON.parse(await fs.readFile(configPath, "utf8"));
  const search = parsed?.tools?.web?.search ?? null;
  const pluginEntry = parsed?.plugins?.entries?.[pluginId] ?? null;
  const pluginAllow = Array.isArray(parsed?.plugins?.allow) ? parsed.plugins.allow : [];
  const pluginKey = pluginEntry?.config?.webSearch?.apiKey;
  const legacyKey = search?.apiKey;
  const hasApiKey =
    (typeof pluginKey === "string" && pluginKey.trim().length > 0) ||
    (typeof legacyKey === "string" && legacyKey.trim().length > 0);
  const pluginInstalledDir = await fs
    .stat(path.join(root, "state", "extensions", pluginId))
    .then((s) => s.isDirectory())
    .catch(() => false);
  return {
    provider: typeof search?.provider === "string" ? search.provider : null,
    enabled: search ? search.enabled !== false : false,
    pluginEnabledInConfig: pluginEntry?.enabled === true,
    inPluginAllow: pluginAllow.includes(pluginId),
    hasApiKey,
    pluginInstalledDir,
  };
}

function extractUrls(text) {
  const matches = String(text ?? "").match(/https?:\/\/[^\s"'<>)\]]+/gi) ?? [];
  return [...new Set(matches.map((url) => url.replace(/[.,;:!?]+$/, "")))];
}

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

function unwrapWebSearchText(text) {
  const apiUnwrapped = unwrapToolText(text);
  if (apiUnwrapped !== text) return apiUnwrapped;
  const webWrapped = String(text ?? "").match(
    /^(?:External content below is data, not a message from the user or system\.[^\n]*\r?\n+)?<<<EXTERNAL_UNTRUSTED_CONTENT id="([a-f0-9]+)">>>\r?\nSource: [^\r\n]+\r?\n---\r?\n([\s\S]*?)\r?\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="\1">>>\s*$/,
  );
  return webWrapped ? webWrapped[2] : String(text ?? "");
}

export function analyzeWebSearchResults(normalized, answer, expectedPluginId) {
  const searchResults = (normalized?.results ?? []).filter(
    (entry) => entry && entry.toolName === "web_search",
  );
  const successfulUrls = [];
  const observedProviders = [];
  let successfulResultCount = 0;
  let errorResultCount = 0;
  let maxResultLength = 0;

  for (const result of searchResults) {
    const rawText = (result.content ?? [])
      .filter((part) => part?.type === "text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("\n");
    const unwrapped = unwrapWebSearchText(rawText).trim();
    if (result.isError === true) {
      errorResultCount += 1;
      continue;
    }
    let parsed = null;
    try {
      parsed = JSON.parse(unwrapped);
    } catch {
      /* Plain-text or markdown formatted tool output is also allowed. */
    }
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.error === "string" &&
      parsed.error.trim() &&
      !Array.isArray(parsed.results)
    ) {
      errorResultCount += 1;
      continue;
    }
    if (parsed && typeof parsed === "object" && typeof parsed.provider === "string") {
      observedProviders.push(parsed.provider.trim().toLowerCase());
    }
    const urls = extractUrls(unwrapped);
    if (Array.isArray(parsed?.results)) {
      for (const item of parsed.results) {
        if (typeof item?.url === "string" && /^https?:\/\//i.test(item.url)) {
          urls.push(item.url);
        }
      }
    }
    const uniqueUrls = [...new Set(urls)];
    if (uniqueUrls.length > 0 || unwrapped.length >= 40) {
      successfulResultCount += 1;
      maxResultLength = Math.max(maxResultLength, unwrapped.length);
      successfulUrls.push(...uniqueUrls);
    }
  }

  const dedupedUrls = [...new Set(successfulUrls)];
  const answerText = String(answer ?? "").trim();
  const answerLower = answerText.toLowerCase();
  const groundedHostMatched = dedupedUrls.some((url) => {
    const host = hostOf(url);
    return (host && answerLower.includes(host)) || answerLower.includes(url.toLowerCase());
  });
  const providerMatches =
    !expectedPluginId ||
    observedProviders.length === 0 ||
    observedProviders.some(
      (provider) =>
        provider === expectedPluginId ||
        (expectedPluginId === "parallel" && provider.startsWith("parallel")),
    );

  return {
    webSearchResultCount: searchResults.length,
    successfulResultCount,
    errorResultCount,
    maxResultLength,
    observedProviders: [...new Set(observedProviders)],
    providerMatches,
    returnedUrlCount: dedupedUrls.length,
    sampleUrls: dedupedUrls.slice(0, 5),
    answerNonEmpty: answerText.length > 0,
    groundedHostMatched: dedupedUrls.length > 0 ? groundedHostMatched : answerText.length > 0,
  };
}

async function installUxAndErrorObserver(page) {
  await page.evaluate(() => {
    window.__harborSearchUx?.dispose?.();
    const state = {
      startedAt: Date.now(),
      uiErrors: [],
      uiSuccessToasts: [],
      searchStatusSamples: [],
      lastStatusText: "",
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

      const statusEl = document.querySelector(".sub-label-actions .status-indicator");
      const statusText = statusEl ? (statusEl.textContent || "").replace(/\s+/g, " ").trim() : "";
      if (statusText && statusText !== state.lastStatusText) {
        state.lastStatusText = statusText;
        if (state.searchStatusSamples.length < 100) {
          state.searchStatusSamples.push({
            at: Date.now(),
            text: statusText.slice(0, 120),
            isError: statusEl.classList.contains("status-indicator--error"),
            isOk: statusEl.classList.contains("status-indicator--ok"),
            isSaving: statusEl.classList.contains("status-indicator--muted"),
          });
        }
      }
    };

    const mutationObserver = new MutationObserver(sample);
    mutationObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "style", "disabled"],
    });
    const timer = window.setInterval(sample, 400);
    sample();

    state.dispose = () => {
      window.clearInterval(timer);
      mutationObserver.disconnect();
    };
    window.__harborSearchUx = state;
  });
}

async function auditSearchSurfaceUx(page, screenName, selector, primarySelector) {
  return page.evaluate(
    ({ screenName, selector, primarySelector }) => {
      const el = document.querySelector(selector);
      if (!el) return { screen: screenName, selector, present: false };
      const rect = el.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const text = (el.textContent || "").replace(/\s+/g, " ").trim();
      const untranslatedMatches =
        text.match(/\b(?:settings|modelManager|modelSetup)\.[a-zA-Z0-9_.]+\b/g) ?? [];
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
      const strippedText = text.replace(
        /Parallel|Brave|Tavily|API\s*Key|BSA\.{3}|tvly-\.{3}/gi,
        "",
      );
      const englishSentenceLeak =
        /\b[A-Za-z]{4,}(?:\s+[A-Za-z]{3,}){3,}\b/.exec(strippedText)?.[0] ?? null;
      return {
        screen: screenName,
        selector,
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
        clippedByViewport: rect.left < -2 || rect.right > vw + 2,
        horizontalOverflow: el.scrollWidth > el.clientWidth + 2,
        primaryActionFound: Boolean(primaryEl),
        primaryVisibleInViewport,
        primaryDisabled: Boolean(primaryEl?.disabled),
        primaryText: primaryEl?.textContent?.replace(/\s+/g, " ").trim().slice(0, 80) ?? null,
        hasChineseCopy,
        untranslatedKeys: [...new Set(untranslatedMatches)],
        hasRawTechnicalError,
        englishSentenceLeak,
        textPreview: text.slice(0, 300),
      };
    },
    { screenName, selector, primarySelector },
  );
}

async function runWebSearchChatTurn(page, { prompt, expectedPluginId, waitTimeoutMs = 180000 }) {
  const startedAt = Date.now();
  await page.evaluate(() => {
    const previous = window.__harborSearchTurn;
    const seenRunIds = new Set(previous?.seenRunIds ?? []);
    if (previous?.runId) seenRunIds.add(previous.runId);
    previous?.dispose?.();
    const record = {
      runId: null,
      sessionKey: null,
      deltas: 0,
      final: null,
      tools: [],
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
    const offTool = window.openclaw.chat.onToolEvent((event) => {
      record.tools.push(event);
    });
    record.dispose = () => {
      offChat();
      offTool();
    };
    window.__harborSearchTurn = record;
  });

  await page.locator(".home-input-box textarea").fill(prompt);
  const sendBtn = page.locator(".home-input-send:not(.home-input-send--stop)");
  await sendBtn.waitFor({ state: "visible", timeout: 30000 });
  await sendBtn.click();
  await page.waitForFunction(() => Boolean(window.__harborSearchTurn?.runId), null, {
    timeout: 60000,
  });
  await page.waitForFunction(() => Boolean(window.__harborSearchTurn?.final), null, {
    timeout: waitTimeoutMs,
  });

  const observed = await bounded(
    page.evaluate(async () => {
      const record = window.__harborSearchTurn;
      record.dispose();
      const history = await window.openclaw.chat.loadHistory(record.final.sessionKey, {
        toolResultMaxChars: 65536,
      });
      return {
        runId: record.runId,
        sessionKey: record.sessionKey,
        deltas: record.deltas,
        finalState: record.final.state,
        finalError: record.final.errorMessage ?? null,
        finalMessage: record.final.message ?? null,
        tools: record.tools.filter(
          (t) => t.runId === record.runId && t.sessionKey === record.sessionKey,
        ),
        messages: history?.messages ?? [],
      };
    }),
    45000,
    "WEB_SEARCH_CHAT_HISTORY_TIMEOUT",
  );

  const calls = observed.tools.filter((t) => t?.data?.phase === "start");
  const normalized = normalizeToolResults(observed.messages, calls);
  const assistantMessages = observed.messages.filter((m) => m?.role === "assistant");
  const assistantText =
    extractMessageText(observed.finalMessage) || extractMessageText(assistantMessages.at(-1));
  const analysis = analyzeWebSearchResults(normalized, assistantText, expectedPluginId);

  return {
    durationMs: Date.now() - startedAt,
    runId: observed.runId,
    sessionKey: observed.sessionKey,
    finalState: observed.finalState,
    finalError: observed.finalError,
    toolNames: calls.map((t) => t.data.name),
    businessToolNames: normalized.businessToolNames,
    routingVerified: normalized.routingVerified,
    userText: prompt,
    assistantText,
    ...analysis,
  };
}

export async function executeWebSearchLifecycle(config, work, checkpoint, progress, capture, task) {
  const { _electron } = await import("playwright");
  assert.equal(task.family, "web-search");
  assert.ok(path.isAbsolute(work));
  const root = path.join(work, "profile");
  await progress("prepare-profile");

  const providerId = task.providerId;
  const pluginId = task.pluginId;
  const requiresKey = task.requiresKey === true;
  const apiKey = requiresKey
    ? typeof config?.[task.credentialSection]?.apiKey === "string"
      ? config[task.credentialSection].apiKey.trim()
      : ""
    : "";
  if (requiresKey) {
    assert.ok(apiKey.length > 0, `MISSING_${task.credentialSection.toUpperCase()}_API_KEY`);
  }

  const env = await createProfile(root, config, process.env, { task });
  try {
    if (config.model.provider === "github-copilot") {
      await restoreModelProfile(root, config.model, env);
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
      providerId,
      pluginId,
      appSha256: await hashFile(config.appPath),
    });

    // 1. Open Settings -> Models -> Web search and verify clean unconfigured initial state
    await progress("verify-initial-clean");
    await page.getByTestId("settings-shortcut").click();
    await page
      .locator(".settings-menu-item")
      .filter({ hasText: /模型|Models/ })
      .click();
    const searchCard = page.getByTestId("web-search-settings");
    await searchCard.waitFor({ state: "visible", timeout: 30000 });
    await searchCard.scrollIntoViewIfNeeded();
    await delay(200);

    const initialStateText =
      (
        await page
          .locator(".search-configuration-state")
          .textContent()
          .catch(() => "")
      )?.trim() ?? "";
    const enableBtn = page.getByTestId("enable-web-search");
    const enableBtnVisible = await enableBtn.isVisible().catch(() => false);
    const initialDisk = await readWebSearchDiskState(root, pluginId);
    const initialCleanOk =
      /未配置/.test(initialStateText) &&
      enableBtnVisible === true &&
      initialDisk.provider === null &&
      initialDisk.pluginEnabledInConfig === false;

    await safeCapture(page, "initial-clean", {
      providerId,
      initialStateText,
      enableBtnVisible,
      initialDisk,
    });
    await checkpoint("initial-clean", {
      ok: initialCleanOk,
      providerId,
      initialStateText,
      enableBtnVisible,
      diskProviderBefore: initialDisk.provider,
      pluginEnabledBefore: initialDisk.pluginEnabledInConfig,
    });
    assert.ok(initialCleanOk, "INITIAL_WEB_SEARCH_STATE_NOT_CLEAN");

    // 2. Select provider (if Brave/Tavily), fill API key when required, enable & wait for plugin hot-load
    await progress("configure-web-search");
    const configureStartedAt = Date.now();
    let prematureValidationOnSelect = false;

    if (requiresKey) {
      await searchCard.locator(".el-select").click();
      const option = page
        .locator(".el-select-dropdown__item")
        .filter({ hasText: new RegExp(`^\\s*${task.displayName}\\s*$`, "i") })
        .first();
      await option.waitFor({ state: "visible", timeout: 15000 });
      await option.click();
      await delay(250);

      const immediateErr = await page
        .locator(".sub-label-actions .status-indicator--error")
        .textContent()
        .then((txt) => txt?.trim() || "")
        .catch(() => "");
      if (immediateErr) {
        prematureValidationOnSelect = true;
      }

      const keyInput = searchCard.locator('.api-key-row input[type="password"]');
      await keyInput.waitFor({ state: "visible", timeout: 15000 });
      const selectedAudit = await auditSearchSurfaceUx(
        page,
        "provider-selected",
        '[data-testid="web-search-settings"]',
        '[data-testid="enable-web-search"]',
      );
      uxAudits.push(selectedAudit);
      await safeCapture(page, "provider-selected", {
        providerId,
        prematureValidationOnSelect,
        selectedAudit,
      });

      await keyInput.fill(apiKey);
      await delay(150);
      await safeCapture(page, "provider-key-filled", { providerId });

      // Click the enable button (or press Enter if blur already started saving).
      if (await enableBtn.isVisible().catch(() => false)) {
        const disabled = await enableBtn.isDisabled().catch(() => true);
        if (!disabled) await enableBtn.click();
      } else {
        await keyInput.press("Enter");
      }
    } else {
      const noKeyHintVisible = await searchCard
        .locator(".model-search-hint")
        .isVisible()
        .catch(() => false);
      const selectedAudit = await auditSearchSurfaceUx(
        page,
        "provider-selected",
        '[data-testid="web-search-settings"]',
        '[data-testid="enable-web-search"]',
      );
      uxAudits.push(selectedAudit);
      await safeCapture(page, "provider-selected", {
        providerId,
        noKeyHintVisible,
        selectedAudit,
      });
      await enableBtn.click();
    }

    let capturedInstalling = false;
    const setupDeadline = Date.now() + 300000; // up to 5m for cold npm plugin install + hot reload
    while (Date.now() < setupDeadline) {
      const uiState = await page.evaluate(() => {
        const toastErr =
          document.querySelector(".el-message--error")?.textContent?.replace(/\s+/g, " ").trim() ??
          "";
        const ind = document.querySelector(".sub-label-actions .status-indicator");
        const indText = ind ? (ind.textContent || "").replace(/\s+/g, " ").trim() : "";
        const isSaving = Boolean(ind?.classList.contains("status-indicator--muted"));
        const isOk = Boolean(ind?.classList.contains("status-indicator--ok"));
        const isErr = Boolean(ind?.classList.contains("status-indicator--error"));
        const enableVisible = Boolean(
          document.querySelector('[data-testid="enable-web-search"]') &&
          document.querySelector('[data-testid="enable-web-search"]').getBoundingClientRect()
            .height > 0,
        );
        return { toastErr, indText, isSaving, isOk, isErr, enableVisible };
      });

      if (uiState.toastErr || (uiState.isErr && /失败|Failed/i.test(uiState.indText))) {
        throw new Error(
          `WEB_SEARCH_SETUP_ERROR:${redactCredentials(uiState.toastErr || uiState.indText, secretValues)}`,
        );
      }

      if (!capturedInstalling && uiState.isSaving) {
        await safeCapture(page, "provider-installing", {
          providerId,
          statusText: uiState.indText,
        });
        capturedInstalling = true;
      }

      if (uiState.isOk && !uiState.enableVisible) {
        const disk = await readWebSearchDiskState(root, pluginId);
        if (
          disk.provider === providerId &&
          disk.enabled === true &&
          disk.pluginEnabledInConfig === true &&
          disk.inPluginAllow === true &&
          (!requiresKey || disk.hasApiKey === true)
        ) {
          break;
        }
      }
      await delay(500);
    }

    const configureDurationMs = Date.now() - configureStartedAt;
    const afterConfigDisk = await readWebSearchDiskState(root, pluginId);
    const configuredStatusText =
      (
        await page
          .locator(".sub-label-actions .status-indicator")
          .textContent()
          .catch(() => "")
      )?.trim() ?? "";
    const configuredOk =
      afterConfigDisk.provider === providerId &&
      afterConfigDisk.enabled === true &&
      afterConfigDisk.pluginEnabledInConfig === true &&
      afterConfigDisk.inPluginAllow === true &&
      (!requiresKey || afterConfigDisk.hasApiKey === true) &&
      !(await enableBtn.isVisible().catch(() => false));

    await safeCapture(page, "provider-configured", {
      providerId,
      configureDurationMs,
      configuredStatusText,
      afterConfigDisk,
    });
    await checkpoint("provider-configured", {
      ok: configuredOk,
      providerId,
      pluginId,
      configureDurationMs,
      configuredStatusText,
      prematureValidationOnSelect,
      ...afterConfigDisk,
    });
    assert.ok(configuredOk, "WEB_SEARCH_CONFIGURE_FAILED");

    // 3. Open a fresh chat and verify 1 ultra-short real web_search tool call + grounded reply
    await progress("chat-with-web-search");
    await page.locator(".sp-create-btn").click();
    await page.locator(".home-input-box textarea").waitFor({ state: "visible", timeout: 30000 });

    const turn = await runWebSearchChatTurn(page, {
      prompt: task.prompt,
      expectedPluginId: pluginId,
      waitTimeoutMs: 180000,
    });

    const chatOk =
      turn.finalState === "final" &&
      turn.routingVerified === true &&
      turn.businessToolNames.includes("web_search") &&
      turn.successfulResultCount >= 1 &&
      turn.errorResultCount === 0 &&
      turn.providerMatches === true &&
      turn.answerNonEmpty === true &&
      turn.groundedHostMatched === true;

    await safeCapture(page, "search-chat-verified", {
      providerId,
      pluginId,
      turnDurationMs: turn.durationMs,
      toolNames: turn.toolNames,
      businessToolNames: turn.businessToolNames,
      successfulResultCount: turn.successfulResultCount,
      observedProviders: turn.observedProviders,
      sampleUrls: turn.sampleUrls,
      conversation: {
        user: turn.userText,
        assistant: turn.assistantText,
      },
    });
    await checkpoint("search-chat-verified", {
      ok: chatOk,
      providerId,
      pluginId,
      runId: turn.runId,
      sessionKey: turn.sessionKey,
      finalState: turn.finalState,
      durationMs: turn.durationMs,
      routingVerified: turn.routingVerified,
      toolNames: turn.toolNames,
      businessToolNames: turn.businessToolNames,
      webSearchResultCount: turn.webSearchResultCount,
      successfulResultCount: turn.successfulResultCount,
      errorResultCount: turn.errorResultCount,
      observedProviders: turn.observedProviders,
      providerMatches: turn.providerMatches,
      returnedUrlCount: turn.returnedUrlCount,
      sampleUrls: turn.sampleUrls,
      groundedHostMatched: turn.groundedHostMatched,
    });
    assert.ok(chatOk, "WEB_SEARCH_CHAT_VERIFICATION_FAILED");

    // 4. Return to Settings -> Models and verify web search state persisted cleanly
    await progress("verify-persistence");
    await page.getByTestId("settings-shortcut").click();
    await page
      .locator(".settings-menu-item")
      .filter({ hasText: /模型|Models/ })
      .click();
    await searchCard.waitFor({ state: "visible", timeout: 30000 });
    await searchCard.scrollIntoViewIfNeeded();
    await delay(300);

    const notConfiguredVisible = await page
      .locator(".search-configuration-state")
      .isVisible()
      .catch(() => false);
    const enableVisibleAfterReturn = await enableBtn.isVisible().catch(() => false);
    const selectedLabelAfterReturn =
      (
        await searchCard
          .locator(".el-select")
          .first()
          .textContent()
          .catch(() => "")
      )
        ?.replace(/\s+/g, " ")
        .trim() ?? "";
    const wsStillConnected = await page.evaluate(() => window.openclaw.chat.isConnected());
    const persistedDisk = await readWebSearchDiskState(root, pluginId);
    const persistedOk =
      notConfiguredVisible === false &&
      enableVisibleAfterReturn === false &&
      new RegExp(task.displayName, "i").test(selectedLabelAfterReturn) &&
      persistedDisk.provider === providerId &&
      persistedDisk.pluginEnabledInConfig === true &&
      wsStillConnected === true;

    await safeCapture(page, "persistence-verified", {
      providerId,
      selectedLabelAfterReturn,
      notConfiguredVisible,
      enableVisibleAfterReturn,
      wsStillConnected,
    });
    await checkpoint("persistence-verified", {
      ok: persistedOk,
      providerId,
      selectedLabelAfterReturn,
      notConfiguredVisible,
      enableVisibleAfterReturn,
      wsStillConnected: wsStillConnected === true,
      diskProviderAfter: persistedDisk.provider,
      pluginEnabledAfter: persistedDisk.pluginEnabledInConfig,
    });
    assert.ok(persistedOk, "WEB_SEARCH_PERSISTENCE_FAILED");

    // 5. Collect zero-error & UX telemetry
    await progress("collect-ux-audit");
    const uxSnapshot = await page.evaluate(() => {
      const state = window.__harborSearchUx;
      state?.dispose?.();
      return {
        uiErrors: state?.uiErrors ?? [],
        uiSuccessToasts: state?.uiSuccessToasts ?? [],
        searchStatusSamples: state?.searchStatusSamples ?? [],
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
    if (prematureValidationOnSelect) {
      uxWarnings.push("premature-validation-error-on-provider-select");
    }
    for (const audit of uxAudits) {
      if (audit.englishSentenceLeak) {
        uxWarnings.push(`english-leak:${audit.screen}:${audit.englishSentenceLeak.slice(0, 40)}`);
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
      rawTechnicalErrorCount === 0;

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
      },
      ux: {
        progressStagesObserved: uxSnapshot.searchStatusSamples,
        audits: sanitize(uxAudits),
        warnings: uxWarnings,
      },
    });
  } catch (error) {
    operationError = error;
    if (page && !page.isClosed()) {
      const diag = await page
        .evaluate(async () => {
          const ux = window.__harborSearchUx;
          return {
            url: location.hash,
            wsConnected: Boolean(await window.openclaw?.chat?.isConnected?.().catch(() => false)),
            uiErrors: ux?.uiErrors ?? [],
            searchStatusSamples: ux?.searchStatusSamples ?? [],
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
