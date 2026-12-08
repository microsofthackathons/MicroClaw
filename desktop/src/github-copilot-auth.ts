import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { CREATE_NO_WINDOW } from "./constants";
import {
  resolveGitHubCopilotConfigRuntimePath,
  parseGitHubCopilotWorkerTiming,
  type GitHubCopilotWorkerTiming,
} from "./github-copilot-auth-worker";

const MESSAGE_PREFIX = "MICROCLAW_COPILOT_AUTH:";
const GITHUB_DEVICE_URL = "https://github.com/login/device";
const AUTH_TIMEOUT_MS = 20 * 60_000;
const CLI_TIMEOUT_MS = 30_000;
export const GITHUB_COPILOT_CATALOG_TIMEOUT_MS = 210_000;
export const GITHUB_COPILOT_CATALOG_CACHE_MS = 60_000;
export const GITHUB_COPILOT_CATALOG_FOREGROUND_WAIT_MS = 4_000;
export const GITHUB_COPILOT_CATALOG_DISCOVERY_WAIT_BUDGET_MS = 40_000;
const GATEWAY_CATALOG_MAX_DISCOVERY_ROUNDS = 7;
const GATEWAY_CATALOG_TRANSIENT_RETRY_DELAY_MS = 400;
const GATEWAY_CATALOG_MAX_TRANSIENT_RETRIES = 2;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const AUTH_STATUS_CACHE_MS = 30_000;
const MAX_GATEWAY_MODELS = 5_000;
// OpenClaw uses agents/main/agent as the inherited auth root, independent of the routed default.
export const GITHUB_COPILOT_AUTH_AGENT_ID = "main";

let authStatusCache: { value: { authenticated: boolean }; expiresAt: number } | null = null;
let authStatusInFlight: Promise<{ authenticated: boolean }> | null = null;
let modelCatalogCache: { models: GitHubCopilotModel[]; expiresAt: number } | null = null;
let modelCatalogInFlight: Promise<GitHubCopilotModel[]> | null = null;
let modelCatalogGeneration = 0;

export interface GitHubCopilotAuthRuntime {
  nodePath: string;
  entryPath: string;
  workerPath: string;
  openClawPackageDir: string;
  stateDir: string;
  compileCacheDir: string;
}

export interface GitHubCopilotModel {
  id: string;
  name: string;
}

export interface GitHubCopilotDisconnectResult {
  disconnected: true;
  removedProfiles: number;
}

export type GitHubCopilotAuthEvent =
  | {
      sessionId: string;
      status: "code";
      verificationUrl: string;
      userCode: string;
      expiresInMs: number;
    }
  | { sessionId: string; status: "success"; defaultModel?: string }
  | { sessionId: string; status: "cancelled" }
  | { sessionId: string; status: "error"; message: string };

type WorkerMessage =
  | GitHubCopilotWorkerTiming
  | {
      type: "device-code";
      verificationUrl: string;
      userCode: string;
      expiresInMs: number;
    }
  | { type: "open-url"; url: string }
  | { type: "cancelled" }
  | { type: "models"; models: GitHubCopilotModel[] }
  | { type: "complete"; profileCount: number; defaultModel?: string }
  | { type: "failure"; message: string };

interface ActiveLogin {
  sessionId: string;
  startedAt: number;
  workerReady: boolean;
  child: ChildProcess;
  timeout: ReturnType<typeof setTimeout>;
  terminal: boolean;
  stdoutBuffer: string;
  code: Extract<GitHubCopilotAuthEvent, { status: "code" }> | null;
  codeExpiresAt: number;
  cancellationRequested: boolean;
  failureMessage?: string;
  outcome?: "success" | "cancelled" | "error";
  closed: Promise<void>;
}

function isSafeNodePath(nodePath: string): boolean {
  return !path.isAbsolute(nodePath) || fs.existsSync(nodePath);
}

