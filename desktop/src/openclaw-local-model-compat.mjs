import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, URL } from "node:url";

export const PINNED_LOCAL_PLUGIN_VERSION = "2026.10.5";
export const PINNED_LOCAL_PLUGIN_SHA256 =
  "8c782ef30d528be1a7b57f80d9cfd30b18d52087452f98168894d2da387519e9";
export const PINNED_LOCAL_CONFIG_FILE = ".setup/defaults-ATX0SyoG.mjs";
export const PINNED_LOCAL_CONFIG_SHA256 =
  "252d8fb7bb99a6d103e25f7cdb83f86e1bbf305448193014c4af4ef3c2d6f113";
const LOCAL_PLUGIN_RELEASES = {
  [PINNED_LOCAL_PLUGIN_VERSION]: {
    entrySha256: PINNED_LOCAL_PLUGIN_SHA256,
    configFile: PINNED_LOCAL_CONFIG_FILE,
    configSha256: PINNED_LOCAL_CONFIG_SHA256,
  },
  "2026.9.3": {
    entrySha256: "0092cdf1656a013d6028f5e238eaf21fb41b1459facde3a3ea563a7567a846aa",
    configFile: "managed-provider-config-D9X1wNEo.js",
    configSha256: "a42f1683c1c262a42f7967ede540e89398e5c626290c77ffa36292dbfa4191b0",
  },
};
export const EXACT_MODEL_SELECTION_PROMPT = "MicroClaw: select the exact local model";
export const EXACT_MODEL_DOWNLOAD_PROMPT = "MicroClaw: confirm the exact local model download";
export const MICROCLAW_LOCAL_MODEL_SOURCES = JSON.parse(
  readFileSync(new URL("./local-model-sources.json", import.meta.url), "utf8"),
);

export function modelScopeModelUrl(model) {
  return `https://modelscope.cn/api/v1/models/${model.repository}/repo?Revision=${model.revision}&FilePath=${encodeURIComponent(model.file)}`;
}

export function modelScopeArtifact(source) {
  const model = [
    ...MICROCLAW_LOCAL_MODEL_SOURCES.models,
    MICROCLAW_LOCAL_MODEL_SOURCES.embedding,
  ].find((entry) => modelScopeModelUrl(entry) === source || entry.legacySources.includes(source));
  if (!model) return undefined;
  return {
    fileName: model.cacheFile,
    url: modelScopeModelUrl(model),
    expectedSize: model.downloadBytes,
    expectedSha256: model.sha256,
  };
}

export function resolveModelScopeSource(source) {
  const artifact = modelScopeArtifact(source);
  if (artifact) return artifact.url;
  if (/^(?:https?|hf|huggingface):/iu.test(source)) {
    throw new Error(
      "Managed model downloads require a pinned ModelScope source; no fallback is allowed.",
    );
  }
  return source;
}

export function modelScopeDownloadPolicy(url, policy) {
  const parsed = new URL(url);
  if (parsed.hostname === "modelscope.cn" && parsed.pathname.startsWith("/api/v1/models/")) {
    return { ...policy, hostnameAllowlist: ["modelscope.cn", "*.modelscope.cn"] };
  }
  return policy;
}

export function cacheIsolatedGitHubAssetUrl(value) {
  try {
    const url = new globalThis.URL(value);
    const match = url.pathname.match(
      /^\/github-production-release-asset\/\d+\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu,
    );
    if (
      url.protocol !== "https:" ||
      url.hostname !== "release-assets.githubusercontent.com" ||
      url.port ||
      url.username ||
      url.password ||
      !match
    )
      return undefined;
    const leaf = match[1];
    url.pathname =
      url.pathname.slice(0, -leaf.length) +
      `%${leaf.charCodeAt(0).toString(16).toUpperCase()}${leaf.slice(1)}`;
    return url.href;
  } catch {
    return undefined;
  }
}

export async function downloadWithOfficialGitHubRetry(params, download) {
  let url;
  try {
    url = new globalThis.URL(params.url);
  } catch {
    return download(params);
  }
  if (
    url.origin !== "https://github.com" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^\/ggml-org\/llama\.cpp\/releases\/download\/b\d+\/[a-z0-9._+-]+\.zip$/iu.test(
      url.pathname,
    ) ||
    !/^[a-f0-9]{64}$/iu.test(params.expectedSha256 ?? "")
  )
    return download(params);
  let responseUrl;
  const minInitialProgressBytes = 1024 * 1024;
  try {
    return await download({
      ...params,
      onMicroclawResponse: (value) => (responseUrl = value),
      ...(params.onProgress
        ? {
            onProgress: (status) => {
              // Suppress bogus 100% progress spikes from tiny poisoned CDN XML responses
              // (for example, a 507-byte Azure Blob <BlockList>) before SHA-256 retry runs.
              if (
                (status.totalSize > 0 && status.totalSize < minInitialProgressBytes) ||
                (status.totalSize === 0 && status.downloadedSize < minInitialProgressBytes)
              ) {
                return;
              }
              params.onProgress(status);
            },
          }
        : {}),
    });
  } catch (error) {
    if (
      params.signal?.aborted ||
      !(error instanceof Error) ||
      !/^download (?:SHA-256|size) mismatch:/u.test(error.message)
    )
      throw error;
    const isolated = cacheIsolatedGitHubAssetUrl(responseUrl);
    if (!isolated) throw error;
    return download({ ...params, url: isolated });
  }
}

