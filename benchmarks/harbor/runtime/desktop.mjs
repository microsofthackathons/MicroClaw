import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import net from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID, createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { MODEL_API_KEY_ENV, modelSettings, restoreModelProfile } from "./models.mjs";
import { getCase } from "./cases.mjs";
import { bounded } from "./bounded.mjs";
const within = (root, candidate) => {
  const relative = path.relative(root, candidate);
  return relative !== "" && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
};
async function port() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const value = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return value;
}
async function until(read, predicate, timeout = 120000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(250);
  }
  throw new Error("Checkpoint timed out");
}

export async function startupFailed(filename) {
  const stat = await fs.lstat(filename).catch(() => undefined);
  if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > 4 * 1024 * 1024) return false;
  const lines = (await fs.readFile(filename, "utf8")).trim().split(/\r?\n/);
  for (const line of lines.reverse()) {
    try {
      const event = JSON.parse(line);
      if (event.event === "startup-outcome") return event.status === "failed";
      if (
        event.event === "gateway-security-stop-requested" &&
        typeof event.reason === "string" &&
        event.reason.startsWith("Automatic readiness failed:")
      )
        return true;
    } catch {
      /* A concurrent writer may not have finished its last line. */
    }
  }
  return false;
}

export async function waitForDesktopWindow(
  application,
  capture = async () => {},
  timeout = 600000,
  failed = async () => false,
) {
  const started = Date.now();
  let first,
    firstError,
    captured = false;
  void application.firstWindow({ timeout }).then(
    (page) => {
      first = page;
    },
    (error) => {
      firstError = error;
    },
  );
  while (Date.now() - started < timeout) {
    if (await failed()) throw new Error("DESKTOP_STARTUP_FAILED");
    if (firstError) throw firstError;
    if (first && !captured) {
      await capture(first, "desktop-startup", { phase: "preparing" });
      captured = true;
    }
    for (const candidate of application.windows()) {
      if (candidate.isClosed()) continue;
      const ready = await bounded(
        candidate.evaluate(() =>
          Boolean(
            window.openclaw?.todos &&
            document.querySelector('[data-testid="settings-shortcut"]')?.getClientRects().length,
          ),
        ),
        5000,
        "DESKTOP_READ_TIMEOUT",
      ).catch((error) => {
        if (/closed|destroyed|navigation|context|DESKTOP_READ_TIMEOUT/i.test(error.message))
          return false;
        throw error;
      });
      if (ready) {
        candidate.setDefaultTimeout(30000);
        return candidate;
      }
    }
    await delay(500);
  }
  const visible = application.windows().find((candidate) => !candidate.isClosed());
  if (visible) await capture(visible, "desktop-startup-timeout", { phase: "preparing" });
  throw new Error("DESKTOP_STARTUP_TIMEOUT");
}