function buildSpawnEnvironment(runtime: GitHubCopilotAuthRuntime): NodeJS.ProcessEnv {
  return {
    ...process.env,
    OPENCLAW_STATE_DIR: runtime.stateDir,
    NODE_COMPILE_CACHE: runtime.compileCacheDir,
    OPENCLAW_NO_RESPAWN: "1",
  };
}

function spawnOptions(runtime: GitHubCopilotAuthRuntime) {
  return {
    cwd: runtime.openClawPackageDir,
    env: buildSpawnEnvironment(runtime),
    stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
    windowsHide: true,
    ...(process.platform === "win32" ? { creationFlags: CREATE_NO_WINDOW } : {}),
  };
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Invalid GitHub Copilot authentication message: ${field}`);
  }
  return value;
}

export function parseGitHubCopilotWorkerLine(line: string): WorkerMessage | undefined {
  if (!line.startsWith(MESSAGE_PREFIX)) return undefined;

  let payload: unknown;
  try {
    payload = JSON.parse(line.slice(MESSAGE_PREFIX.length));
  } catch {
    throw new Error("Invalid GitHub Copilot authentication message");
  }
  if (!payload || typeof payload !== "object") {
    throw new Error("Invalid GitHub Copilot authentication message");
  }

  const value = payload as Record<string, unknown>;
  if (value.type === "timing") return parseGitHubCopilotWorkerTiming(value);
  if (value.type === "device-code") {
    if (value.verificationUrl !== GITHUB_DEVICE_URL) {
      throw new Error("GitHub Copilot returned an unexpected verification URL");
    }
    const userCode = requireString(value.userCode, "userCode").toUpperCase();
    const expiresInMs = Number(value.expiresInMs);
    if (!/^[A-Z0-9-]{4,20}$/.test(userCode) || !Number.isFinite(expiresInMs) || expiresInMs <= 0) {
      throw new Error("Invalid GitHub Copilot device code");
    }
    return {
      type: "device-code",
      verificationUrl: GITHUB_DEVICE_URL,
      userCode,
      expiresInMs,
    };
  }
  if (value.type === "open-url") {
    if (value.url !== GITHUB_DEVICE_URL) {
      throw new Error("GitHub Copilot returned an unexpected verification URL");
    }
    return { type: "open-url", url: GITHUB_DEVICE_URL };
  }
  if (value.type === "complete") {
    const profileCount = Number(value.profileCount);
    if (!Number.isInteger(profileCount) || profileCount < 1) {
      throw new Error("GitHub Copilot authentication did not create a credential profile");
    }
    return {
      type: "complete",
      profileCount,
      defaultModel: typeof value.defaultModel === "string" ? value.defaultModel : undefined,
    };
  }
  if (value.type === "cancelled") return { type: "cancelled" };
  if (value.type === "models") {
    if (!Array.isArray(value.models) || value.models.length > 500) {
      throw new Error("Invalid GitHub Copilot model catalog");
    }
    const models = value.models.map((model): GitHubCopilotModel => {
      if (!model || typeof model !== "object") {
        throw new Error("Invalid GitHub Copilot model catalog");
      }
      const item = model as Record<string, unknown>;
      const id = requireString(item.id, "model.id");
      const name = requireString(item.name, "model.name");
      if (!id.startsWith("github-copilot/")) {
        throw new Error("Invalid GitHub Copilot model reference");
      }
      return { id, name };
    });
    return {
      type: "models",
      models: [...new Map(models.map((model) => [model.id, model])).values()].sort((left, right) =>
        left.name.localeCompare(right.name),
      ),
    };
  }
  if (value.type === "failure") {
    return { type: "failure", message: requireString(value.message, "message").slice(0, 500) };
  }
  throw new Error("Unknown GitHub Copilot authentication message");
}

export function parseGitHubCopilotAuthStatus(output: string): boolean {
  let payload: unknown;
  try {
    payload = JSON.parse(output);
  } catch {
    throw new Error("Invalid GitHub Copilot authentication status");
  }
  if (!payload || typeof payload !== "object") {
    throw new Error("Invalid GitHub Copilot authentication status");
  }

  const parsed = payload as {
    auth?: { oauth?: { providers?: unknown } };
  };
  return parseGitHubCopilotProviderHealth(parsed.auth?.oauth?.providers);
}

function parseGitHubCopilotProviderHealth(providers: unknown): boolean {
  if (!Array.isArray(providers)) {
    throw new Error("Invalid GitHub Copilot authentication status");
  }

  const provider = providers.find(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      (entry as { provider?: unknown }).provider === "github-copilot",
  ) as { status?: unknown; profiles?: unknown } | undefined;
  if (!provider) return false;

  const isUsableStatus = (status: unknown) =>
    status === "ok" || status === "static" || status === "expiring";
  if (Array.isArray(provider.profiles)) {
    const hasUsableProfile = provider.profiles.some(
      (profile) =>
        profile &&
        typeof profile === "object" &&
        isUsableStatus((profile as { status?: unknown }).status),
    );
    if (hasUsableProfile) return true;
  }
  return isUsableStatus(provider.status);
}

export function parseGitHubCopilotGatewayAuthStatus(payload: unknown): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Invalid GitHub Copilot authentication status");
  }
  return parseGitHubCopilotProviderHealth((payload as { providers?: unknown }).providers);
}

export function parseGitHubCopilotDisconnectResult(output: string): GitHubCopilotDisconnectResult {
  let payload: unknown;
  try {
    payload = JSON.parse(output);
  } catch {
    throw new Error("Invalid GitHub Copilot disconnect response");
  }

  return parseGitHubCopilotDisconnectPayload(payload);
}

function parseGitHubCopilotDisconnectPayload(payload: unknown): GitHubCopilotDisconnectResult {
  if (!payload || typeof payload !== "object") {
    throw new Error("Invalid GitHub Copilot disconnect response");
  }

  const result = payload as { provider?: unknown; removedProfiles?: unknown };
  if (result.provider !== "github-copilot" || !Array.isArray(result.removedProfiles)) {
    throw new Error("Invalid GitHub Copilot disconnect response");
  }
  if (
    result.removedProfiles.length > 100 ||
    result.removedProfiles.some(
      (profileId) => typeof profileId !== "string" || !profileId.trim() || profileId.length > 500,
    )
  ) {
    throw new Error("Invalid GitHub Copilot disconnect response");
  }

  return { disconnected: true, removedProfiles: result.removedProfiles.length };
}

export function parseGitHubCopilotGatewayModels(payload: unknown): GitHubCopilotModel[] {
  if (!payload || typeof payload !== "object") {
    throw new Error("Invalid GitHub Copilot Gateway model list");
  }
  const entries = (payload as { models?: unknown }).models;
  if (!Array.isArray(entries) || entries.length > MAX_GATEWAY_MODELS) {
    throw new Error("Invalid GitHub Copilot Gateway model list");
  }

  const models = new Map<string, GitHubCopilotModel>();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const value = entry as Record<string, unknown>;
    if (value.provider !== "github-copilot" || typeof value.id !== "string") continue;
    const rawId = value.id.trim();
    const modelId = rawId.startsWith("github-copilot/")
      ? rawId.slice("github-copilot/".length)
      : rawId;
    if (!modelId || modelId.length > 500 || modelId.includes("/")) continue;
    const rawName = typeof value.name === "string" ? value.name.trim() : "";
    const name = rawName && rawName.length <= 500 ? rawName : modelId;
    const id = `github-copilot/${modelId}`;
    models.set(id, { id, name });
  }
  return [...models.values()].sort(
    (left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
  );
}

export function invalidateGitHubCopilotAuthStatusCache(): void {
  authStatusCache = null;
  modelCatalogCache = null;
  modelCatalogInFlight = null;
  modelCatalogGeneration += 1;
}

export function buildGitHubCopilotModelsArgs(): string[] {
  return [
    "models",
    "list",
    "--refresh",
    "--all",
    "--provider",
    "github-copilot",
    "--agent",
    GITHUB_COPILOT_AUTH_AGENT_ID,
    "--json",
  ];
}

export function parseGitHubCopilotCliModels(output: string): GitHubCopilotModel[] {
  let payload: unknown;
  try {
    payload = JSON.parse(output);
  } catch {
    throw new Error("Invalid GitHub Copilot model list");
  }
  const models =
    payload && typeof payload === "object" ? (payload as { models?: unknown }).models : undefined;
  if (!Array.isArray(models) || models.length > MAX_GATEWAY_MODELS) {
    throw new Error("Invalid GitHub Copilot model list");
  }
  return parseGitHubCopilotGatewayModels({
    models: models.flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const model = entry as Record<string, unknown>;
      if (typeof model.key !== "string" || !model.key.startsWith("github-copilot/")) return [];
      return [{ provider: "github-copilot", id: model.key, name: model.name }];
    }),
  });
}

export function buildGitHubCopilotAuthStatusArgs(): string[] {
  return ["models", "status", "--agent", GITHUB_COPILOT_AUTH_AGENT_ID, "--json"];
}

export function buildGitHubCopilotLogoutArgs(): string[] {
  return [
    "infer",
    "model",
    "auth",
    "logout",
    "--provider",
    "github-copilot",
    "--agent",
    GITHUB_COPILOT_AUTH_AGENT_ID,
    "--json",
  ];
}

async function runOpenClawJson(
  runtime: GitHubCopilotAuthRuntime,
  args: string[],
  timeoutMs = CLI_TIMEOUT_MS,
): Promise<string> {
  if (!isSafeNodePath(runtime.nodePath) || !fs.existsSync(runtime.entryPath)) {
    throw new Error("OpenClaw CLI was not found");
  }

  return new Promise<string>((resolve, reject) => {
    const child = spawn(runtime.nodePath, [runtime.entryPath, ...args], spawnOptions(runtime));
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve(stdout);
    };
    const timeout = setTimeout(() => {
      child.kill();
      finish(new Error("OpenClaw model query timed out"));
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (Buffer.byteLength(stdout) > MAX_OUTPUT_BYTES) {
        child.kill();
        finish(new Error("OpenClaw model query returned too much data"));
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString("utf8")}`.slice(-8_192);
    });
    child.on("error", (error) => finish(error));
    child.on("close", (code) => {
      if (code === 0) finish();
      else finish(new Error(stderr.trim() || `OpenClaw model query exited with code ${code}`));
    });
  });
}

