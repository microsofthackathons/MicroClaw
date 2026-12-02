import { getGatewayProcessStdio } from "../gateway-lifecycle";
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { GatewayClient } from "../gateway-client";
import * as deviceIdentity from "../device-identity";
import { ensureTodoPlugin, prepareTodoRuntime } from "./runtime";
import type { TodoItem } from "./types";
import { TodoDispatcher } from "./dispatcher";

const host = process.env.MICROCLAW_OPENCLAW_TEST_PACKAGE_DIR;
it.skipIf(!host)(
  "runs persistent per-agent Todo RPCs and model-free reminders on the pinned Gateway",
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "microclaw-todo-gateway-"));
    const cleanup = () => {
      if (
        path.dirname(root) !== os.tmpdir() ||
        !path.basename(root).startsWith("microclaw-todo-gateway-")
      )
        throw new Error("Invalid fixture cleanup path");
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    };
    const stateDir = path.join(root, "state");
    for (const dir of ["state", "home", "appdata", "localappdata", "temp", "workspace"])
      fs.mkdirSync(path.join(root, dir));
    let inferenceCalls = 0;
    const endpoint = http.createServer((_req, response) => {
      inferenceCalls++;
      response.writeHead(500);
      response.end("Inference is forbidden in this fixture");
    });
    endpoint.listen(0, "127.0.0.1");
    await once(endpoint, "listening");
    const endpointPort = (endpoint.address() as net.AddressInfo).port;
    const listener = net.createServer();
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const port = (listener.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    const token = randomUUID();
    const config = {
      meta: { migrations: { skillWorkshopPlugin: true } },
      gateway: { mode: "local", bind: "loopback", port, auth: { mode: "token", token } },
      logging: { file: path.join(root, "gateway.log") },
      agents: {
        ownership: "explicit",
        defaults: {
          workspace: path.join(root, "workspace"),

          model: { primary: "fixture/a" },
        },
        entries: { main: {}, specialist: {} },
      },
      models: {
        providers: {
          fixture: {
            api: "openai-completions",
            apiKey: "fixture-only",
            baseUrl: `http://127.0.0.1:${endpointPort}/v1`,
            models: [
              {
                id: "a",
                name: "Fixture",
                contextWindow: 16384,
                maxTokens: 256,
                input: ["text"],
                reasoning: false,
              },
            ],
          },
        },
      },
      plugins: { allow: [] as string[] },
      skills: { allowBundled: [] },
    };
    const runtime = prepareTodoRuntime(path.resolve("../plugins/microclaw-todos"), stateDir, host!);
    ensureTodoPlugin(config, runtime);
    const configPath = path.join(stateDir, "openclaw.json");
    fs.writeFileSync(configPath, JSON.stringify(config));
    const keys = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "der" },
      privateKeyEncoding: { type: "pkcs8", format: "der" },
    });
    const publicKey = keys.publicKey.subarray(-32);
    const identity = vi.spyOn(deviceIdentity, "loadOrCreateDeviceIdentity").mockReturnValue({
      deviceId: createHash("sha256").update(publicKey).digest("hex"),
      publicKey: publicKey.toString("base64url"),
      privateKey: keys.privateKey.subarray(-32).toString("base64url"),
    });
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) =>
          !/TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL|^MICROCLAW_|^OPENCLAW_|^NODE_OPTIONS$|^NODE_ENV$|^VITEST|^ELECTRON_/i.test(
            key,
          ),
      ),
    );
    Object.assign(env, {
      HOME: path.join(root, "home"),
      USERPROFILE: path.join(root, "home"),
      APPDATA: path.join(root, "appdata"),
      LOCALAPPDATA: path.join(root, "localappdata"),
      TEMP: path.join(root, "temp"),
      TMP: path.join(root, "temp"),
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_CONFIG_PATH: configPath,
      OPENCLAW_NO_RESPAWN: "1",
      OPENCLAW_NO_AUTO_UPDATE: "1",
      OPENCLAW_GATEWAY_HOST_LIFELINE: "stdin",
      OPENCLAW_DISABLE_BONJOUR: "1",
    });
    const gateway = spawn(
      process.execPath,
      [
        path.join(host!, "openclaw.mjs"),
        "gateway",
        "run",
        "--port",
        String(port),
        "--bind",
        "loopback",
        "--allow-unconfigured",
      ],
      { cwd: host, env, stdio: getGatewayProcessStdio(), windowsHide: true },
    );
    let log = "";
    gateway.stdout!.on("data", (data) => {
      log = (log + data).slice(-20_000);
    });
    gateway.stderr!.on("data", (data) => {
      log = (log + data).slice(-20_000);
    });
    const client = new GatewayClient({ port, token, onDisconnected() {}, onAuthError() {} });
    try {
      const deadline = Date.now() + 180_000;
      while (true) {
        if (gateway.exitCode !== null) throw new Error(`Gateway exited: ${log}`);
        try {
          if (
            (await fetch(`http://127.0.0.1:${port}/readyz`, { signal: AbortSignal.timeout(2000) }))
              .ok
          )
            break;
        } catch {
          /* still starting */
        }
        if (Date.now() > deadline) throw new Error(`Gateway did not start: ${log}`);
        await delay(250);
      }
      client.start();
      await vi.waitFor(() => expect(client.connected).toBe(true), { timeout: 25_000 });
      if (!client.methods.includes("microclaw.todos.add")) {
        const inspection = await client.request("plugins.inspect", { pluginId: "microclaw-todos" });
        throw new Error(
          `Todo runtime did not register its methods: ${JSON.stringify(inspection)}\n${log.replaceAll(token, "[fixture-token]")}`,
        );
      }
      expect(client.methods, log.replaceAll(token, "[fixture-token]")).toContain(
        "microclaw.todos.add",
      );
      // Materialize a main conversation without sending a prompt or calling a model.
      await client.request("sessions.patch", { key: "agent:main:main" });
      const request = {
        agentId: "main",
        requestId: randomUUID(),
        text: "Synthetic Todo reminder",
        remindAt: new Date(Date.now() + 1500).toISOString(),
      };
      const added = await client.request<{ item: TodoItem }>("microclaw.todos.add", request);
      expect(await client.request("microclaw.todos.add", request)).toEqual(added);
      expect(await client.request("microclaw.todos.list", { agentId: "specialist" })).toMatchObject(
        { items: [] },
      );
      await expect(
        client.request("microclaw.todos.update", {
          agentId: "specialist",
          requestId: randomUUID(),
          id: added.item.id,
          revision: 1,
          done: true,
        }),
      ).rejects.toThrow(/not found/);
      let items: TodoItem[] = [];
      const dispatcher = new TodoDispatcher(() => client);
      await vi.waitFor(
        async () => {
          await dispatcher.tick();
          ({ items } = await client.request<{ items: TodoItem[] }>("microclaw.todos.list", {
            agentId: "main",
          }));
          expect(items[0].reminder?.status, log).toBe("sent");
        },
        { timeout: 25_000, interval: 500 },
      );
      const history = await client.loadHistory("agent:main:main");
      expect(JSON.stringify(history)).toContain("Synthetic Todo reminder");
      expect(inferenceCalls).toBe(0);
      const invoked = await client.request("tools.invoke", {
        name: "todo_add",
        args: { text: "Native agent tool todo" },
        sessionKey: "agent:main:main",
        idempotencyKey: randomUUID(),
      });
      const nativeList = await client.request<{ items: TodoItem[] }>("microclaw.todos.list", {
        agentId: "main",
      });
      expect(
        nativeList.items.some((item) => item.text === "Native agent tool todo"),
        JSON.stringify(invoked),
      ).toBe(true);
      expect(inferenceCalls).toBe(0);
      const completed = await client.request<{ item: TodoItem }>("microclaw.todos.update", {
        agentId: "main",
        requestId: randomUUID(),
        id: added.item.id,
        revision: 1,
        done: true,
      });
      expect(completed.item.reminder).toBeNull();
      expect(completed.item.done).toBe(true);
      await expect(
        client.request("microclaw.todos.update", {
          agentId: "main",
          requestId: randomUUID(),
          id: added.item.id,
          revision: 1,
          done: false,
        }),
      ).rejects.toThrow(/changed/);
    } finally {
      client.stop();
      gateway.stdin!.end();
      await Promise.race([once(gateway, "exit"), delay(10_000)]);
      if (gateway.exitCode === null) gateway.kill();
      identity.mockRestore();
      endpoint.closeAllConnections();
      await new Promise<void>((resolve) => endpoint.close(() => resolve()));
      cleanup();
    }
  },
  300_000,
);