/** Bounded range prefetch; the official downloader still writes and verifies the whole file. */
export async function fetchModelScopeWithRanges(fetcher, request, params, options = {}) {
  const concurrency = options.concurrency ?? 4;
  const chunkBytes = options.chunkBytes ?? 8 * 1024 * 1024;
  const minimumBytes = options.minimumBytes ?? 32 * 1024 * 1024;
  const warmupBytes = options.warmupBytes ?? 32 * 1024 * 1024;
  const warmupMs = options.warmupMs ?? 1500;
  const fastBytesPerSecond = options.fastBytesPerSecond ?? 16 * 1024 * 1024;
  if (
    !Number.isInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > 4 ||
    !Number.isSafeInteger(chunkBytes) ||
    chunkBytes < 1 ||
    chunkBytes > 16 * 1024 * 1024 ||
    !Number.isSafeInteger(minimumBytes) ||
    minimumBytes < 0 ||
    !Number.isSafeInteger(warmupBytes) ||
    warmupBytes < 1 ||
    !Number.isFinite(warmupMs) ||
    warmupMs < 0 ||
    !Number.isFinite(fastBytesPerSecond) ||
    fastBytesPerSecond <= 0
  )
    throw new Error("Invalid model download concurrency settings");
  const url = new globalThis.URL(request.url);
  const total = params.expectedSize;
  const headers = new globalThis.Headers(request.init?.headers);
  if (
    url.origin !== "https://modelscope.cn" ||
    !url.pathname.startsWith("/api/v1/models/") ||
    url.username ||
    url.password ||
    headers.has("range") ||
    request.init?.body ||
    (request.init?.method && request.init.method !== "GET") ||
    !Number.isSafeInteger(total) ||
    total < Math.max(1, minimumBytes) ||
    !/^[a-f0-9]{64}$/iu.test(params.expectedSha256 ?? "")
  )
    return fetcher(request);

  const controller = new globalThis.AbortController();
  const deadline = globalThis.AbortSignal.timeout(request.timeoutMs ?? 30 * 60_000);
  const signal = globalThis.AbortSignal.any([
    controller.signal,
    deadline,
    ...(request.signal ? [request.signal] : []),
  ]);
  const tasks = new Map();
  let partCount = 0;
  let rangeOffset = 0;
  const windowSize = concurrency * 2;
  let nextStart = 0;
  let nextRead = 0;
  let active = 0;
  let stopped = false;
  let failure;
  let closing;
  let original;
  let originalReader;
  let promotion;
  let assessed = false;
  let parallel = false;
  let downloaded = 0;
  let lastBytes = 0;
  let lastAt = Date.now();
  let speed = 0;
  const progress = (bytes) => {
    signal.throwIfAborted();
    downloaded += bytes;
    if (downloaded > total) throw new Error("Model download exceeded its expected size");
    const now = Date.now();
    const elapsed = now - lastAt;
    if (elapsed < 250 && downloaded !== total) return;
    const sample = ((downloaded - lastBytes) * 1000) / Math.max(1, elapsed);
    const weight = 1 - Math.exp(-elapsed / 1500);
    speed = speed === 0 ? sample : speed + weight * (sample - speed);
    lastAt = now;
    lastBytes = downloaded;
    params.onProgress?.({ downloadedSize: downloaded, totalSize: total, bytesPerSecond: speed });
  };
  const openRange = (start, end, etag, probing = false) => {
    signal.throwIfAborted();
    const rangeHeaders = new globalThis.Headers(headers);
    rangeHeaders.set("Range", `bytes=${start}-${end}`);
    rangeHeaders.set("Accept-Encoding", "identity");
    if (etag) rangeHeaders.set("If-Range", etag);
    return fetcher({
      ...request,
      init: { ...request.init, headers: rangeHeaders },
      signal,
      timeoutMs: probing
        ? Math.min(request.timeoutMs ?? 10_000, 10_000)
        : Math.min(request.timeoutMs ?? 120_000, 120_000),
    });
  };
  const readRange = async (result, start, end, report) => {
    let reader;
    try {
      signal.throwIfAborted();
      const { response } = result;
      const range = response.headers.get("content-range")?.match(/^bytes (\d+)-(\d+)\/(\d+)$/iu);
      const length = end - start + 1;
      const contentLength = response.headers.get("content-length");
      const encoding = response.headers.get("content-encoding");
      if (
        response.status !== 206 ||
        !range ||
        Number(range[1]) !== start ||
        Number(range[2]) !== end ||
        Number(range[3]) !== total ||
        (contentLength !== null && Number(contentLength) !== length) ||
        (encoding && encoding !== "identity") ||
        !response.body
      )
        throw new Error(`Invalid model range response: HTTP ${response.status}`);
      const bytes = new Uint8Array(length);
      let written = 0;
      reader = response.body.getReader();
      while (true) {
        signal.throwIfAborted();
        const chunk = await reader.read();
        if (chunk.done) break;
        if (written + chunk.value.byteLength > length)
          throw new Error("Model range exceeded its declared size");
        bytes.set(chunk.value, written);
        written += chunk.value.byteLength;
        if (report) progress(chunk.value.byteLength);
      }
      signal.throwIfAborted();
      if (written !== length) throw new Error("Model range ended before its declared size");
      return bytes;
    } finally {
      if (reader) {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      } else await result.response.body?.cancel().catch(() => undefined);
      await result.release();
    }
  };

  // Fast servers stay on their original stream without extra range requests.
  original = await fetcher({ ...request, signal });
  if (
    original.response.status !== 200 ||
    !original.response.body ||
    (original.response.headers.get("content-encoding") &&
      original.response.headers.get("content-encoding") !== "identity")
  )
    return original;
  const responseHeaders = new globalThis.Headers(original.response.headers);
  const responseUrl = original.response.url || request.url;
  const candidateEtag = responseHeaders.get("etag");
  const etag =
    candidateEtag && candidateEtag.length <= 1024 && /^"[^"]+"$/u.test(candidateEtag)
      ? candidateEtag
      : undefined;
  originalReader = original.response.body.getReader();
  const samplingStarted = Date.now();
  lastAt = samplingStarted;
  const releaseOriginal = async () => {
    const owned = original;
    original = undefined;
    if (!owned) return;
    await originalReader.cancel().catch(() => undefined);
    originalReader.releaseLock();
    originalReader = undefined;
    await owned.release();
  };
  const tryParallel = async () => {
    let probe;
    try {
      probe = await openRange(downloaded, downloaded, etag, true);
    } catch (error) {
      signal.throwIfAborted();
      if (error?.name === "TimeoutError") return;
      throw error;
    }
    // Keep the existing valid stream on unsupported/rate-limited range probes.
    // In particular, never turn a 429 into additional parallel requests.
    if (probe.response.status !== 206) {
      await probe.response.body?.cancel().catch(() => undefined);
      await probe.release();
      signal.throwIfAborted();
      return;
    }
    await readRange(probe, downloaded, downloaded, false);
    rangeOffset = downloaded;
    partCount = Math.ceil((total - rangeOffset) / chunkBytes);
    await releaseOriginal();
    signal.throwIfAborted();
    parallel = true;
  };

  const release = () => {
    closing ??= (async () => {
      stopped = true;
      controller.abort();
      await Promise.allSettled([...tasks.values(), ...(promotion ? [promotion] : [])]);
      await releaseOriginal();
      tasks.clear();
    })();
    return closing;
  };
  const schedule = () => {
    if (stopped || signal.aborted || failure) return;
    while (active < concurrency && nextStart < partCount && nextStart - nextRead < windowSize) {
      const index = nextStart++;
      const start = rangeOffset + index * chunkBytes;
      const end = Math.min(total - 1, start + chunkBytes - 1);
      active++;
      const task = openRange(start, end, etag)
        .then((result) => readRange(result, start, end, true))
        .catch((error) => {
          failure ??= error;
          controller.abort(error);
          throw error;
        })
        .finally(() => {
          active--;
          schedule();
        });
      // Future ranges may fail before the ordered consumer reaches them.
      void task.catch(() => undefined);
      tasks.set(index, task);
    }
  };
  const body = new globalThis.ReadableStream(
    {
      async pull(stream) {
        try {
          if (failure) throw failure;
          signal.throwIfAborted();
          if (!parallel) {
            const chunk = await originalReader.read();
            signal.throwIfAborted();
            if (chunk.done) {
              await releaseOriginal();
              stream.close();
              return;
            }
            progress(chunk.value.byteLength);
            stream.enqueue(chunk.value);
            const elapsed = Date.now() - samplingStarted;
            if (!assessed && (elapsed >= warmupMs || downloaded >= warmupBytes)) {
              assessed = true;
              if (
                total - downloaded >= chunkBytes * 2 &&
                (downloaded * 1000) / Math.max(1, elapsed) < fastBytesPerSecond
              ) {
                promotion = tryParallel();
                try {
                  await promotion;
                } finally {
                  promotion = undefined;
                }
              }
            }
            return;
          }
          if (nextRead === partCount) {
            stream.close();
            return;
          }
          schedule();
          const index = nextRead;
          const bytes = await tasks.get(index);
          if (failure) throw failure;
          signal.throwIfAborted();
          if (stopped) return;
          tasks.delete(index);
          nextRead++;
          stream.enqueue(bytes);
        } catch (error) {
          stream.error(failure ?? error);
          await release();
        }
      },
      cancel: release,
    },
    { highWaterMark: 0 },
  );
  responseHeaders.delete("content-range");
  responseHeaders.delete("content-encoding");
  responseHeaders.set("content-length", String(total));
  const response = new globalThis.Response(body, { status: 200, headers: responseHeaders });
  Object.defineProperty(response, "url", { value: responseUrl });
  return { response, release, microclawProgress: true };
}