export async function getGitHubCopilotAuthStatus(
  runtime: GitHubCopilotAuthRuntime,
  queryGateway?: () => Promise<unknown>,
): Promise<{ authenticated: boolean }> {
  if (authStatusCache && authStatusCache.expiresAt > Date.now()) return authStatusCache.value;
  if (authStatusInFlight) return authStatusInFlight;

  authStatusInFlight = (async () => {
    if (queryGateway) {
      try {
        const value = {
          authenticated: parseGitHubCopilotGatewayAuthStatus(await queryGateway()),
        };
        authStatusCache = { value, expiresAt: Date.now() + AUTH_STATUS_CACHE_MS };
        return value;
      } catch (error) {
        console.warn("[github-copilot-auth] Gateway auth status unavailable:", error);
        // The CLI remains the compatibility fallback for unavailable or older Gateways.
      }
    }

    const output = await runOpenClawJson(runtime, buildGitHubCopilotAuthStatusArgs());
    const value = { authenticated: parseGitHubCopilotAuthStatus(output) };
    authStatusCache = { value, expiresAt: Date.now() + AUTH_STATUS_CACHE_MS };
    return value;
  })().finally(() => {
    authStatusInFlight = null;
  });
  return authStatusInFlight;
}

export async function disconnectGitHubCopilot(
  runtime: GitHubCopilotAuthRuntime,
): Promise<GitHubCopilotDisconnectResult> {
  try {
    const output = await runOpenClawJson(runtime, buildGitHubCopilotLogoutArgs());
    return parseGitHubCopilotDisconnectResult(output);
  } finally {
    invalidateGitHubCopilotAuthStatusCache();
  }
}

