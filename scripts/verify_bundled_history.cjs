// Model-free history verification for verify_bundled_runtime_upgrade.py.
const fs = require("node:fs");
const path = require("node:path");
const cp = require("node:child_process");
const assert = require("node:assert/strict");
const [fixture, mode, version] = process.argv.slice(2);
const root = fs.realpathSync(fixture);
assert.ok(fs.existsSync(path.join(root, ".microclaw-upgrade-fixture")));
const plan = JSON.parse(fs.readFileSync(path.join(root, "fixture-info.json"), "utf8"));
for (const location of [
  plan.runtime,
  plan.node,
  plan.environment.OPENCLAW_STATE_DIR,
  plan.environment.HOME,
]) {
  const relative = path.relative(root, fs.realpathSync(location));
  assert.ok(
    relative && !relative.startsWith("..") && !path.isAbsolute(relative),
    "Fixture escaped isolation",
  );
}
Object.assign(process.env, plan.environment);
const { GatewayClient } = require(path.resolve(__dirname, "../desktop/dist/gateway-client.js"));
const entry = path.join(plan.runtime, "node_modules/openclaw/openclaw.mjs");
const log = fs.createWriteStream(path.join(root, `${mode}-${version}-${Date.now()}.log`));
const child = cp.spawn(
  plan.node,
  [
    entry,
    "gateway",
    "run",
    "--port",
    String(plan.port),
    "--bind",
    "loopback",
    "--allow-unconfigured",
  ],
  {
    cwd: path.dirname(entry),
    env: {
      ...plan.environment,
      OPENCLAW_NO_RESPAWN: "1",
      NODE_DISABLE_COMPILE_CACHE: "1",
      OPENCLAW_SKIP_CHANNELS: "1",
      OPENCLAW_SKIP_CRON: "1",
      OPENCLAW_DISABLE_BONJOUR: "1",
      OPENCLAW_NO_AUTO_UPDATE: "1",
      OPENCLAW_GATEWAY_HOST_LIFELINE: "stdin",
    },
    windowsHide: true,
    stdio: ["overlapped", "pipe", "pipe", "ipc"],
  },
);
child.stdin.on("error", () => {});
child.stdout.on("data", (data) => log.write(data));
child.stderr.on("data", (data) => log.write(data));
const exited = new Promise((resolve) =>
  child.once("exit", (code, signal) => resolve({ code, signal })),
);
const client = new GatewayClient({ port: plan.port, token: plan.token });
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sessionKey = "agent:main:bundled-upgrade-fixture";
const message = "Synthetic history retained across the bundled runtime upgrade";
(async () => {
  try {
    const deadline = Date.now() + 240_000;
    while (true) {
      if (child.exitCode !== null) throw new Error("Fixture Gateway exited during startup");
      try {
        if (
          (
            await fetch(`http://127.0.0.1:${plan.port}/readyz`, {
              signal: AbortSignal.timeout(2000),
            })
          ).ok
        )
          break;
      } catch {}
      if (Date.now() > deadline) throw new Error("Fixture Gateway readiness timed out");
      await delay(500);
    }
    client.start();
    while (!client.connected && Date.now() < deadline) await delay(250);
    assert.ok(client.connected);
    assert.equal(client.serverVersion, version);
    if (mode === "seed") {
      await client.request("sessions.patch", { key: sessionKey, label: "Upgrade fixture" });
      await client.request("chat.inject", { sessionKey, message, label: "fixture" });
    }
    let history;
    while (Date.now() < deadline) {
      try {
        history = await client.request("chat.history", { sessionKey, limit: 50 });
        break;
      } catch (error) {
        if (!/startup inspection|background inspection|gateway starting/i.test(error.message))
          throw error;
        await delay(1000);
      }
    }
    assert.ok(JSON.stringify(history).includes(message), "Saved history was lost");
    if (mode === "write") {
      const target = "agent:main:bundled-upgrade-new-write";
      await client.request("sessions.patch", { key: target });
      await client.request("chat.inject", {
        sessionKey: target,
        message: "Post-upgrade write",
        label: "fixture",
      });
      const written = await client.request("chat.history", { sessionKey: target, limit: 20 });
      assert.ok(JSON.stringify(written).includes("Post-upgrade write"));
    }
    console.log(
      JSON.stringify({
        mode,
        version: client.serverVersion,
        historyPreserved: true,
        writable: mode === "write",
      }),
    );
  } finally {
    client.stop();
    child.stdin.end();
    let timer;
    await Promise.race([
      exited,
      new Promise((resolve) => {
        timer = setTimeout(resolve, 45_000);
      }),
    ]);
    clearTimeout(timer);
    if (child.exitCode === null)
      cp.spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
    const result = await exited;
    log.end();
    assert.equal(result.code, 0, "Fixture Gateway did not shut down cleanly");
  }
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
