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

export function formatExpectedAboutVersion(info) {
  if (!info || typeof info.version !== "string" || !info.version.trim()) return "";
  if (!info.commit || typeof info.commit !== "string" || !info.commit.trim()) {
    return info.version.trim();
  }
  return `${info.version.trim()} (${info.commit.trim()}${info.dirty ? "-dirty" : ""})`;
}

async function installErrorObserver(page) {
  await page.evaluate(() => {
    window.__harborSettingsUx?.dispose?.();
    const state = {
      uiErrors: [],
      uiSuccessToasts: [],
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
    };

    const observer = new MutationObserver(sample);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "style"],
    });
    const timer = window.setInterval(sample, 400);
    sample();
    state.dispose = () => {
      window.clearInterval(timer);
      observer.disconnect();
    };
    window.__harborSettingsUx = state;
  });
}

async function auditSectionUx(page, screenName) {
  return page.evaluate((screen) => {
    const section = document.querySelector(".settings-content .section");
    if (!section) return { screen, present: false };
    const rect = section.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const text = (section.textContent || "").replace(/\s+/g, " ").trim();
    const untranslatedMatches =
      text.match(/\b(?:settings|app|common|modelManager)\.[a-zA-Z0-9_.]+\b/g) ?? [];
    const rawStackPattern =
      /\b(?:TypeError|ReferenceError|RangeError|ENOENT|ECONNREFUSED|Error invoking remote method)\b/;
    return {
      screen,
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
      horizontalOverflow: section.scrollWidth > section.clientWidth + 2,
      hasChineseCopy: /[\u4e00-\u9fff]/.test(text),
      untranslatedKeys: [...new Set(untranslatedMatches)],
      hasRawTechnicalError: rawStackPattern.test(text),
      textPreview: text.slice(0, 260),
    };
  }, screenName);
}

