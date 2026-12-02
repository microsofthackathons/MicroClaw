import { getGatewayProcessStdio } from "../gateway-lifecycle";
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { createServer } from "node:http";
import * as net from "node:net";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import Ajv from "ajv";
import * as deviceIdentity from "../device-identity";
import { GatewayClient } from "../gateway-client";
import { SystemApprovalService } from "./service";

interface FixtureModelRequest {
  stream?: boolean;
  tools?: Array<{
    name?: string;
    parameters?: { properties?: Record<string, unknown> };
    function?: { name?: string; parameters?: { properties?: Record<string, unknown> } };
  }>;
  messages?: Array<{ role?: string; content?: unknown }>;
  input?: Array<{ role?: string; content?: unknown; type?: string; output?: unknown }>;
}

describe.skipIf(
  !process.env.MICROCLAW_OPENCLAW_TEST_PACKAGE_DIR || !process.env.MICROCLAW_GATEWAY_E2E_PARENT,
)("isolated Gateway system approvals", () => {
  it("rejects conflicting input before approval, then creates the corrected agent after explicit approval", async () => {
    const packageDir = process.env.MICROCLAW_OPENCLAW_TEST_PACKAGE_DIR!;
    const parent = path.resolve(process.env.MICROCLAW_GATEWAY_E2E_PARENT!);
    fs.mkdirSync(parent, { recursive: true });
    const root = fs.mkdtempSync(path.join(parent, "system-approval-"));
    const relative = path.relative(parent, root);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
      throw new Error("Unsafe fixture root");
    for (const dir of ["state", "home", "app-data", "local-app-data", "temp", "workspace"])
      fs.mkdirSync(path.join(root, dir));
    const workspace = path.join(root, "bookkeeper");
    const purpose =
      "Record only user-provided transactions. No payments. " + "分类并保留修改轨迹。".repeat(80);
    const modelRequests: unknown[] = [];
    let managerCalls = 0;
    let rejectedBeforeProposal = false;
    let rejectedBeforeMutation = false;
    const wireArgumentsAccepted: boolean[] = [];
    const modelApi =
      process.env.MICROCLAW_GATEWAY_E2E_API === "openai-completions"
        ? "openai-completions"
        : "openai-responses";
    // Deterministic local inference fixture. All authorization, proposal,
    // persistence, WS delivery and execution remain the real pinned Gateway.
    const api = createServer(async (req, res) => {
      if (req.method === "GET") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ data: [{ id: "approval-fixture" }] }));
        return;
      }
      let body = "";
      for await (const chunk of req) body += chunk;
      const request = JSON.parse(body) as FixtureModelRequest;
      const tool = request.tools
        ?.map((item) => item.function ?? item)
        .find((item) => item.name === "openclaw");
      const isManager = !!tool?.parameters?.properties?.action;
      const messages =
        request.messages ??
        request.input?.map((item) =>
          item.type === "function_call_output" ? { role: "tool", content: item.output } : item,
        );
      const hasResult = messages?.some((message) => message.role === "tool");
      const correction =
        isManager &&
        managerCalls === 1 &&
        messages?.some(
          (message) =>
            message.role === "tool" &&
            JSON.stringify(message.content ?? "").includes(
              "purpose and role are mutually exclusive",
            ),
        );
      if (correction) {
        rejectedBeforeProposal =
          !events.includes("openclaw.approval.requested") &&
          service.snapshot().requests.length === 0;
        rejectedBeforeMutation =
          !fs.existsSync(workspace) &&
          !JSON.parse(fs.readFileSync(configPath, "utf8")).agents.entries.bookkeeper;
      }
      if (isManager && (!hasResult || correction)) managerCalls++;
      modelRequests.push({
        url: req.url,
        tool: tool?.name,
        isManager,
        hasResult,
        correction,
      });
      const args = isManager
        ? {
            // Reproduce a Responses caller that fills all optional fields. It must
            // be able to express absence without inventing a bundled role.
            ...Object.fromEntries(
              Object.keys(tool?.parameters?.properties ?? {}).map((key) => [key, null]),
            ),
            action: "create_agent",
            agentId: "bookkeeper",
            name: "账房先生",
            purpose,
            workspace,
            role: managerCalls === 1 ? "coordinator" : null,
          }
        : {
            message:
              "Create the independent bookkeeper agent named 账房先生 with the requested workspace and purpose.",
          };
      if (isManager && (!hasResult || correction)) {
        wireArgumentsAccepted.push(new Ajv({ strict: false }).compile(tool!.parameters!)(args));
      }
      const call =
        tool && (!hasResult || correction)
          ? {
              id: `call_${randomUUID().replaceAll("-", "")}`,
              type: "function",
              function: {
                name: "openclaw",
                arguments: JSON.stringify(args),
              },
            }
          : undefined;
      const message = {
        role: "assistant",
        content: call ? null : "OK",
        ...(call ? { tool_calls: [call] } : {}),
      };
      if (req.url?.includes("/responses")) {
        const responseId = `resp_${randomUUID().replaceAll("-", "")}`;
        const output = call
          ? {
              type: "function_call",
              id: `fc_${call.id}`,
              call_id: call.id,
              name: "openclaw",
              arguments: call.function.arguments,
              status: "completed",
            }
          : {
              type: "message",
              id: `msg_${responseId}`,
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: "OK", annotations: [] }],
            };
        const response = {
          id: responseId,
          object: "response",
          model: "approval-fixture",
          status: "completed",
          output: [output],
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        };
        if (request.stream) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          let sequence = 0;
          const send = (type: string, data: Record<string, unknown>) =>
            res.write(
              `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...data })}\n\n`,
            );
          send("response.created", {
            response: { ...response, status: "in_progress", output: [] },
          });
          send("response.output_item.added", {
            output_index: 0,
            item: {
              ...output,
              status: "in_progress",
              ...(call ? { arguments: "" } : { content: [] }),
            },
          });
          if (call) {
            send("response.function_call_arguments.delta", {
              item_id: output.id,
              output_index: 0,
              delta: call.function.arguments,
            });
            send("response.function_call_arguments.done", {
              item_id: output.id,
              output_index: 0,
              arguments: call.function.arguments,
            });
          } else {
            send("response.content_part.added", {
              item_id: output.id,
              output_index: 0,
              content_index: 0,
              part: { type: "output_text", text: "", annotations: [] },
            });
            send("response.output_text.delta", {
              item_id: output.id,
              output_index: 0,
              content_index: 0,
              delta: "OK",
            });
            send("response.output_text.done", {
              item_id: output.id,
              output_index: 0,
              content_index: 0,
              text: "OK",
            });
          }
          send("response.output_item.done", { output_index: 0, item: output });
          send("response.completed", { response });
          res.end();
        } else {
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify(response));
        }
      } else if (request.stream) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const send = (delta: unknown, finish: string | null) =>
          res.write(
            `data: ${JSON.stringify({
              id: "fixture",
              object: "chat.completion.chunk",
              created: 1,
              model: "approval-fixture",
              choices: [{ index: 0, delta, finish_reason: finish }],
            })}\n\n`,
          );
        send(
          call
            ? { role: "assistant", tool_calls: [{ index: 0, ...call }] }
            : { role: "assistant", content: "OK" },
          null,
        );
        send({}, call ? "tool_calls" : "stop");
        res.end("data: [DONE]\n\n");
      } else {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            id: "fixture",
            object: "chat.completion",
            created: 1,
            model: "approval-fixture",
            choices: [{ index: 0, message, finish_reason: call ? "tool_calls" : "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
        );
      }
    });
    api.listen(0, "127.0.0.1");
    await once(api, "listening");
    const apiPort = (api.address() as net.AddressInfo).port;
    const reservation = net.createServer();
    reservation.listen(0, "127.0.0.1");
    await once(reservation, "listening");
    const port = (reservation.address() as net.AddressInfo).port;
    await new Promise<void>((done) => reservation.close(() => done()));
    const configPath = path.join(root, "state/openclaw.json");
    const token = randomUUID();
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        meta: { migrations: { skillWorkshopPlugin: true } },
        cron: { enabled: false },
        gateway: { mode: "local", bind: "loopback", port, auth: { mode: "token", token } },
        logging: { file: path.join(root, "gateway.log") },
        agents: {
          ownership: "explicit",
          entries: { main: { skills: [] } },
          defaults: {
            workspace: path.join(root, "workspace"),

            model: { primary: "fixture/approval-fixture" },
          },
        },
        models: {
          mode: "merge",
          providers: {
            fixture: {
              api: modelApi,
              apiKey: "fixture-only",
              baseUrl: `http://127.0.0.1:${apiPort}/v1`,
              models: [
                {
                  id: "approval-fixture",
                  name: "Fixture",
                  input: ["text"],
                  contextWindow: 128000,
                  maxTokens: 4096,
                },
              ],
            },
          },
        },
        tools: { exec: { security: "allowlist", ask: "always" } },
        plugins: { allow: ["openai"] },
        skills: { allowBundled: [], load: { watch: false } },
      }),
    );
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
      APPDATA: path.join(root, "app-data"),
      LOCALAPPDATA: path.join(root, "local-app-data"),
      TEMP: path.join(root, "temp"),
      TMP: path.join(root, "temp"),
      OPENCLAW_STATE_DIR: path.join(root, "state"),
      OPENCLAW_CONFIG_PATH: configPath,
      OPENCLAW_NO_RESPAWN: "1",
      OPENCLAW_NO_AUTO_UPDATE: "1",
      OPENCLAW_DISABLE_BONJOUR: "1",
      OPENCLAW_GATEWAY_HOST_LIFELINE: "stdin",
      MICROCLAW_OPENCLAW_PACKAGE_DIR: packageDir,
      MICROCLAW_FS_SAFE_COMPAT: "1",
      MICROCLAW_WINDOWS_STATE_OWNER_COMPAT: "1",
      MICROCLAW_APPROVAL_DISPLAY: "1",
      MICROCLAW_SYSTEM_AGENT_INPUT_COMPAT: "1",
    });
    const child = spawn(
      process.execPath,
      [
        "--import",
        pathToFileURL(path.resolve(__dirname, "../openclaw-approval-display-compat.mjs")).href,
        "--import",
        pathToFileURL(path.resolve(__dirname, "../openclaw-system-agent-input-compat.mjs")).href,
        "--import",
        pathToFileURL(path.resolve(__dirname, "../openclaw-state-owner-compat.mjs")).href,
        "--import",
        pathToFileURL(path.resolve(__dirname, "../openclaw-fs-safe-compat.mjs")).href,
        path.join(packageDir, "openclaw.mjs"),
        "gateway",
        "run",
        "--port",
        String(port),
        "--allow-unconfigured",
      ],
      { cwd: root, env, windowsHide: true, stdio: getGatewayProcessStdio() },
    );
    let log = "";
    child.stdout!.on("data", (data) => {
      log += data;
      fs.appendFileSync(path.join(root, "test-gateway-live.log"), data);
    });
    child.stderr!.on("data", (data) => {
      log += data;
      fs.appendFileSync(path.join(root, "test-gateway-live.log"), data);
    });
    const events: string[] = [];
    const service = new SystemApprovalService(
      () => client,
      () => {},
    );
    const client = new GatewayClient({
      port,
      token,
      supportsSystemApprovals: true,
      onConnected: () => service.connect(),
      onDisconnected: () => service.disconnect(),
      onEvent: (event) => {
        events.push(event.event);
        service.handleEvent(event);
      },
    });
    try {
      await vi.waitFor(
        async () => {
          if (child.exitCode !== null) throw new Error(log);
          expect(
            (await fetch(`http://127.0.0.1:${port}/readyz`, { signal: AbortSignal.timeout(2000) }))
              .ok,
          ).toBe(true);
        },
        { timeout: 180_000, interval: 500 },
      );
      client.start();
      await vi.waitFor(() => expect(client.connected).toBe(true), { timeout: 20_000 });
      // The inference fixture must be published before testing the separate
      // system-agent proposal flow; core readiness can precede catalog publication.
      await client.request("models.list", {}, 90_000);
      await client.sendChat("agent:main:main", "Create the bookkeeper Agent now.");
      await vi.waitFor(() => expect(service.snapshot().requests[0]?.state).toBe("pending"), {
        timeout: 180_000,
      });
      expect(events).toContain("openclaw.approval.requested");
      expect(managerCalls).toBe(2);
      expect(wireArgumentsAccepted).toEqual([true, true]);
      expect(rejectedBeforeProposal).toBe(true);
      expect(rejectedBeforeMutation).toBe(true);
      expect(events.filter((event) => event === "openclaw.approval.requested")).toHaveLength(1);
      expect(
        JSON.parse(fs.readFileSync(configPath, "utf8")).agents.entries.bookkeeper,
      ).toBeUndefined();
      const original = service.snapshot().requests[0];
      expect(original.display).toMatchObject({
        operation: "create-agent",
        target: "账房先生",
        proposalHash: original.proposalHash,
        facts: [{ label: "workspace", value: workspace }],
      });
      client.stop();
      service.disconnect();
      client.start();
      await vi.waitFor(() => expect(client.connected).toBe(true), { timeout: 20_000 });
      await vi.waitFor(() => expect(service.snapshot().requests[0]?.id).toBe(original.id), {
        timeout: 20_000,
      });
      const replay = service.snapshot().requests[0];
      expect(replay.display).toEqual(original.display);
      expect(replay.reviewToken).not.toBe(original.reviewToken);
      await service.respond({
        id: replay.id,
        reviewToken: replay.reviewToken,
        decision: "allow-once",
      });
      await vi.waitFor(() => expect(service.snapshot().requests[0]?.state).toBe("applied"), {
        timeout: 60_000,
      });
      expect(
        JSON.parse(fs.readFileSync(configPath, "utf8")).agents.entries.bookkeeper,
      ).toBeDefined();
      const created = JSON.parse(fs.readFileSync(configPath, "utf8")).agents.entries.bookkeeper;
      expect(created).toMatchObject({
        name: "账房先生",
        identity: { name: "账房先生" },
        workspace,
      });
      expect(fs.readFileSync(path.join(workspace, "AGENTS.md"), "utf8")).toContain(purpose);
    } finally {
      service.disconnect();
      client.stop();
      child.stdin!.end();
      if (child.exitCode === null) {
        await Promise.race([once(child, "exit"), new Promise((done) => setTimeout(done, 10_000))]);
        if (child.exitCode === null) child.kill();
      }
      api.closeAllConnections();
      await new Promise<void>((done) => api.close(() => done()));
      identity.mockRestore();
      fs.writeFileSync(path.join(root, "test-gateway.log"), log);
      fs.writeFileSync(
        path.join(root, "model-requests.json"),
        JSON.stringify(modelRequests, null, 2),
      );
    }
  }, 360_000);
});
