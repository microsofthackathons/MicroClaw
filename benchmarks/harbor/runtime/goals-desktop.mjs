import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  createProfile,
  waitForDesktopWindow,
  startupFailed,
  closeOwnedDesktop,
} from "./desktop.mjs";
import { restoreModelProfile } from "./models.mjs";
import { bounded } from "./bounded.mjs";
import { readTodoSnapshot, normalizeGoalTurn, projectCatalog } from "./goals-evidence.mjs";
import { redactCredentials } from "./visual-evidence.mjs";

const within = (root, candidate) => {
  const relative = path.relative(root, candidate);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative);
};
const hashFile = async (file) =>
  createHash("sha256")
    .update(await fs.readFile(file))
    .digest("hex");
async function safeCapture(capture, page, name, facts) {
  if (page && !page.isClosed()) await capture(page, name, facts);
}

export async function readGoalCatalog(root, appPath, env, agentId) {
  const host = path.join(root, "userData/runtime/openclaw/node_modules/openclaw");
  const entry = path.join(host, "openclaw.mjs");
  const resolved = await fs.realpath(host);
  assert.ok(within(await fs.realpath(root), resolved), "CATALOG_RUNTIME_OUTSIDE_PROFILE");
  const node = path.join(path.dirname(appPath), "resources/node.exe");
  const loader = path.join(path.dirname(appPath), "resources/openclaw-archive-loader.mjs");
  const catalogEnv = {
    ...env,
    MICROCLAW_OPENCLAW_ARCHIVE: path.join(path.dirname(appPath), "resources/openclaw.asar"),
    MICROCLAW_OPENCLAW_RUNTIME_ROOT: path.join(root, "userData/runtime/openclaw"),
  };
  const { stdout } = await promisify(execFile)(
    node,
    [
      "--import",
      pathToFileURL(loader).href,
      entry,
      "gateway",
      "call",
      "tools.catalog",
      "--params",
      JSON.stringify({ agentId }),
      "--json",
      "--timeout",
      "30000",
    ],
    {
      env: catalogEnv,
      cwd: host,
      windowsHide: true,
      timeout: 120000,
      maxBuffer: 4 * 1024 * 1024,
    },
  );
  return projectCatalog(JSON.parse(stdout), agentId);
}

async function selectAgent(page, task, agentId) {
  await page.locator(".sp-brand-inner").click();
  await page
    .locator(".sp-agent-avatar-item")
    .filter({ hasText: task.agentLabels[agentId] })
    .click();
}

/** Subscribe before the UI send, retain only the requested agent's direct run. */
export async function sendGoalPrompt(page, agentId, prompt, sent) {
  await page.evaluate(
    ({ agentId }) => {
      const previous = window.__harborGoalTurn;
      const seenRunIds = new Set(previous?.seenRunIds ?? []);
      if (previous?.runId) seenRunIds.add(previous.runId);
      window.__harborGoalTurn?.dispose();
      const record = {
        tools: [],
        final: null,
        runId: null,
        sessionKey: null,
        overflow: false,
        seenRunIds,
      };
      const eligible = (event) =>
        event.sessionKey?.startsWith(`agent:${agentId}:`) &&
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
        if (select(event) && ["final", "error", "aborted"].includes(event.state))
          record.final = event;
      });
      const offTool = window.openclaw.chat.onToolEvent((event) => {
        if (select(event)) {
          if (record.tools.length < 500) record.tools.push(event);
          else record.overflow = true;
        }
      });
      record.dispose = () => {
        offChat();
        offTool();
      };
      window.__harborGoalTurn = record;
    },
    { agentId },
  );
  await page.locator(".home-input-box textarea").fill(prompt);
  await page.locator(".home-input-send:not(.home-input-send--stop)").click();
  await page.waitForFunction(() => Boolean(window.__harborGoalTurn?.runId), null, {
    timeout: 45000,
  });
  await sent();
  await page.waitForFunction(() => Boolean(window.__harborGoalTurn?.final), null, {
    timeout: 180000,
  });
  const observed = await bounded(
    page.evaluate(async () => {
      const record = window.__harborGoalTurn;
      record.dispose();
      if (record.overflow) throw new Error("GOAL_TOOL_EVIDENCE_OVERFLOW");
      const history = await window.openclaw.chat.loadHistory(record.final.sessionKey, {
        toolResultMaxChars: 131072,
      });
      return { final: record.final, tools: record.tools, messages: history.messages ?? [] };
    }),
    45000,
    "GOAL_HISTORY_TIMEOUT",
  );
  return normalizeGoalTurn(observed, prompt);
}