const MODEL_SCOPE_SOURCE_HELPERS = `const MICROCLAW_LOCAL_MODEL_SOURCES = ${JSON.stringify(MICROCLAW_LOCAL_MODEL_SOURCES)};
${modelScopeModelUrl.toString()}
${modelScopeArtifact.toString()}
${resolveModelScopeSource.toString()}
${modelScopeDownloadPolicy.toString()}
`;

export const MODEL_SCOPE_RECIPES = `const LLAMA_CPP_MODEL_RECIPES = MICROCLAW_LOCAL_MODEL_SOURCES.models.map(entry => ({
  model: {
    id: entry.modelRef.slice("llama-cpp/".length),
    name: entry.name,
    api: "openai-completions",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: DEFAULT_LLAMA_CPP_CONTEXT_SIZE,
    contextTokens: DEFAULT_LLAMA_CPP_CONTEXT_SIZE,
    maxTokens: 16384,
    params: { modelPath: modelScopeModelUrl(entry), contextSize: DEFAULT_LLAMA_CPP_CONTEXT_SIZE },
    compat: { supportsTools: true, supportsUsageInStreaming: true, toolSchemaProfile: "llamacpp" }
  },
  sizeBytes: entry.downloadBytes,
  memoryBytes: entry.memoryGiB * GIB,
  minimumSystemMemoryBytes: entry.minimumSystemGiB * GIB,
  requiresAcceleration: entry.requiresAcceleration,
  artifact: modelScopeArtifact(modelScopeModelUrl(entry))
}));
`;