export interface GitHubCopilotCatalogQueryOptions {
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  foregroundWaitThresholdMs?: number;
  discoveryWaitBudgetMs?: number;
  maxDiscoveryRounds?: number;
  transientRetryDelayMs?: number;
  maxTransientRetries?: number;
}

function isRetryableGatewayCatalogError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /AbortError|This operation was aborted|Model catalog changed while preparing|Model catalog is not ready|UNAVAILABLE|not ready/i.test(
    message,
  );
}

async function queryGatewayGitHubCopilotModels(
  queryGateway: (params: Record<string, unknown>, timeoutMs: number) => Promise<unknown>,
  isCurrent: () => boolean,
  options: GitHubCopilotCatalogQueryOptions = {},
): Promise<GitHubCopilotModel[]> {
  const now = options.now ?? (() => performance.now());
  const wait =
    options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const foregroundWaitThresholdMs =
    options.foregroundWaitThresholdMs ?? GITHUB_COPILOT_CATALOG_FOREGROUND_WAIT_MS;
  const discoveryWaitBudgetMs =
    options.discoveryWaitBudgetMs ?? GITHUB_COPILOT_CATALOG_DISCOVERY_WAIT_BUDGET_MS;
  const maxDiscoveryRounds = options.maxDiscoveryRounds ?? GATEWAY_CATALOG_MAX_DISCOVERY_ROUNDS;
  const transientRetryDelayMs =
    options.transientRetryDelayMs ?? GATEWAY_CATALOG_TRANSIENT_RETRY_DELAY_MS;
  const maxTransientRetries = options.maxTransientRetries ?? GATEWAY_CATALOG_MAX_TRANSIENT_RETRIES;

  const baseParams = {
    agentId: GITHUB_COPILOT_AUTH_AGENT_ID,
    provider: "github-copilot",
    view: "all",
  };
  const deadline = now() + discoveryWaitBudgetMs;
  let transientRetries = 0;

  const queryOnce = async (
    params: Record<string, unknown>,
  ): Promise<{ models: GitHubCopilotModel[]; elapsedMs: number }> => {
    while (true) {
      const startedAt = now();
      try {
        const models = parseGitHubCopilotGatewayModels(
          await queryGateway(params, GITHUB_COPILOT_CATALOG_TIMEOUT_MS),
        );
        return { models, elapsedMs: Math.max(0, now() - startedAt) };
      } catch (error) {
        if (
          !isCurrent() ||
          transientRetries >= maxTransientRetries ||
          !isRetryableGatewayCatalogError(error)
        ) {
          throw error;
        }
        transientRetries += 1;
        await wait(transientRetryDelayMs);
        if (!isCurrent()) return { models: [], elapsedMs: 0 };
      }
    }
  };

  // A nonempty prepared catalog can contain only the bundled manifest.
  // Refresh account discovery so newly available models reach the pickers.
  let attempt = await queryOnce({ ...baseParams, refresh: true });
  if (attempt.models.length > 0 || !isCurrent()) return attempt.models;

  // OpenClaw caps foreground catalog discovery waits at 5s (MODEL_CATALOG_FOREGROUND_WAIT_MS)
  // while discovery continues in the background. When refresh hits that cutoff and returns [],
  // probe the prepared cache first (in case background discovery just finished) and otherwise
  // re-attach to the in-flight refresh until models appear or the discovery budget expires.
  for (
    let round = 0;
    round < maxDiscoveryRounds &&
    attempt.elapsedMs >= foregroundWaitThresholdMs &&
    now() < deadline &&
    isCurrent();
    round += 1
  ) {
    const prepared = await queryOnce({ ...baseParams, preparedOnly: true });
    if (prepared.models.length > 0 || !isCurrent()) return prepared.models;
    if (now() >= deadline) break;
    attempt = await queryOnce({ ...baseParams, refresh: true });
    if (attempt.models.length > 0 || !isCurrent()) return attempt.models;
  }

  return [];
}