export async function createProfile(root, config, baseEnvironment = process.env, options = {}) {
  const task = options.task ?? getCase();
  assert.ok(["goals", "local-model", "cloud-model"].includes(task.family));
  await fs.mkdir(root, { recursive: false });
  for (const name of [
    "home",
    "appData",
    "userData",
    "sessionData",
    "localAppData",
    "temp",
    "state/workspace",
  ])
    await fs.mkdir(path.join(root, name), { recursive: true });
  const gatewayPort = await port();
  const model = modelSettings(config.model, options);
  const appConfig = {
    // Fresh 11.13 profiles already have their explicit plugin policy; skip legacy migration.
    meta: { migrations: { skillWorkshopPlugin: true } },
    cron: { enabled: false },
    gateway: {
      mode: "local",
      bind: "loopback",
      port: gatewayPort,
      auth: { mode: "token", token: randomUUID() },
    },
    agents: {
      defaults: {
        workspace: path.join(root, "state/workspace"),
        model: { primary: model.primary },
      },
    },
    ...(model.models ? { models: model.models } : {}),
    tools: { allow: options.allowedTools ?? task.allowedTools },
    skills: { allowBundled: options.skills ?? [] },
    plugins: {
      allow: model.plugins,
      entries: Object.fromEntries(model.plugins.map((id) => [id, { enabled: true }])),
    },
  };
  if (task.family === "goals") {
    assert.ok(Array.isArray(task.agentIds) && task.agentIds.length > 0);
    assert.ok(task.agentIds.every((id) => /^[a-z0-9][a-z0-9-]{0,63}$/.test(id)));
    appConfig.agents.ownership = "explicit";
    appConfig.agents.entries = Object.fromEntries(task.agentIds.map((id) => [id, { skills: [] }]));
    appConfig.plugins.allow = [...new Set([...appConfig.plugins.allow, "microclaw-todos"])];
    appConfig.plugins.entries["microclaw-todos"] = { enabled: true };
  }
  await fs.writeFile(path.join(root, "state/openclaw.json"), JSON.stringify(appConfig));
  await fs.writeFile(
    path.join(root, "userData/settings.json"),
    JSON.stringify({
      autoStart: false,
      minimizeToTray: false,
      language: task.language ?? "en-US",
    }),
  );
  const marker = path.join(root, "profile.json");
  const markerToken = randomUUID();
  await fs.writeFile(
    marker,
    JSON.stringify({ kind: "microclaw.test-profile.v1", disposable: true, token: markerToken }),
  );
  const env = Object.fromEntries(
    Object.entries(baseEnvironment).filter(
      ([key]) =>
        !/TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL|^MICROCLAW_|^OPENCLAW_|^NODE_OPTIONS$|^ELECTRON_RUN_AS_NODE$|^DEBUG$/i.test(
          key,
        ),
    ),
  );
  Object.assign(env, {
    HOME: path.join(root, "home"),
    USERPROFILE: path.join(root, "home"),
    APPDATA: path.join(root, "appData"),
    LOCALAPPDATA: path.join(root, "localAppData"),
    TEMP: path.join(root, "temp"),
    TMP: path.join(root, "temp"),
    TMPDIR: path.join(root, "temp"),
    OPENCLAW_STATE_DIR: path.join(root, "state"),
    OPENCLAW_CONFIG_PATH: path.join(root, "state/openclaw.json"),
    MICROCLAW_TEST_PROFILE: marker,
    MICROCLAW_TEST_PROFILE_TOKEN: markerToken,
  });
  if (config.model.provider === "github-copilot") env.MICROCLAW_INTERNAL_GITHUB_COPILOT = "1";
  else if (typeof config.model.apiKey === "string") env[MODEL_API_KEY_ENV] = config.model.apiKey;
  Object.assign(env, task.environment?.(config));
  return env;
}

/** Close only the owned test desktop and verify its Gateway children exited normally. */
export async function closeOwnedDesktop(application, ownedChild, root) {
  let cleanup = Boolean(application);
  let forced = false;
  if (application) {
    try {
      const child = ownedChild;
      await bounded(
        application.evaluate(({ app }) => {
          setImmediate(() => app.quit());
        }),
        10000,
        "DESKTOP_QUIT_TIMEOUT",
      );
      await until(
        async () => child.exitCode !== null || child.signalCode !== null,
        Boolean,
        345000,
      );
      assert.equal(child.exitCode, 0);
      assert.equal(child.signalCode, null);
      // Check recorded Gateway children have exited, without terminating any unrelated app.
      const log = await fs.readFile(
        path.join(root, "userData/diagnostics/electron-lifecycle.jsonl"),
        "utf8",
      );
      const records = log
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line));
      const pids = [
        ...new Set(records.filter((r) => r.event === "gateway-spawned").map((r) => r.gatewayPid)),
      ];
      assert.ok(pids.length > 0);
      assert.ok(
        pids.every((pid) =>
          records.some(
            (r) =>
              r.event === "gateway-stop-complete" &&
              r.gatewayPid === pid &&
              r.mode === "graceful" &&
              r.exitCode === 0 &&
              r.signal === null,
          ),
        ),
      );
      assert.equal(
        records.some(
          (r) => r.event === "gateway-stop-force-fallback" || r.event === "gateway-stop-failed",
        ),
        false,
      );
      await until(
        async () =>
          pids.every((pid) => {
            try {
              process.kill(pid, 0);
              return false;
            } catch (error) {
              return error.code === "ESRCH";
            }
          }),
        Boolean,
        20000,
      );
    } catch {
      cleanup = false;
      const child = ownedChild;
      if (child && child.exitCode === null && child.signalCode === null && child.pid) {
        forced = true;
        await promisify(execFile)("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
          windowsHide: true,
        }).catch(() => {});
      }
    }
  }
  return { ok: cleanup, forced };
}
