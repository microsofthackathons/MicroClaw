import assert from "node:assert/strict";
import test from "node:test";
import {
  materializeCopilotProfiles,
  selectCopilotProfiles,
  validatePayload,
} from "../copilot-test-credentials.mjs";

const copilot = { provider: "github-copilot", type: "token", token: "synthetic-test-token" };

test("exports Copilot only, excluding unrelated credentials and session state", () => {
  const payload = selectCopilotProfiles({
    profiles: {
      "github-copilot:github": copilot,
      "other:default": { provider: "other", type: "token", token: "unrelated-secret" },
    },
    sessions: ["private-session"],
  });
  assert.deepEqual(Object.keys(payload.profiles), ["github-copilot:github"]);
  assert.equal(JSON.stringify(payload).includes("unrelated-secret"), false);
  assert.equal(JSON.stringify(payload).includes("private-session"), false);
});

test("rejects empty, mixed-provider, unsupported and missing-token cache data", () => {
  for (const profiles of [
    {},
    { a: { ...copilot, provider: "other" } },
    { a: { ...copilot, type: "api_key" } },
    { a: { ...copilot, token: "" } },
  ]) {
    assert.throws(() => validatePayload({ schema: 1, provider: "github-copilot", profiles }));
  }
});

test("rejects another provider envelope and keeps valid token metadata", () => {
  assert.throws(() => validatePayload({ schema: 1, provider: "other", profiles: { a: copilot } }));
  const credential = { ...copilot, expires: 1900000000000 };
  assert.deepEqual(selectCopilotProfiles({ profiles: { a: credential } }).profiles.a, credential);
});

test("resolves only the selected Copilot secret and makes the cache portable", async () => {
  const ref = { source: "store", provider: "default", id: "GITHUB_COPILOT_TOKEN_FIXTURE" };
  const requested = [];
  const payload = await materializeCopilotProfiles(
    {
      profiles: {
        "github-copilot:github": { provider: "github-copilot", type: "token", tokenRef: ref },
        "other:default": { provider: "other", type: "token", tokenRef: { source: "exec" } },
      },
    },
    async (value) => {
      requested.push(value);
      return "synthetic-resolved-token";
    },
  );
  assert.deepEqual(requested, [ref]);
  assert.deepEqual(payload.profiles["github-copilot:github"], {
    provider: "github-copilot",
    type: "token",
    token: "synthetic-resolved-token",
  });
});

test("rejects arbitrary secret sources and non-Copilot store entries before resolution", async () => {
  for (const tokenRef of [
    { source: "exec", provider: "default", id: "GITHUB_COPILOT_TOKEN_FIXTURE" },
    { source: "store", provider: "default", id: "UNRELATED_ACCOUNT_SECRET" },
  ]) {
    let called = false;
    await assert.rejects(
      materializeCopilotProfiles(
        {
          profiles: {
            a: { provider: "github-copilot", type: "token", tokenRef },
          },
        },
        async () => {
          called = true;
          return "unused";
        },
      ),
    );
    assert.equal(called, false);
  }
});

test("rejects portable caches that still depend on the old secret store", () => {
  assert.throws(() =>
    validatePayload({
      schema: 1,
      provider: "github-copilot",
      profiles: {
        a: { ...copilot, tokenRef: { source: "store" } },
      },
    }),
  );
});