// Official artifact verification and persistence remain owned by OpenClaw.
// The adapter adds exact model selection and bounded Windows runtime publication retries.
export async function publishLlamaRuntime(fs, sourcePath, targetPath, signal) {
  signal?.throwIfAborted();
  if (process.platform !== "win32") return fs.rename(sourcePath, targetPath);
  if (
    !isAbsolute(sourcePath) ||
    !isAbsolute(targetPath) ||
    resolve(sourcePath) === resolve(targetPath)
  ) {
    throw new Error("Runtime publication requires distinct absolute paths");
  }
  const source = await fs.lstat(sourcePath, { bigint: true });
  const parentPath = dirname(targetPath);
  const parent = await fs.lstat(parentPath, { bigint: true });
  if (
    !source.isDirectory() ||
    source.isSymbolicLink() ||
    !parent.isDirectory() ||
    parent.isSymbolicLink() ||
    source.ino === 0n ||
    parent.ino === 0n
  ) {
    throw new Error("The validated runtime paths must be identifiable directories");
  }
  const retryDelays = [100, 200, 400, 800, 1600];
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const current = await fs.lstat(sourcePath, { bigint: true });
    const currentParent = await fs.lstat(parentPath, { bigint: true });
    if (
      !current.isDirectory() ||
      current.isSymbolicLink() ||
      current.dev !== source.dev ||
      current.ino !== source.ino ||
      !currentParent.isDirectory() ||
      currentParent.isSymbolicLink() ||
      currentParent.dev !== parent.dev ||
      currentParent.ino !== parent.ino
    ) {
      throw new Error("Runtime publication paths changed; refusing to retry");
    }
    try {
      await fs.lstat(targetPath, { bigint: true });
      throw new Error("Runtime destination appeared during publication; refusing to replace it");
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    signal?.throwIfAborted();
    try {
      await fs.rename(sourcePath, targetPath);
      return;
    } catch (error) {
      if (!["EPERM", "EACCES", "EBUSY"].includes(error?.code) || attempt >= retryDelays.length) {
        throw error;
      }
      globalThis.console.warn(
        `[microclaw-local-model] Runtime directory is temporarily locked (${error.code}); retrying publication ${attempt + 1}/${retryDelays.length}`,
      );
      await delay(retryDelays[attempt], undefined, { signal });
    }
  }
}

