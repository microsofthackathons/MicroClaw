import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { exportsNamed, isReviewedCredentialRuntime } from "./reviewed-runtimes.mjs";

const PROVIDER = "github-copilot";

export function selectCopilotProfiles(store) {
  const profiles = Object.fromEntries(
    Object.entries(store.profiles ?? {}).filter(([, value]) => value?.provider === PROVIDER),
  );
  return validatePayload({ schema: 1, provider: PROVIDER, profiles });
}

export function summarizeCopilotProfiles(store) {
  const credentials = Object.values(store?.profiles ?? {}).filter(
    (value) =>
      value?.provider === PROVIDER &&
      value.type === "token" &&
      ((typeof value.token === "string" && Boolean(value.token.trim())) ||
        (value.tokenRef?.source === "store" &&
          value.tokenRef.provider === "default" &&
          /^GITHUB_COPILOT_TOKEN_[A-Z0-9_]+$/.test(value.tokenRef.id ?? ""))),
  );
  return { provider: PROVIDER, profileCount: credentials.length };
}

export async function materializeCopilotProfiles(store, resolveStoredToken) {
  const profiles = {};
  for (const [id, value] of Object.entries(store.profiles ?? {})) {
    if (value?.provider !== PROVIDER) continue;
    const credential = { ...value };
    if (credential.type === "token" && typeof credential.token !== "string") {
      const ref = credential.tokenRef;
      if (
        ref?.source !== "store" ||
        ref.provider !== "default" ||
        typeof ref.id !== "string" ||
        !/^GITHUB_COPILOT_TOKEN_[A-Z0-9_]+$/.test(ref.id)
      ) {
        throw new Error("Unsupported Copilot secret reference.");
      }
      credential.token = await resolveStoredToken(ref);
    }
    delete credential.tokenRef;
    profiles[id] = credential;
  }
  return validatePayload({ schema: 1, provider: PROVIDER, profiles });
}

export function validatePayload(value) {
  if (
    value?.schema !== 1 ||
    value.provider !== PROVIDER ||
    !value.profiles ||
    typeof value.profiles !== "object" ||
    Array.isArray(value.profiles)
  ) {
    throw new Error("Invalid Copilot credential cache.");
  }
  const entries = Object.entries(value.profiles);
  if (!entries.length || entries.length > 20) throw new Error("No usable Copilot profiles.");
  for (const [id, credential] of entries) {
    if (
      !id ||
      id.length > 256 ||
      credential?.provider !== PROVIDER ||
      credential.type !== "token" ||
      typeof credential.token !== "string" ||
      !credential.token.trim() ||
      credential.tokenRef !== undefined
    ) {
      throw new Error("Unsupported Copilot credential profile.");
    }
  }
  return { schema: 1, provider: PROVIDER, profiles: Object.fromEntries(entries) };
}

async function main() {
  const [operation, packageDir, stateDir] = process.argv.slice(2);
  if (
    !["status", "export", "import"].includes(operation) ||
    !packageDir ||
    !stateDir ||
    !path.isAbsolute(packageDir) ||
    !path.isAbsolute(stateDir)
  ) {
    throw new Error("Expected operation and absolute package/state directories.");
  }
  const metadata = JSON.parse(await fs.readFile(path.join(packageDir, "package.json"), "utf8"));
  if (!isReviewedCredentialRuntime(metadata)) {
    throw new Error("Review the credential adapter before using another OpenClaw version.");
  }
  process.env.OPENCLAW_STATE_DIR = stateDir;
  const dist = path.join(packageDir, "dist");
  const candidates = [];
  for (const name of (await fs.readdir(dist)).filter((name) =>
    /^auth-profiles-[\w-]+\.mjs$/.test(name),
  )) {
    const source = await fs.readFile(path.join(dist, name), "utf8");
    if (
      exportsNamed(source, [
        "loadAuthProfileStoreWithoutExternalProfilesAsync",
        "upsertAuthProfileAsync",
      ])
    )
      candidates.push(name);
  }
  if (candidates.length !== 1) throw new Error("Unsupported authentication runtime.");
  const runtime = await import(pathToFileURL(path.join(dist, candidates[0])).href);
  const agentDir = path.join(stateDir, "agents", "main", "agent");
  const store = await runtime.loadAuthProfileStoreWithoutExternalProfilesAsync(agentDir, {
    allowKeychainPrompt: false,
  });
  if (operation === "status") {
    process.stdout.write(JSON.stringify(summarizeCopilotProfiles(store)));
    return;
  }
  let config;
  try {
    config = JSON.parse(await fs.readFile(path.join(stateDir, "openclaw.json"), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    config = {};
  }
  if (operation === "export") {
    const { resolveSecretRefValues } = await import(
      pathToFileURL(path.join(dist, "plugin-sdk/secret-ref-runtime.js")).href
    );
    const payload = await materializeCopilotProfiles(store, async (ref) => {
      const values = await resolveSecretRefValues([ref], { config, env: process.env });
      if (values.size !== 1) throw new Error("The Copilot token could not be resolved.");
      return values.values().next().value;
    });
    process.stdout.write(JSON.stringify(payload));
    return;
  }
  let input = "";
  for await (const chunk of process.stdin) {
    input += chunk;
    if (Buffer.byteLength(input) > 1024 * 1024) throw new Error("Credential cache is too large.");
  }
  const payload = validatePayload(JSON.parse(input));
  for (const [profileId, credential] of Object.entries(payload.profiles)) {
    if (store.profiles?.[profileId] && store.profiles[profileId].provider !== PROVIDER) {
      throw new Error("Refusing to overwrite another provider.");
    }
  }
  const persistenceEntries = [];
  for (const name of (await fs.readdir(dist)).filter((name) =>
    /^provider-auth-persistence-[\w-]+\.mjs$/.test(name),
  )) {
    const source = await fs.readFile(path.join(dist, name), "utf8");
    if (
      exportsNamed(source, [
        "persistProviderAuthProfileBatch",
        "persistProviderAuthProfilesAfterLogin",
      ])
    ) {
      persistenceEntries.push(name);
    }
  }
  if (persistenceEntries.length !== 1)
    throw new Error("Unsupported protected credential persistence.");
  const { persistProviderAuthProfilesAfterLogin } = await import(
    pathToFileURL(path.join(dist, persistenceEntries[0])).href
  );
  await persistProviderAuthProfilesAfterLogin({
    profiles: Object.entries(payload.profiles).map(([profileId, credential]) => ({
      profileId,
      credential,
      secretStorage: { kind: "store", namePrefix: "GITHUB_COPILOT_TOKEN" },
    })),
    config,
    agentDir,
    stateDir,
    env: process.env,
  });
  process.stdout.write(JSON.stringify({ restoredProfiles: Object.keys(payload.profiles).length }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(() => {
    // Never echo runtime errors or input: either may contain a credential.
    process.stderr.write(
      "Copilot credential operation failed; check runtime compatibility and sign-in state.\n",
    );
    process.exitCode = 1;
  });
}
