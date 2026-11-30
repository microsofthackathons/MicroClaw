import path from "node:path";
import fs from "node:fs/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const support = fileURLToPath(new URL("../support/credentials/", import.meta.url));
export const MODEL_API_KEY_ENV = "MICROCLAW_BENCH_MODEL_API_KEY";

export class ModelSetupError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function modelSettings(model) {
  if (model.provider === "github-copilot") {
    return {
      primary: `github-copilot/${model.id}`,
      plugins: ["github-copilot"],
      models: undefined,
    };
  }
  const primaryModel = {
    id: model.id,
    name: "Harbor test model",
    reasoning: false,
    input: ["text"],
    contextWindow: 32768,
    maxTokens: 4096,
  };
  const providers = {
    "bench-model": {
      baseUrl: model.baseUrl,
      api: "openai-completions",
      apiKey: { source: "env", provider: "default", id: MODEL_API_KEY_ENV },
      models: [primaryModel],
    },
  };
  return {
    primary: `bench-model/${model.id}`,
    plugins: [],
    models: {
      mode: "merge",
      providers,
    },
  };
}

// Capture both streams privately. Child errors must never expose decrypted cache content.
export async function credentialCommand(executable, args, env, timeoutMs = 90000) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "",
      bytes = 0,
      failed = false;
    const kill = () => {
      if (failed) return;
      failed = true;
      if (process.platform === "win32" && child.pid) {
        const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
        });
        killer.on("error", () => child.kill());
      } else child.kill();
    };
    const timer = setTimeout(kill, timeoutMs);
    child.stdout.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) kill();
      else output += chunk.toString("utf8");
    });
    child.stderr.resume();
    child.on("error", () => {
      clearTimeout(timer);
      reject(new ModelSetupError("COPILOT_CREDENTIAL_PROCESS_FAILED"));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (failed || code !== 0) reject(new ModelSetupError("COPILOT_CREDENTIAL_PROCESS_FAILED"));
      else resolve(output.trim());
    });
  });
}

export async function restoreModelProfile(root, model, env, run = credentialCommand) {
  if (model.provider !== "github-copilot") return;
  if (process.platform !== "win32") throw new ModelSetupError("COPILOT_WINDOWS_REQUIRED");
  const state = path.join(root, "state");
  const marker = JSON.parse(await fs.readFile(path.join(root, "profile.json"), "utf8"));
  if (
    marker.kind !== "microclaw.test-profile.v1" ||
    marker.disposable !== true ||
    marker.token !== env.MICROCLAW_TEST_PROFILE_TOKEN ||
    path.resolve(env.MICROCLAW_TEST_PROFILE) !== path.join(root, "profile.json") ||
    path.resolve(env.OPENCLAW_STATE_DIR) !== state
  )
    throw new ModelSetupError("COPILOT_INVALID_TEST_PROFILE");
  await run(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-File",
      path.join(support, "copilot-test-credential-cache.ps1"),
      "-Action",
      "Restore",
      "-IsolatedProfile",
      "-StateDirectory",
      state,
      "-CachePath",
      model.credentialCache,
      "-OpenClawPackageDirectory",
      model.runtimeDir,
    ],
    env,
  );
  let summary;
  try {
    summary = JSON.parse(
      await run(
        process.execPath,
        [path.join(support, "copilot-test-credentials.mjs"), "status", model.runtimeDir, state],
        env,
      ),
    );
  } catch {
    throw new ModelSetupError("COPILOT_PROFILE_UNAVAILABLE");
  }
  if (summary.provider !== "github-copilot" || summary.profileCount < 1)
    throw new ModelSetupError("COPILOT_PROFILE_UNAVAILABLE");
}