export const EXACT_SETUP_PLAN = `async function resolveSetupPlan(ctx, candidates, embeddingModelIsDefault, localMemoryIntent, hardware, asset, runtimeNote) {
  const presets = ${JSON.stringify(MICROCLAW_LOCAL_MODEL_SOURCES.models.map((model) => model.modelRef.slice("llama-cpp/".length)))}.map(id => {
    const recipe = LLAMA_CPP_MODEL_RECIPES.find(item => item.model.id === id);
    if (!recipe) throw new Error("The pinned local model catalog is unavailable.");
    return recipe;
  });
  const selected = await ctx.prompter.select({
    message: ${JSON.stringify(EXACT_MODEL_SELECTION_PROMPT)},
    options: presets.map(recipe => ({ value: "llama-cpp/" + recipe.model.id, label: recipe.model.name })),
    initialValue: "llama-cpp/qwen3.5-4b-q4_k_m"
  });
  const recipe = presets.find(item => "llama-cpp/" + item.model.id === selected);
  if (!recipe) throw new Error("Choose one of the supported local models.");
  if (!resolveLlamaCppModelCandidates(hardware, asset.backend).recipes.some(item => item.model.id === recipe.model.id)) {
    throw new Error(recipe.model.name + " does not fit the currently available memory. Free memory or choose the smaller model; no other model was selected.");
  }
  const existing = ctx.config.models?.providers?.[LLAMA_CPP_PROVIDER_ID];
  if (existing && !existing.localService && existing.models?.length) {
    throw new Error("An external llama.cpp connection already exists. Remove it explicitly before preparing managed models.");
  }
  const provider = buildLlamaCppProviderConfig({
    existing,
    modelInventory: [recipe.model, ...(existing?.models ?? []).filter(model => model.id !== recipe.model.id)]
  });
  const cacheDir = resolveLlamaCppModelCacheDir(provider);
  const cachedPath = await resolveCachedArtifact(resolveLlamaCppModelSource(recipe.model), cacheDir, ctx.signal);
  const cachedEmbedding = Boolean(await resolveCachedArtifact(resolveEmbeddingSetup(ctx.config, cacheDir).model.source, cacheDir, ctx.signal));
  const runtimeCached = await isFile(resolveManagedLlamaServerPaths(asset).command);
  if (hardware.availableDiskBytes === undefined || hardware.availableRuntimeDiskBytes === undefined) {
    throw new Error("Cannot measure free disk space. Check permissions before downloading.");
  }
  const runtimeBytes = runtimeCached ? 0 : (asset.backend === "cuda" ? 3 : 2) * GIB;
  const modelBytes = (cachedPath ? 0 : recipe.sizeBytes) + (cachedEmbedding ? 0 : DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_SIZE_BYTES);
  const modelBudget = hardware.sharedDisk
    ? Math.min(hardware.availableDiskBytes, hardware.availableRuntimeDiskBytes) - runtimeBytes
    : hardware.availableDiskBytes;
  if (modelBudget < modelBytes || (!hardware.sharedDisk && hardware.availableRuntimeDiskBytes < runtimeBytes)) {
    throw new Error("Not enough free disk space for the selected model and required runtime.");
  }
  if (!embeddingModelIsDefault && !cachedEmbedding) {
    throw new Error("Prepare the custom embedding model separately before downloading a MicroClaw preset.");
  }
  const summary = {
    modelRef: selected,
    modelName: recipe.model.name,
    modelBytes: cachedPath ? 0 : recipe.sizeBytes,
    embeddingBytes: cachedEmbedding ? 0 : DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_SIZE_BYTES,
    runtimeDiskBytes: runtimeBytes,
    backend: asset.backend,
    runtimeNote: runtimeNote ?? ""
  };
  const confirmed = await ctx.prompter.confirm({
    message: ${JSON.stringify(EXACT_MODEL_DOWNLOAD_PROMPT)} + "\\n" + JSON.stringify(summary),
    initialValue: false
  });
  if (!confirmed) throw new Error("Local model preparation was declined; model selection was not changed.");
  return { kind: "chat", candidate: {model: recipe.model, provider}, cachedPath };
}
`;

function replaceExactly(source, before, after) {
  const index = source.indexOf(before);
  if (index < 0 || source.indexOf(before, index + before.length) >= 0) {
    throw new Error("The pinned local model adapter did not match exactly once");
  }
  return source.slice(0, index) + after + source.slice(index + before.length);
}

function replaceSection(source, startMarker, endMarker, replacement) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  if (start < 0 || end < 0) throw new Error("The pinned ModelScope adapter section is unavailable");
  return source.slice(0, start) + replacement + source.slice(end);
}