export async function listGitHubCopilotModels(
  runtime: GitHubCopilotAuthRuntime,
  queryGateway?: (params: Record<string, unknown>, timeoutMs: number) => Promise<unknown>,
  options?: GitHubCopilotCatalogQueryOptions,
): Promise<GitHubCopilotModel[]> {
  if (modelCatalogCache && modelCatalogCache.expiresAt > Date.now())
    return modelCatalogCache.models;
  if (modelCatalogInFlight) return modelCatalogInFlight;

  const generation = modelCatalogGeneration;
  const request = (async () => {
    if (queryGateway) {
      try {
        const refreshed = await queryGatewayGitHubCopilotModels(
          queryGateway,
          () => generation === modelCatalogGeneration,
          options,
        );
        if (refreshed.length > 0) return refreshed;
      } catch (error) {
        console.warn("[github-copilot-auth] Gateway model catalog unavailable:", error);
      }
    }
    if (generation !== modelCatalogGeneration) return [];
    const output = await runOpenClawJson(
      runtime,
      buildGitHubCopilotModelsArgs(),
      GITHUB_COPILOT_CATALOG_TIMEOUT_MS,
    );
    return parseGitHubCopilotCliModels(output);
  })();
  const inFlight = request
    .then((models) => {
      if (models.length > 0 && generation === modelCatalogGeneration)
        modelCatalogCache = {
          models,
          expiresAt: Date.now() + GITHUB_COPILOT_CATALOG_CACHE_MS,
        };
      return models;
    })
    .finally(() => {
      if (modelCatalogInFlight === inFlight) modelCatalogInFlight = null;
    });
  modelCatalogInFlight = inFlight;
  return inFlight;
}

