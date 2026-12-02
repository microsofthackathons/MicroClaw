import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { migrateWeixinNativeState } from "../deployer/assets/weixin-native-migration.mjs";

describe("native WeChat installer migration", () => {
  let root, stateDir, packageDir, receipt;
  const previousState = process.env.OPENCLAW_STATE_DIR;
  const previousOauth = process.env.OPENCLAW_OAUTH_DIR;
  const json = async (filename, value) => {
    await fs.mkdir(path.dirname(filename), { recursive: true });
    await fs.writeFile(filename, JSON.stringify(value));
  };
  const read = async (filename) => JSON.parse(await fs.readFile(filename, "utf8"));
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "weixin-native-migration-"));
    stateDir = path.join(root, "state");
    packageDir = path.join(root, "package");
    receipt = path.join(root, "receipt.json");
    process.env.OPENCLAW_STATE_DIR = stateDir;
    delete process.env.OPENCLAW_OAUTH_DIR;
    await json(path.join(stateDir, "openclaw.json"), {
      plugins: { entries: { "openclaw-weixin": { enabled: true } } },
    });
    await json(path.join(packageDir, "package.json"), {
      name: "openclaw",
      version: "2026.10.10",
      type: "module",
      exports: {
        "./plugin-sdk/config-mutation": "./config.mjs",
        "./plugin-sdk/channel-pairing": "./pairing.mjs",
        "./plugin-sdk/account-id": "./account.mjs",
      },
    });
    await fs.writeFile(
      path.join(packageDir, "config.mjs"),
      `
      import fs from 'node:fs'; import path from 'node:path';
      const location=()=>path.join(process.env.OPENCLAW_STATE_DIR,'openclaw.json');
      export async function readConfigFileSnapshotForWrite(){const config=JSON.parse(fs.readFileSync(location(),'utf8'));return {snapshot:{valid:true,hash:'fixture',config,sourceConfig:structuredClone(config)}};}
      export async function mutateConfigFile({mutate}){const value=JSON.parse(fs.readFileSync(location(),'utf8'));await mutate(value);fs.writeFileSync(location(),JSON.stringify(value));}
    `,
    );
    await fs.writeFile(
      path.join(packageDir, "pairing.mjs"),
      `
      import fs from 'node:fs'; import path from 'node:path';
      export async function readChannelAllowFromStore(_channel,_env,id){const file=path.join(process.env.OPENCLAW_STATE_DIR,'native-fixture.json');return fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8'))[id]??[]:[];}
    `,
    );
    await fs.writeFile(
      path.join(packageDir, "account.mjs"),
      `export const normalizeAccountId=id=>id.trim().toLowerCase().replace(/[^a-z0-9_-]+/g,'-');`,
    );
  });
  afterEach(async () => {
    if (previousState === undefined) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = previousState;
    if (previousOauth === undefined) delete process.env.OPENCLAW_OAUTH_DIR;
    else process.env.OPENCLAW_OAUTH_DIR = previousOauth;
    await fs.rm(root, { recursive: true, force: true });
  });
  const run = (mode) => migrateWeixinNativeState({ mode, packageDir, stateDir, receipt });
  async function seed(raw = "owner-im-bot") {
    await json(path.join(stateDir, "openclaw-weixin/accounts.json"), [raw]);
    await json(path.join(stateDir, `openclaw-weixin/accounts/${raw}.json`), {
      token: "fixture-token",
      userId: "owner",
    });
    await json(path.join(stateDir, `credentials/openclaw-weixin-${raw}-allowFrom.json`), {
      version: 1,
      allowFrom: ["owner"],
    });
  }
  test("prepares registration before Doctor and retires the index only after native verification", async () => {
    await seed();
    const prepared = await run("prepare");
    assert.equal(prepared.requiresDoctor, true);
    assert.deepEqual(
      (await read(path.join(stateDir, "openclaw.json"))).channels["openclaw-weixin"].accounts,
      { "owner-im-bot": {} },
    );
    assert.deepEqual(await read(path.join(stateDir, "openclaw-weixin/accounts.json")), [
      "owner-im-bot",
    ]);
    await assert.rejects(() => run("verify"), /authorizations do not match/);
    await json(path.join(stateDir, "native-fixture.json"), { "owner-im-bot": ["owner"] });
    await fs.unlink(path.join(stateDir, "credentials/openclaw-weixin-owner-im-bot-allowFrom.json"));
    assert.equal((await run("verify")).verified, true);
    await assert.rejects(() => fs.stat(path.join(stateDir, "openclaw-weixin/accounts.json")), {
      code: "ENOENT",
    });
    assert.equal(
      (await read(path.join(stateDir, "openclaw-weixin/native-state.json"))).contract,
      "microclaw.weixin-native-state.v1",
    );
    assert.deepEqual(await read(path.join(root, "retired-weixin-state/accounts.json")), [
      "owner-im-bot",
    ]);
  });
  test("canonicalizes legacy filenames without exposing or discarding credentials", async () => {
    await seed("owner@im.bot");
    await run("prepare");
    assert.equal(
      (await read(path.join(stateDir, "openclaw-weixin/accounts/owner-im-bot.json"))).token,
      "fixture-token",
    );
    assert.deepEqual(
      (await read(path.join(stateDir, "credentials/openclaw-weixin-owner-im-bot-allowFrom.json")))
        .allowFrom,
      ["owner"],
    );
    await assert.rejects(
      () => fs.stat(path.join(stateDir, "credentials/openclaw-weixin-owner@im.bot-allowFrom.json")),
      { code: "ENOENT" },
    );
  });
  test("an unknown legacy owner stops preparation before configuration changes", async () => {
    await seed();
    await json(path.join(stateDir, "credentials/openclaw-weixin-unknown-allowFrom.json"), {
      version: 1,
      allowFrom: ["unknown"],
    });
    const before = await fs.readFile(path.join(stateDir, "openclaw.json"), "utf8");
    await assert.rejects(() => run("prepare"), /no registered account/);
    assert.equal(await fs.readFile(path.join(stateDir, "openclaw.json"), "utf8"), before);
  });
  test("a later upgrade cannot resurrect revoked grants from stale JSON", async () => {
    await seed();
    await json(path.join(stateDir, "openclaw.json"), {
      channels: { "openclaw-weixin": { accounts: { "owner-im-bot": {} } } },
    });
    await json(path.join(stateDir, "openclaw-weixin/native-state.json"), {
      contract: "microclaw.weixin-native-state.v1",
    });
    await json(path.join(stateDir, "native-fixture.json"), { "owner-im-bot": [] });
    assert.equal((await run("prepare")).requiresDoctor, false);
    await assert.rejects(
      () => fs.stat(path.join(stateDir, "credentials/openclaw-weixin-owner-im-bot-allowFrom.json")),
      { code: "ENOENT" },
    );
    assert.equal((await run("verify")).verified, true);
    assert.deepEqual((await read(path.join(stateDir, "native-fixture.json")))["owner-im-bot"], []);
  });
  test("a changed legacy index is retained when post-migration verification refuses retirement", async () => {
    await seed();
    await run("prepare");
    await json(path.join(stateDir, "native-fixture.json"), { "owner-im-bot": ["owner"] });
    await json(path.join(stateDir, "openclaw-weixin/accounts.json"), ["another-account"]);
    await assert.rejects(() => run("verify"), /changed before retirement/);
    assert.deepEqual(await read(path.join(stateDir, "openclaw-weixin/accounts.json")), [
      "another-account",
    ]);
  });
});
