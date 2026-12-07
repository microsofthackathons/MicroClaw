import fs from "node:fs/promises";
import path from "node:path";
import { readConfig } from "./config.mjs";
import { ModelSetupError } from "./models.mjs";
import { VisualRecorder } from "./visual-evidence.mjs";
import { getCase, defaultTask } from "./cases.mjs";
import { protectConfig } from "./credentials.mjs";

delete process.env.DEBUG;
delete process.env.PWDEBUG;
const task = getCase(process.env.MICROCLAW_BENCH_TASK || defaultTask);
const evidence = {
  schema: 1,
  task: task.id,
  startedAt: Date.now(),
  status: "RUNNING",
  checkpoints: [],
};
const output = process.env.MICROCLAW_BENCH_EVIDENCE;
if (!output) throw new Error("Missing Harbor evidence path");
await fs.mkdir(path.dirname(output), { recursive: true });
let visuals;
const save = async () => {
  await fs.writeFile(output, JSON.stringify(evidence, null, 2));
  if (process.env.MICROCLAW_BENCH_REPORT_DIR) {
    await fs.mkdir(process.env.MICROCLAW_BENCH_REPORT_DIR, { recursive: true });
    await fs.writeFile(
      path.join(process.env.MICROCLAW_BENCH_REPORT_DIR, "evidence.json"),
      JSON.stringify(evidence, null, 2),
    );
  }
  await visuals?.update(evidence);
};
let protectionFailed = false;
if (process.platform === "win32") {
  try {
    await protectConfig(process.env.MICROCLAW_BENCH_CONFIG);
  } catch {
    protectionFailed = true;
  }
}
const { config, missing } = protectionFailed
  ? { config: undefined, missing: ["credentialStore.unavailable"] }
  : await readConfig(process.env.MICROCLAW_BENCH_CONFIG, task.id);
visuals = new VisualRecorder({
  directory: path.dirname(output),
  mirrorDirectory: process.env.MICROCLAW_BENCH_REPORT_DIR,
  privacy: config?.evidence?.privacy === "redacted" ? "redacted" : "local-details",
  secrets: [...(task.secrets?.(config) ?? []), config?.model?.apiKey],
  title: task.title,
  titles: task.visuals,
});
await save();
if (missing.length) {
  evidence.status = "BLOCKED";
  evidence.reason = "CONFIGURATION_REQUIRED";
  evidence.missing = missing;
} else if (process.platform !== "win32") {
  evidence.status = "BLOCKED";
  evidence.reason = "WINDOWS_REQUIRED";
} else {
  try {
    const checkpoint = async (name, facts) => {
      evidence.checkpoints.push({ name, at: Date.now(), ...facts });
      await save();
    };
    const progress = async (stage, failure) => {
      if (stage) evidence.currentStage = stage;
      if (failure) evidence.failure = failure;
      await save();
    };
    if (task.family === "local-model") {
      const { executeLocalModelLifecycle } = await import("./local-model-desktop.mjs");
      await executeLocalModelLifecycle(
        config,
        process.env.MICROCLAW_BENCH_WORK,
        checkpoint,
        progress,
        (page, name, facts) => visuals.capture(page, name, facts),
        task,
      );
    } else if (task.family === "cloud-model") {
      const { executeCloudModelLifecycle } = await import("./cloud-model-desktop.mjs");
      await executeCloudModelLifecycle(
        config,
        process.env.MICROCLAW_BENCH_WORK,
        checkpoint,
        progress,
        (page, name, facts) => visuals.capture(page, name, facts),
        task,
      );
    } else if (task.family === "web-search") {
      const { executeWebSearchLifecycle } = await import("./web-search-desktop.mjs");
      await executeWebSearchLifecycle(
        config,
        process.env.MICROCLAW_BENCH_WORK,
        checkpoint,
        progress,
        (page, name, facts) => visuals.capture(page, name, facts),
        task,
      );
    } else if (task.family === "settings-smoke") {
      const { executeSettingsUiSmoke } = await import("./settings-smoke-desktop.mjs");
      await executeSettingsUiSmoke(
        config,
        process.env.MICROCLAW_BENCH_WORK,
        checkpoint,
        progress,
        (page, name, facts) => visuals.capture(page, name, facts),
        task,
      );
    } else {
      const { executeGoals } = await import("./goals-desktop.mjs");
      await executeGoals(
        config,
        process.env.MICROCLAW_BENCH_WORK,
        checkpoint,
        progress,
        (page, name, facts) => visuals.capture(page, name, facts),
        task,
      );
    }
    evidence.status = "COMPLETE";
  } catch (error) {
    const blocked = error instanceof ModelSetupError && evidence.checkpoints.length === 0;
    evidence.status = blocked ? "BLOCKED" : "FAIL";
    evidence.reason = blocked ? error.code : "EXECUTION_FAILED";
    evidence.errorType = ["TimeoutError", "AssertionError"].includes(error.name)
      ? error.name
      : "Error";
  }
}
evidence.finishedAt = Date.now();
evidence.durationMs = evidence.finishedAt - evidence.startedAt;
await save();
process.stdout.write(evidence.status + "\n");