export async function executeSettingsUiSmoke(config, work, checkpoint, progress, capture, task) {
  const { _electron } = await import("playwright");
  assert.equal(task.family, "settings-smoke");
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

  const secretValues = [config.model?.apiKey].filter(Boolean);
  const sanitize = (value) => JSON.parse(redactCredentials(JSON.stringify(value), secretValues));
  const safeCapture = (page, name, facts) => capture(page, name, sanitize(facts));

  let application;
  let ownedChild;
  let page;
  let operationError;
  const pageErrors = [];
  const consoleErrors = [];
  const consoleWarnings = [];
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

    await installErrorObserver(page);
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

    // 1. General tab: verify controls, theme switch persistence (dark -> light), and minimizeToTray toggle (never touch autoStart)
    await progress("verify-general");
    await page.getByTestId("settings-shortcut").click();
    await page
      .locator(".settings-menu-item")
      .filter({ hasText: /通用|General/ })
      .click();
    await page.locator(".settings-content .section").waitFor({ state: "visible", timeout: 30000 });
    await delay(200);

    const generalAudit = await auditSectionUx(page, "general");
    uxAudits.push(generalAudit);

    const gatewayConnectedBadge = await page
      .locator(".settings-content .status-indicator--ok")
      .first()
      .isVisible()
      .catch(() => false);
    const restartBtnVisible = await page
      .locator(".settings-content button")
      .filter({ hasText: /重启|Restart/ })
      .first()
      .isVisible()
      .catch(() => false);
    const exportLogBtnVisible = await page
      .locator(".settings-content button")
      .filter({ hasText: /导出|Export/ })
      .first()
      .isVisible()
      .catch(() => false);

    await safeCapture(page, "general-initial", {
      gatewayConnectedBadge,
      restartBtnVisible,
      exportLogBtnVisible,
    });

    // Switch theme to dark and confirm DOM class + persisted settings, then restore light.
    await page
      .locator(".settings-content .el-radio")
      .filter({ hasText: /深色|Dark/ })
      .click();
    await page.waitForFunction(() => document.documentElement.classList.contains("dark"), null, {
      timeout: 15000,
    });
    const darkThemeSaved = await page.evaluate(
      async () => (await window.openclaw.settings.get())?.themeMode === "dark",
    );
    await safeCapture(page, "general-dark-theme", { darkThemeSaved });

    await page
      .locator(".settings-content .el-radio")
      .filter({ hasText: /浅色|Light/ })
      .click();
    await page.waitForFunction(() => document.documentElement.classList.contains("light"), null, {
      timeout: 15000,
    });
    const lightThemeRestored = await page.evaluate(
      async () => (await window.openclaw.settings.get())?.themeMode === "light",
    );

    // Toggle minimizeToTray (second switch in Application card; never touch first switch autoStart).
    const initialMinimizeToTray = await page.evaluate(async () =>
      Boolean((await window.openclaw.settings.get())?.minimizeToTray),
    );
    const minimizeSwitch = page
      .locator(".settings-content .card-row")
      .filter({ hasText: /最小化到托盘|Minimize to tray/i })
      .locator(".el-switch");
    await minimizeSwitch.click();
    await delay(200);
    const toggledMinimizeToTray = await page.evaluate(async () =>
      Boolean((await window.openclaw.settings.get())?.minimizeToTray),
    );
    await minimizeSwitch.click();
    await delay(200);
    const restoredMinimizeToTray = await page.evaluate(async () =>
      Boolean((await window.openclaw.settings.get())?.minimizeToTray),
    );

    const generalOk =
      gatewayConnectedBadge === true &&
      restartBtnVisible === true &&
      exportLogBtnVisible === true &&
      darkThemeSaved === true &&
      lightThemeRestored === true &&
      toggledMinimizeToTray !== initialMinimizeToTray &&
      restoredMinimizeToTray === initialMinimizeToTray;

    await checkpoint("general-verified", {
      ok: generalOk,
      gatewayConnectedBadge,
      restartBtnVisible,
      exportLogBtnVisible,
      darkThemeSaved,
      lightThemeRestored,
      minimizeToTrayRoundTrip:
        toggledMinimizeToTray !== initialMinimizeToTray &&
        restoredMinimizeToTray === initialMinimizeToTray,
    });
    assert.ok(generalOk, "GENERAL_SETTINGS_VERIFICATION_FAILED");

    // 2. Usage tab: wait for stats load, verify zero error state, and exercise manual refresh button
    await progress("verify-usage");
    await page
      .locator(".settings-menu-item")
      .filter({ hasText: /用量|Usage/ })
      .click();
    await page.waitForFunction(
      () =>
        Boolean(document.querySelector(".usage-spend")) ||
        Boolean(document.querySelector(".usage-refresh-btn")),
      null,
      { timeout: 30000 },
    );
    await delay(200);

    const refreshBtn = page.locator(".usage-refresh-btn");
    const refreshVisible = await refreshBtn.isVisible().catch(() => false);
    if (refreshVisible) {
      await refreshBtn.click();
      await page.waitForFunction(
        () => {
          const btn = document.querySelector(".usage-refresh-btn");
          return Boolean(btn && !btn.disabled && document.querySelector(".usage-spend"));
        },
        null,
        { timeout: 30000 },
      );
    }

    const usageSpendText =
      (
        await page
          .locator(".usage-spend")
          .first()
          .textContent()
          .catch(() => "")
      )?.trim() ?? "";
    const usageAudit = await auditSectionUx(page, "usage");
    uxAudits.push(usageAudit);
    const usageOk = refreshVisible === true && usageSpendText.length > 0 && usageAudit.present;

    await safeCapture(page, "usage-verified", { refreshVisible, usageSpendText });
    await checkpoint("usage-verified", {
      ok: usageOk,
      refreshVisible,
      usageSpendText,
    });
    assert.ok(usageOk, "USAGE_SETTINGS_VERIFICATION_FAILED");

    // 3. Privacy tab: verify basic -> strict (enables 5 PII switches + toggles phone) -> basic restore
    await progress("verify-privacy");
    await page
      .locator(".settings-menu-item")
      .filter({ hasText: /隐私|Privacy/ })
      .click();
    await page.locator(".privacy-levels").waitFor({ state: "visible", timeout: 30000 });
    await delay(200);

    const basicCard = page.locator(".privacy-card").nth(0);
    const strictCard = page.locator(".privacy-card").nth(1);
    const initialBasicActive = await basicCard.evaluate((el) => el.classList.contains("active"));
    const disabledInBasic = await page.locator(".settings-content .el-switch.is-disabled").count();
    await safeCapture(page, "privacy-basic", { initialBasicActive, disabledInBasic });

    await strictCard.click();
    await page.waitForFunction(
      async () => (await window.openclaw.settings.get())?.privacyLevel === "strict",
      null,
      { timeout: 15000 },
    );
    const disabledInStrict = await page.locator(".settings-content .el-switch.is-disabled").count();
    const phoneBefore = await page.evaluate(
      async () => (await window.openclaw.settings.get())?.privacyControls?.phone,
    );
    await page.locator(".settings-content .el-switch").first().click();
    await delay(200);
    const phoneAfterToggle = await page.evaluate(
      async () => (await window.openclaw.settings.get())?.privacyControls?.phone,
    );
    const privacyAudit = await auditSectionUx(page, "privacy");
    uxAudits.push(privacyAudit);
    await safeCapture(page, "privacy-strict", {
      disabledInStrict,
      phoneBefore,
      phoneAfterToggle,
    });

    await basicCard.click();
    await page.waitForFunction(
      async () => (await window.openclaw.settings.get())?.privacyLevel === "basic",
      null,
      { timeout: 15000 },
    );
    const disabledAfterRestore = await page
      .locator(".settings-content .el-switch.is-disabled")
      .count();
    const clearHistoryVisible = await page
      .locator(".settings-content button")
      .filter({ hasText: /清除|Clear/i })
      .isVisible()
      .catch(() => false);

    const privacyOk =
      initialBasicActive === true &&
      disabledInBasic === 5 &&
      disabledInStrict === 0 &&
      phoneBefore !== phoneAfterToggle &&
      disabledAfterRestore === 5 &&
      clearHistoryVisible === true;

    await checkpoint("privacy-verified", {
      ok: privacyOk,
      initialBasicActive,
      disabledInBasic,
      disabledInStrict,
      piiTogglePersisted: phoneBefore !== phoneAfterToggle,
      disabledAfterRestore,
      clearHistoryVisible,
    });
    assert.ok(privacyOk, "PRIVACY_SETTINGS_VERIFICATION_FAILED");

    // 4. About tab: verify packaged build-info version + commit, copy-to-clipboard, update CTA, copyright, and legal links
    await progress("verify-about");
    await page
      .locator(".settings-menu-item")
      .filter({ hasText: /关于|About/ })
      .click();
    const versionEl = page.getByTestId("about-version");
    await versionEl.waitFor({ state: "visible", timeout: 30000 });
    await page.waitForFunction(
      () =>
        (document.querySelector('[data-testid="about-version"]')?.textContent ?? "").trim().length >
        0,
      null,
      { timeout: 15000 },
    );

    const appInfo = await page.evaluate(async () => window.openclaw.app.getInfo());
    const versionText = (await versionEl.textContent())?.trim() ?? "";
    const expectedFormatted = formatExpectedAboutVersion(appInfo);
    const hasCommitHash =
      typeof appInfo?.commit === "string" && /^[0-9a-f]{7,40}$/i.test(appInfo.commit);
    const hasOpenClawVersionLeak = /\b202\d\.\d+\.\d+\b/.test(versionText);

    const priorClipboard = await application.evaluate(({ clipboard }) => clipboard.readText());
    let copiedClipboard = "";
    try {
      await page.getByTestId("about-copy-version").click();
      await delay(300);
      copiedClipboard = await application.evaluate(({ clipboard }) => clipboard.readText());
    } finally {
      await application.evaluate(
        ({ clipboard }, text) => clipboard.writeText(text),
        priorClipboard,
      );
    }

    const updateBtnVisible = await page
      .locator(".update-check-btn")
      .isVisible()
      .catch(() => false);
    const updateBtnEnabled = await page
      .locator(".update-check-btn")
      .isEnabled()
      .catch(() => false);
    const copyrightText =
      (
        await page
          .locator(".copyright-notice")
          .textContent()
          .catch(() => "")
      )?.trim() ?? "";
    const legalLinks = await page.evaluate(() =>
      Array.from(document.querySelectorAll(".legal-link")).map((el) => ({
        text: (el.textContent || "").replace(/\s+/g, " ").trim(),
        href: el.getAttribute("href") || "",
      })),
    );
    const aboutAudit = await auditSectionUx(page, "about");
    uxAudits.push(aboutAudit);

    const expectedClipboard = `游侠Muse ${expectedFormatted}`;
    const aboutOk =
      typeof appInfo?.version === "string" &&
      /^\d+\.\d+\.\d+/.test(appInfo.version) &&
      hasCommitHash === true &&
      versionText === `版本 ${expectedFormatted}` &&
      hasOpenClawVersionLeak === false &&
      copiedClipboard === expectedClipboard &&
      updateBtnVisible === true &&
      updateBtnEnabled === true &&
      copyrightText === "版权 © 2026 游侠Muse" &&
      legalLinks.length === 2 &&
      legalLinks[0].href === "https://microclaw.microsoft.com/eula.html" &&
      legalLinks[1].href === "https://www.microsoft.com/privacy/privacystatement";

    await safeCapture(page, "about-verified", {
      versionText,
      appInfo,
      copiedMatched: copiedClipboard === expectedClipboard,
      updateBtnVisible,
      copyrightText,
      legalLinks,
    });
    await checkpoint("about-verified", {
      ok: aboutOk,
      version: appInfo?.version ?? null,
      commit: appInfo?.commit ?? null,
      dirty: Boolean(appInfo?.dirty),
      versionText,
      hasCommitHash,
      hasOpenClawVersionLeak,
      clipboardMatched: copiedClipboard === expectedClipboard,
      updateBtnVisible,
      updateBtnEnabled,
      copyrightText,
      legalLinkHrefs: legalLinks.map((l) => l.href),
    });
    assert.ok(aboutOk, "ABOUT_SETTINGS_VERIFICATION_FAILED");

    // 5. Collect zero-error and UX telemetry across all 4 settings sections
    await progress("collect-ux-audit");
    const uxSnapshot = await page.evaluate(() => {
      const state = window.__harborSettingsUx;
      state?.dispose?.();
      return {
        uiErrors: state?.uiErrors ?? [],
        uiSuccessToasts: state?.uiSuccessToasts ?? [],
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
        audits: sanitize(uxAudits),
        warnings: [],
      },
    });
  } catch (error) {
    operationError = error;
    if (page && !page.isClosed()) {
      const diag = await page
        .evaluate(() => ({
          url: location.hash,
          uiErrors: window.__harborSettingsUx?.uiErrors ?? [],
        }))
        .catch(() => ({}));
      await checkpoint("failure-diag", {
        ok: false,
        errorName: error?.name ?? "Error",
        errorMessage: redactCredentials(String(error?.message ?? error), secretValues),
        diag: sanitize({
          ...diag,
          pageErrors: pageErrors.slice(0, 10),
          consoleErrors: consoleErrors.slice(0, 10),
        }),
      }).catch(() => {});
      await safeCapture(page, "failure", {
        failedStage: error?.message ? String(error.message).slice(0, 120) : "unknown",
      }).catch(() => {});
    }
  } finally {
    if (application) {
      await progress("cleanup");
      const cleanup = await closeOwnedDesktop(application, ownedChild, root);
      await checkpoint("cleanup", cleanup);
      if (!cleanup.ok) {
        operationError ??= new Error("DESKTOP_CLEANUP_UNCONFIRMED");
      }
    }
  }
  if (operationError) throw operationError;
}