export function patchLocalModelConfig(source) {
  const digest = createHash("sha256").update(source).digest("hex");
  const legacy = digest === LOCAL_PLUGIN_RELEASES["2026.9.3"].configSha256;
  if (!legacy && digest !== PINNED_LOCAL_CONFIG_SHA256) {
    throw new Error("The llama.cpp config differs from the pinned ModelScope source");
  }
  const model = MICROCLAW_LOCAL_MODEL_SOURCES.models[0];
  const embedding = MICROCLAW_LOCAL_MODEL_SOURCES.embedding;
  const constants = {
    DEFAULT_LLAMA_CPP_MODEL_ID: model.modelRef.slice("llama-cpp/".length),
    DEFAULT_LLAMA_CPP_MODEL_URI: modelScopeModelUrl(model),
    DEFAULT_LLAMA_CPP_MODEL_REVISION: model.revision,
    DEFAULT_LLAMA_CPP_MODEL_CACHE_FILE: model.cacheFile,
    DEFAULT_LLAMA_CPP_MODEL_SIZE_BYTES: model.downloadBytes,
    DEFAULT_LLAMA_CPP_MODEL_SHA256: model.sha256,
    DEFAULT_LLAMA_CPP_EMBEDDING_MODEL: modelScopeModelUrl(embedding),
    DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_REVISION: embedding.revision,
  };
  let patched = source;
  for (const [name, value] of Object.entries(constants)) {
    const declaration = source.match(new RegExp(`const ${name} = [^;]+;`, "u"))?.[0];
    if (!declaration) throw new Error("The pinned local provider defaults are unavailable");
    patched = replaceExactly(patched, declaration, `const ${name} = ${JSON.stringify(value)};`);
  }
  patched = replaceSection(
    patched,
    "function resolveLlamaCppEmbeddingModel(",
    "function resolveHomePath(",
    `function resolveLlamaCppEmbeddingModel(local = {}) {
  const source = resolveModelScopeSource(normalizeOptionalString(local.modelPath) ?? DEFAULT_LLAMA_CPP_EMBEDDING_MODEL);
  const cacheDir = normalizeOptionalString(local.modelCacheDir) ?? resolveLlamaCppModelCacheDir();
  const resolvedPath = /^https:/iu.test(source) ? undefined : path.resolve(cacheDir, source);
  return {
    source,
    cacheDir,
    isDefault: source === DEFAULT_LLAMA_CPP_EMBEDDING_MODEL ||
      resolvedPath === path.resolve(cacheDir, DEFAULT_LLAMA_CPP_EMBEDDING_CACHE_FILE) ||
      resolvedPath === path.resolve(resolveLegacyLlamaCppModelCacheDir(), DEFAULT_LLAMA_CPP_EMBEDDING_CACHE_FILE)
  };
}
`,
  );
  patched = replaceExactly(
    patched,
    "return resolveHomePath(configured.trim());",
    "return resolveModelScopeSource(resolveHomePath(configured.trim()));",
  );
  patched = replaceExactly(
    patched,
    'return model.id === "gemma-4-e4b-it-q4_k_m" ? DEFAULT_LLAMA_CPP_MODEL_URI : resolveHomePath(model.id);',
    "return model.id === DEFAULT_LLAMA_CPP_MODEL_ID ? DEFAULT_LLAMA_CPP_MODEL_URI : resolveModelScopeSource(resolveHomePath(model.id));",
  );
  patched = replaceSection(
    patched,
    "function resolveCachedLlamaCppModelPath(",
    legacy ? "function buildDefaultLlamaCppModel(" : "function buildLlamaCppModel(",
    `function resolveCachedLlamaCppModelPath(params) {
  const source = resolveLlamaCppModelSource(params.model);
  const cacheDir = resolveLlamaCppModelCacheDir(params.provider);
  const artifact = modelScopeArtifact(source);
  if (artifact) return path.join(cacheDir, artifact.fileName);
  return path.isAbsolute(source) ? source : path.resolve(cacheDir, source);
}
`,
  );
  patched = replaceExactly(
    patched,
    'name: "Gemma 4 E4B (Q4_K_M)"',
    `name: ${JSON.stringify(model.name)}`,
  );
  patched = replaceExactly(
    patched,
    legacy ? "reasoning: false" : "reasoning: model.reasoning ?? false",
    legacy ? "reasoning: true" : "reasoning: model.reasoning ?? true",
  );
  patched = replaceExactly(
    patched,
    legacy ? "maxTokens: 2048" : "maxTokens: model.maxTokens ?? 2048",
    legacy ? "maxTokens: 16384" : "maxTokens: model.maxTokens ?? 16384",
  );
  return MODEL_SCOPE_SOURCE_HELPERS + patched;
}