export class GitHubCopilotAuthManager {
  private active: ActiveLogin | null = null;

  constructor(
    private readonly emit: (event: GitHubCopilotAuthEvent) => void,
    private readonly openExternal: (url: string) => Promise<void>,
    private readonly logTiming: (record: Record<string, string | number>) => void = () => {},
  ) {}

  private recordTiming(
    active: ActiveLogin,
    timing: {
      phase: string;
      status: string;
      elapsedMs?: number;
      durationMs?: number;
      attempt?: number;
      httpStatus?: number;
    },
    source: "main" | "worker" = "main",
  ): void {
    const totalElapsedMs = Math.max(0, Math.round(performance.now() - active.startedAt));
    const record: Record<string, string | number> = {
      sessionId: active.sessionId,
      source,
      phase: timing.phase,
      status: timing.status,
      elapsedMs: timing.elapsedMs ?? totalElapsedMs,
      totalElapsedMs,
    };
    if (active.child.pid !== undefined) record.workerPid = active.child.pid;
    for (const key of ["durationMs", "attempt", "httpStatus"] as const) {
      if (timing[key] !== undefined) record[key] = timing[key];
    }
    if (timing.phase === "login-total" && timing.status !== "started")
      record.durationMs = totalElapsedMs;
    try {
      this.logTiming(record);
    } catch {
      /* Logging must not interrupt login. */
    }
  }