export async function executeGoals(config, work, checkpoint, progress, capture, task) {
  const { _electron } = await import("playwright");
  assert.equal(task.family, "goals");
  assert.ok(path.isAbsolute(work));
  const root = path.join(work, "profile");
  await progress("prepare-profile");
  const env = await createProfile(root, config, process.env, { task });
  try {
    await restoreModelProfile(root, config.model, env);
  } catch (error) {
    assert.equal(path.dirname(await fs.realpath(root)), await fs.realpath(work));
    await fs.rm(root, { recursive: true, force: true });
    throw error;
  }
  const marker = `HB-${randomUUID().slice(0, 8)}`;
  const fixture = {
    title: `${marker} 报销材料`,
    updatedTitle: `${marker} 差旅报销材料`,
    otherTitle: `${marker} 会议纪要`,
  };
  const sanitize = (value) =>
    JSON.parse(redactCredentials(JSON.stringify(value), [config.model?.apiKey]));
  let application, ownedChild, page, operationError;
  try {
    await progress("launch-desktop");
    application = await _electron.launch({
      executablePath: config.appPath,
      args: ["--user-data-dir=" + path.join(root, "userData")],
      env,
      timeout: 120000,
    });
    ownedChild = application.process();
    ownedChild.stdout?.resume();
    ownedChild.stderr?.resume();
    const paths = await application.evaluate(({ app }) => ({
      userData: app.getPath("userData"),
      home: app.getPath("home"),
    }));
    assert.ok(within(root, paths.userData) && within(root, paths.home));
    await progress("wait-for-window");
    page = await waitForDesktopWindow(application, capture, 600000, () =>
      startupFailed(path.join(root, "userData/diagnostics/electron-lifecycle.jsonl")),
    );
    assert.equal(
      path.resolve(await page.evaluate(() => window.openclaw.config.getStateDir())),
      path.join(root, "state"),
    );
    assert.equal(
      await page.evaluate(() => typeof window.openclaw.todos?.list === "function"),
      true,
      "GOALS_BUILD_REQUIRED",
    );
    const pluginRoot = path.join(path.dirname(config.appPath), "resources/microclaw-todos");
    const bundleHash = createHash("sha256");
    for (const file of ["package.json", "openclaw.plugin.json", "index.mjs", "store.mjs"])
      bundleHash.update(file).update(await fs.readFile(path.join(pluginRoot, file)));
    await checkpoint("isolated", {
      ok: true,
      pathsVerified: true,
      appSha256: await hashFile(config.appPath),
      appArchiveSha256: await hashFile(
        path.join(path.dirname(config.appPath), "resources/app.asar"),
      ),
      todoBundleSha256: bundleHash.digest("hex"),
      model: { provider: config.model.provider ?? "openai-compatible", id: config.model.id },
    });
    await safeCapture(capture, page, "isolated", { ok: true });
    await progress("observe-initial-state");
    const catalog = [];
    for (const agentId of task.agentIds)
      catalog.push(await readGoalCatalog(root, config.appPath, env, agentId));
    const initial = await readTodoSnapshot(root);
    assert.equal(initial.items.length, 0, "GOALS_PROFILE_NOT_EMPTY");
    await checkpoint("initial", { ok: true, marker, catalog, state: initial });
    await safeCapture(capture, page, "initial", { ok: true });
    let currentAgent;
    for (const step of task.steps) {
      await progress(step.name);
      if (currentAgent !== step.agentId) {
        await selectAgent(page, task, step.agentId);
        currentAgent = step.agentId;
      }
      if (step.newChat) await page.locator(".sp-create-btn").click();
      const prompt = step.prompt(fixture);
      const turn = await sendGoalPrompt(page, step.agentId, prompt, () =>
        safeCapture(capture, page, `${step.name}-sent`, {
          conversation: { user: prompt, assistant: "" },
        }),
      );
      const state = await readTodoSnapshot(root);
      const facts = sanitize({ ok: true, agentId: step.agentId, ...turn, state });
      await checkpoint(step.name, facts);
      await safeCapture(capture, page, step.name, facts);
      if (step.name === "a-created") {
        fixture.foreignId = state.items.find(
          (item) => item.agentId === step.agentId && item.text === fixture.title,
        )?.id;
        assert.ok(fixture.foreignId, "GOAL_CREATION_NOT_OBSERVED");
      }
    }
    await progress("goals-final");
    const views = [];
    for (const agentId of task.agentIds) {
      await selectAgent(page, task, agentId);
      await page
        .locator(".sp-section-header")
        .filter({ hasText: /^Goals$/ })
        .click();
      await page.locator('.todos-tracking[aria-busy="false"]').waitFor();
      await delay(100);
      views.push({
        agentId,
        route: new URL(page.url()).hash.slice(1),
        texts: await page.locator(".todo-label").allTextContents(),
      });
    }
    const final = { ok: true, state: await readTodoSnapshot(root), views };
    await checkpoint("goals-final", final);
    await safeCapture(capture, page, "goals-final", final);
  } catch (error) {
    operationError = error;
    await progress(undefined, {
      kind: "goals",
      errorCode: /^[A-Z][A-Z_]+$/.test(error.message ?? "")
        ? error.message
        : "GOALS_EXECUTION_FAILED",
    });
    await safeCapture(capture, page, "failure", { ok: false }).catch(() => {});
    throw error;
  } finally {
    const cleanup = await closeOwnedDesktop(application, ownedChild, root);
    await checkpoint("cleanup", cleanup);
    if (!cleanup.ok && !operationError) throw new Error("GOALS_CLEANUP_FAILED");
  }
}