export function patchLocalModelPlugin(source) {
  const digest = createHash("sha256").update(source).digest("hex");
  const legacy = digest === LOCAL_PLUGIN_RELEASES["2026.9.3"].entrySha256;
  if (!legacy && digest !== PINNED_LOCAL_PLUGIN_SHA256) {
    throw new Error("The llama.cpp provider differs from the pinned exact-model setup source");
  }
  const start = source.indexOf("async function resolveSetupPlan(");
  const end = source.indexOf("async function runLlamaCppSetup(ctx) {", start);
  if (start < 0 || end < 0) throw new Error("The pinned model selection function is unavailable");
  let patched = source.slice(0, start) + EXACT_SETUP_PLAN + source.slice(end);
  patched = replaceSection(
    patched,
    "function modelRecipe(",
    "function resolveLlamaCppCatalogArtifact(",
    legacy
      ? MODEL_SCOPE_RECIPES
      : MODEL_SCOPE_RECIPES.replaceAll("DEFAULT_LLAMA_CPP_CONTEXT_SIZE", "65536"),
  );
  patched = replaceSection(
    patched,
    "function parseHuggingFaceSource(",
    "async function assertGguf(",
    `function defaultArtifact(source) {
  return modelScopeArtifact(source);
}
`,
  );
  patched = replaceSection(
    patched,
    "async function resolveModelArtifact(",
    legacy ? "async function ensureLlamaCppModel(" : "async function resolveCachedModelArtifact(",
    `async function resolveModelArtifact(source) {
  const artifact = modelScopeArtifact(source);
  if (!artifact) throw new Error("Managed model downloads require a pinned ModelScope source; no fallback is allowed.");
  return artifact;
}
`,
  );
  patched = replaceExactly(
    patched,
    "const localSource = resolveHomePath(params.source);",
    "const localSource = resolveModelScopeSource(resolveHomePath(params.source));",
  );
  patched = replaceExactly(
    patched,
    "policy: ssrfPolicyFromHttpBaseUrlAllowedOrigin(params.url),",
    "policy: modelScopeDownloadPolicy(params.url, ssrfPolicyFromHttpBaseUrlAllowedOrigin(params.url)),",
  );
  patched = replaceExactly(
    patched,
    'resolveLlamaCppModelSource(params.model) === "hf:unsloth/gemma-4-E4B-it-GGUF/gemma-4-E4B-it-Q4_K_M.gguf"',
    "resolveLlamaCppModelSource(params.model) === DEFAULT_LLAMA_CPP_MODEL_URI",
  );
  if (legacy) {
    patched = replaceExactly(
      patched,
      'embeddingModel.source !== "hf:ggml-org/embeddinggemma-300m-qat-q8_0-GGUF/embeddinggemma-300m-qat-Q8_0.gguf"',
      "embeddingModel.source !== DEFAULT_LLAMA_CPP_EMBEDDING_MODEL",
    );
  }
  patched = MODEL_SCOPE_SOURCE_HELPERS + patched;
  patched = `import { setTimeout as microclawRuntimeDelay } from "node:timers/promises";
const publishLlamaRuntime = (({ isAbsolute, resolve, dirname }, delay) =>
  (${publishLlamaRuntime.toString()}))(path, microclawRuntimeDelay);
${patched}`;
  patched = replaceExactly(
    patched,
    "\t\tawait fs.rename(extractedRoot, installDir);",
    "\t\tawait publishLlamaRuntime(fs, extractedRoot, installDir, options.signal);",
  );
  const downloadStart = patched.indexOf("async function downloadVerifiedFile(params) {");
  const downloadEnd = patched.indexOf("\nasync function ", downloadStart + 1);
  if (downloadStart < 0 || downloadEnd < 0)
    throw new Error("The pinned runtime download function is unavailable");
  let verifiedDownload = replaceExactly(
    replaceExactly(
      patched.slice(downloadStart, downloadEnd),
      "async function downloadVerifiedFile(params) {",
      "async function microclawDownloadVerifiedFileOnce(params) {",
    ),
    "\t\t\tif (!response.ok || !response.body)",
    "\t\t\tparams.onMicroclawResponse?.(response.url);\n\t\t\tif (!response.ok || !response.body)",
  );
  if (!legacy) {
    verifiedDownload = replaceExactly(
      verifiedDownload,
      "const { response, release } = await fetchWithSsrFGuard({",
      "const { response, release, microclawProgress } = await fetchModelScopeWithRanges(fetchWithSsrFGuard, {",
    );
    verifiedDownload = replaceExactly(
      verifiedDownload,
      '\t\t\tauditContext: "llama-cpp-download"\n\t\t});',
      '\t\t\tauditContext: "llama-cpp-download"\n\t\t}, params);',
    );
    verifiedDownload = replaceExactly(
      verifiedDownload,
      "\t\t\t\t\tparams.onProgress?.({",
      "\t\t\t\t\tif (!microclawProgress) params.onProgress?.({",
    );
  }
  patched =
    patched.slice(0, downloadStart) +
    `async function downloadVerifiedFile(params) {
  return downloadWithOfficialGitHubRetry(params, microclawDownloadVerifiedFileOnce);
}
${cacheIsolatedGitHubAssetUrl.toString()}
${downloadWithOfficialGitHubRetry.toString()}
${legacy ? "" : fetchModelScopeWithRanges.toString()}
${verifiedDownload}` +
    patched.slice(downloadEnd);
  patched = replaceExactly(
    patched,
    "\t\t\t...buildLlamaCppAuthProfileRemovalPatch(params.config),",
    `\t\t\t...buildLlamaCppAuthProfileRemovalPatch(params.config),
\t\t\t...(params.model && params.config.agents?.defaults?.models &&
\t\t\t    !params.config.agents.defaults.modelPolicy &&
\t\t\t    params.config.meta?.migrations?.modelPolicyAllowlist !== true &&
\t\t\t    Object.keys(params.config.agents.defaults.models).length > 0 ? {
\t\t\t    agents: { defaults: { models: {
\t\t\t      ["llama-cpp/" + params.model.id]: params.config.agents.defaults.models["llama-cpp/" + params.model.id] ?? {}
\t\t\t    } } }
\t\t\t} : {}),`,
  );
  patched = replaceExactly(
    patched,
    `\tconst presetPath = params.isolated ? path.join(path.dirname(defaultPreset), \`models-\${randomUUID()}.ini\`) : defaultPreset;\n\tawait updatePreset(presetPath, {`,
    `\tconst presetPath = params.isolated ? path.join(path.dirname(defaultPreset), \`models-\${randomUUID()}.ini\`) : defaultPreset;
\tif (params.isolated && params.seedPreset) await fs.copyFile(params.seedPreset, presetPath, constants.COPYFILE_EXCL);
\tawait updatePreset(presetPath, {`,
  );
  patched = replaceExactly(
    patched,
    `\t\tconst managed = await prepareManagedLlamaServer({\n\t\t\tchatModel,`,
    `\t\tconst seedPreset = existing?.localService?.args?.find((_, index, args) => args[index - 1] === "--models-preset");
\t\tif (seedPreset && (!path.isAbsolute(seedPreset) || !await isFile(seedPreset))) throw new Error("The existing managed preset is unavailable; no model configuration was replaced.");
\t\tconst managed = await prepareManagedLlamaServer({
\t\t\tseedPreset,
\t\t\tchatModel,`,
  );
  return patched;
}