  getLoginSession(): {
    sessionId: string;
    cancelling: boolean;
    code: Extract<GitHubCopilotAuthEvent, { status: "code" }> | null;
  } | null {
    const active = this.active;
    if (!active || active.terminal) return null;
    return {
      sessionId: active.sessionId,
      cancelling: active.cancellationRequested,
      code: active.code
        ? {
            ...active.code,
            expiresInMs: Math.max(0, active.codeExpiresAt - Date.now()),
          }
        : null,
    };
  }

  start(runtime: GitHubCopilotAuthRuntime): string {
    if (this.active) {
      if (this.active.cancellationRequested)
        throw new Error("GitHub Copilot sign-in is still finishing cancellation");
      return this.active.sessionId;
    }
    const startedAt = performance.now();
    const authRuntimePath = path.join(
      runtime.openClawPackageDir,
      "dist",
      "plugin-sdk",
      "provider-auth-login-flow-runtime.js",
    );
    const providerCatalogRuntimePath = path.join(
      runtime.openClawPackageDir,
      "dist",
      "plugin-sdk",
      "provider-catalog-runtime.js",
    );
    const configRuntimePath = resolveGitHubCopilotConfigRuntimePath(path.dirname(authRuntimePath));
    if (
      !isSafeNodePath(runtime.nodePath) ||
      !fs.existsSync(runtime.workerPath) ||
      !fs.existsSync(authRuntimePath) ||
      !fs.existsSync(providerCatalogRuntimePath) ||
      !fs.existsSync(configRuntimePath)
    ) {
      throw new Error("GitHub Copilot sign-in components were not found");
    }

    fs.mkdirSync(runtime.compileCacheDir, { recursive: true });
    const sessionId = randomUUID();
    const child = spawn(runtime.nodePath, [runtime.workerPath, authRuntimePath], {
      ...spawnOptions(runtime),
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    let resolveClosed!: () => void;
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const active: ActiveLogin = {
      sessionId,
      startedAt,
      workerReady: false,
      child,
      terminal: false,
      stdoutBuffer: "",
      code: null,
      codeExpiresAt: 0,
      cancellationRequested: false,
      closed,
      timeout: setTimeout(() => {
        this.recordTiming(active, { phase: "login-timeout", status: "error" });
        this.fail(active, "GitHub Copilot sign-in timed out");
      }, AUTH_TIMEOUT_MS),
    };
    active.timeout.unref?.();
    this.active = active;
    this.recordTiming(active, { phase: "login-total", status: "started" });
    this.recordTiming(active, { phase: "worker-startup", status: "started" });

    child.stdout?.on("data", (chunk: Buffer) => this.handleOutput(active, chunk));
    child.stderr?.on("data", (chunk: Buffer) => {
      const message = chunk.toString("utf8").trim();
      if (message) console.warn(`[github-copilot-auth] ${message}`);
    });
    child.on("error", (error) => this.fail(active, error.message, false));
    child.on("close", (code) => {
      if (this.active === active && !active.terminal) {
        this.fail(
          active,
          active.failureMessage ??
            `GitHub Copilot sign-in exited unexpectedly (${code ?? "unknown"})`,
          false,
        );
      }
      this.recordTiming(active, { phase: "worker-exit", status: active.outcome ?? "error" });
      resolveClosed();
    });
    return sessionId;
  }

  async cancel(sessionId?: string): Promise<boolean> {
    const active = this.active;
    if (!active || (sessionId && active.sessionId !== sessionId)) return false;
    this.requestCancellation(active);
    await active.closed;
    if (active.outcome === "error")
      throw new Error(active.failureMessage ?? "GitHub Copilot sign-in did not finish cleanly");
    return active.outcome === "cancelled";
  }

  async stop(): Promise<void> {
    await this.cancel();
  }

  private requestCancellation(active: ActiveLogin): void {
    if (active.cancellationRequested) return;
    active.cancellationRequested = true;
    this.recordTiming(active, { phase: "cancellation-requested", status: "started" });
    clearTimeout(active.timeout);
    // Let the SDK unwind credential persistence and release its locks. Hiding a
    // renderer panel never calls this; explicit cancellation does not kill it.
    if (active.child.connected) {
      active.child.send({ type: "microclaw-copilot-cancel" }, (error) => {
        if (error)
          console.warn("[github-copilot-auth] Cancellation channel closed:", error.message);
      });
    }
  }

  private handleOutput(active: ActiveLogin, chunk: Buffer): void {
    if (this.active !== active || active.terminal) return;
    active.stdoutBuffer += chunk.toString("utf8");
    if (Buffer.byteLength(active.stdoutBuffer) > 64 * 1024) {
      this.fail(active, "GitHub Copilot sign-in returned invalid output");
      return;
    }

    const lines = active.stdoutBuffer.split(/\r?\n/);
    active.stdoutBuffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line) continue;
      try {
        const message = parseGitHubCopilotWorkerLine(line);
        if (message) this.handleMessage(active, message);
      } catch (error) {
        this.fail(active, error instanceof Error ? error.message : String(error));
        return;
      }
    }
  }