export function createLocalModelCompatibilityLoadHook(
  pluginDir,
  stateDir = process.env.OPENCLAW_STATE_DIR || undefined,
) {
  if (!pluginDir || !isAbsolute(pluginDir))
    throw new Error("An absolute local provider directory is required");
  const providerStateDir = stateDir ?? dirname(dirname(pluginDir));
  if (!providerStateDir || !isAbsolute(providerStateDir))
    throw new Error("An absolute OpenClaw state directory is required");
  const captureRoot = join(providerStateDir, "tmp", "plugin-captures");
  return function load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (!url.startsWith("file:")) return result;
    const filename = fileURLToPath(url);
    const entry = [
      "index.js",
      ...Object.values(LOCAL_PLUGIN_RELEASES).map((release) => release.configFile),
    ].find((entry) => filename.endsWith(join("dist", entry)));
    if (!entry) return result;
    const target = join(pluginDir, "dist", entry);
    const candidateRoot = resolve(filename, ...Array(entry.split("/").length + 1).fill(".."));
    const capturedPath = relative(captureRoot, filename);
    const captured =
      capturedPath !== "" &&
      !capturedPath.startsWith("..") &&
      !isAbsolute(capturedPath) &&
      filename === join(candidateRoot, "dist", entry) &&
      basename(candidateRoot) === basename(pluginDir) &&
      basename(dirname(candidateRoot)) === "node_modules";
    if (filename !== target && !captured) return result;

    let installedVersion;
    for (const root of new Set([pluginDir, candidateRoot])) {
      const metadata = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
      const release = LOCAL_PLUGIN_RELEASES[metadata.version];
      if (
        metadata.name !== "@openclaw/llama-cpp-provider" ||
        !release ||
        (entry !== "index.js" && entry !== release.configFile) ||
        (installedVersion !== undefined && metadata.version !== installedVersion)
      ) {
        throw new Error("Exact model setup requires the pinned official llama.cpp provider");
      }
      installedVersion = metadata.version;
      const entryPath = join(root, "dist", entry);
      if (realpathSync(entryPath) !== entryPath)
        throw new Error("The local provider entry must not be redirected");
    }
    const source =
      typeof result.source === "string"
        ? result.source
        : Buffer.from(result.source ?? "").toString();
    if (captured && source !== readFileSync(target, "utf8"))
      throw new Error("The captured local provider differs from its installed source");
    const release = LOCAL_PLUGIN_RELEASES[installedVersion];
    const expectedSha256 = entry === "index.js" ? release.entrySha256 : release.configSha256;
    if (createHash("sha256").update(source).digest("hex") !== expectedSha256)
      throw new Error("The local provider source differs from its pinned release");
    return {
      ...result,
      source: entry === "index.js" ? patchLocalModelPlugin(source) : patchLocalModelConfig(source),
    };
  };
}

export function initializeLocalModelCompatibility(pluginDir, register = registerHooks) {
  const load = createLocalModelCompatibilityLoadHook(pluginDir);
  let directory;
  try {
    directory = lstatSync(pluginDir);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (directory && !directory.isDirectory())
    throw new Error("The local provider must be an unredirected directory");
  // The provider may be installed and hot-loaded after Gateway startup. Keep
  // the targeted hook ready; identity, realpath and source checks run on load.
  return register({ load });
}

if (process.env.MICROCLAW_EXACT_LOCAL_MODELS === "1") {
  initializeLocalModelCompatibility(process.env.MICROCLAW_LOCAL_MODEL_PLUGIN_DIR);
}