  private handleMessage(active: ActiveLogin, message: WorkerMessage): void {
    if (this.active !== active || active.terminal) return;
    if (message.type === "timing") {
      if (message.phase === "worker-ready" && !active.workerReady) {
        active.workerReady = true;
        this.recordTiming(active, {
          phase: "worker-startup",
          status: "success",
          durationMs: Math.max(0, Math.round(performance.now() - active.startedAt)),
        });
      }
      this.recordTiming(active, message, "worker");
      return;
    }
    if (message.type === "device-code") {
      active.codeExpiresAt = Date.now() + message.expiresInMs;
      active.code = {
        sessionId: active.sessionId,
        status: "code",
        verificationUrl: message.verificationUrl,
        userCode: message.userCode,
        expiresInMs: message.expiresInMs,
      };
      this.emit(active.code);
      this.recordTiming(active, { phase: "device-code-delivered", status: "success" });
      return;
    }
    if (message.type === "open-url") {
      void this.openExternal(message.url).catch((error) => {
        console.warn("[github-copilot-auth] Could not open verification URL:", error);
      });
      return;
    }
    if (message.type === "failure") {
      // The worker reports failure after the SDK's cleanup has finished.
      this.fail(active, message.message, false);
      return;
    }
    if (message.type === "cancelled") {
      if (active.failureMessage) {
        this.fail(active, active.failureMessage, false);
        return;
      }
      active.terminal = true;
      active.outcome = "cancelled";
      this.recordTiming(active, { phase: "login-total", status: "cancelled" });
      clearTimeout(active.timeout);
      this.active = null;
      invalidateGitHubCopilotAuthStatusCache();
      this.emit({ sessionId: active.sessionId, status: "cancelled" });
      return;
    }
    if (message.type === "models") {
      this.fail(active, "GitHub Copilot sign-in returned an unexpected model catalog");
      return;
    }

    active.terminal = true;
    active.outcome = "success";
    this.recordTiming(active, { phase: "login-total", status: "success" });
    clearTimeout(active.timeout);
    this.active = null;
    invalidateGitHubCopilotAuthStatusCache();
    this.emit({
      sessionId: active.sessionId,
      status: "success",
      defaultModel: message.defaultModel,
    });
  }

  private fail(active: ActiveLogin, message: string, cancelWorker = true): void {
    if (this.active !== active || active.terminal) return;
    if (cancelWorker && active.child.connected) {
      active.failureMessage = message;
      this.requestCancellation(active);
      return;
    }
    active.terminal = true;
    active.outcome = "error";
    this.recordTiming(active, { phase: "login-total", status: "error" });
    active.failureMessage = message;
    clearTimeout(active.timeout);
    this.active = null;
    invalidateGitHubCopilotAuthStatusCache();
    this.emit({ sessionId: active.sessionId, status: "error", message: message.slice(0, 500) });
  }
}
