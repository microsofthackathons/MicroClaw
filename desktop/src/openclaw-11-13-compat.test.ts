import { readFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import vm from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
// @ts-expect-error The native preload is deliberately independent of the TS bundle.
import { validatePinnedOpenClawApprovalPackage } from "./openclaw-approval-replay-compat.mjs";

const packageDir = process.env.MICROCLAW_OPENCLAW_1113_PACKAGE_DIR;
type Target = { kind: string; module: string; original: Buffer; patch(source: string): string };

function functions(source: string, names: string[], context: Record<string, unknown> = {}) {
  const parsed = ts.createSourceFile(
    "release.mjs",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  const found = parsed.statements.filter(
    (node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && names.includes(node.name?.text ?? ""),
  );
  expect(found.map((node) => node.name!.text).sort()).toEqual([...names].sort());
  return vm.runInNewContext(
    `${found.map((node) => node.getText(parsed)).join("\n")}\n({${names.join(",")}})`,
    context,
  );
}

describe.skipIf(!packageDir)("2026.11.13 published MXC contracts", () => {
  const targets = () =>
    validatePinnedOpenClawApprovalPackage(packageDir, {
      approval: true,
      cronResume: true,
    }) as Target[];
  const source = (kind: string) => {
    const target = targets().find((entry) => entry.kind === kind)!;
    return target.patch(target.original.toString("utf8"));
  };

  it("checks official bytes and parses every transformed module", () => {
    expect(JSON.parse(readFileSync(path.join(packageDir!, "package.json"), "utf8")).version).toBe(
      "2026.11.13",
    );
    const modules = targets();
    expect(modules).toHaveLength(9);
    for (const target of modules) {
      const checked = spawnSync(process.execPath, ["--check", "--input-type=module"], {
        input: target.patch(target.original.toString("utf8")),
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(checked.error).toBeUndefined();
      expect(checked.status, `${target.module}: ${checked.stderr}`).toBe(0);
    }
  });

  it("keeps discovered exec instructions consistent with the bundled Windows Node transport", () => {
    const target = targets().find((entry) => entry.kind === "execDescription")!;
    const patched = source("execDescription");
    const describe = (text: string, platform: string) =>
      functions(text, ["describeExecTool"], {
        process: { platform },
        EXEC_WAIT_RECIPE: "synthetic wait recipe",
        EXEC_AUTO_REVIEW_GUIDANCE: "synthetic unchanged denial guidance",
      }).describeExecTool;
    const windows = describe(patched, "win32")({ hasProcessTool: false, autoReview: true });
    expect(windows).toContain("exec uses cmd.exe /d /s /c");
    expect(windows).toContain("invoke powershell.exe explicitly");
    expect(windows).toContain("obtain required scoped access");
    expect(windows).toContain("do not broaden access or bypass a denial");
    expect(windows).toContain("synthetic unchanged denial guidance");
    expect(windows).not.toContain("Use short executable names");
    expect(windows).not.toContain("do NOT wrap commands");
    for (const options of [{}, { hasProcessTool: false }, { hasCronTool: true, autoReview: true }])
      expect(describe(patched, "linux")(options)).toBe(
        describe(target.original.toString("utf8"), "linux")(options),
      );
    expect(() =>
      target.patch(
        target.original
          .toString("utf8")
          .replace("Run executables directly", "changed upstream contract"),
      ),
    ).toThrow("did not match exactly once");
  });

  it("keeps exact executable and CWD identity while rejecting malformed plans", () => {
    const normalize = functions(
      source("systemRun"),
      [
        "normalizeSystemRunApprovalPlan",
        "normalizeMicroclawSystemRunDeclaredAccess",
        "normalizePowerShellProviderInitialization",
      ],
      {
        isRecord: (value: unknown) =>
          Boolean(value && typeof value === "object" && !Array.isArray(value)),
        normalizeStringArray: (value: string[]) =>
          value?.filter((item) => typeof item === "string").map((item) => item.trim()) ?? [],
        normalizeNullableString: (value: unknown) =>
          typeof value === "string" && value.trim() ? value.trim() : null,
        readNonBlankString: (value: unknown) =>
          typeof value === "string" && value.trim() ? value : undefined,
        normalizeSystemRunApprovalFileOperand: () => undefined,
        normalizeExecApprovalPolicySnapshot: () => undefined,
      },
    ).normalizeSystemRunApprovalPlan;
    const plan = {
      argv: ["C:\\Windows\\cmd.exe", "/c", "echo exact  "],
      cwd: "C:\\Work ",
      commandText: "echo exact  ",
      executablePath: "C:\\Windows\\cmd.exe",
      executableSha256: "a".repeat(64),
      cwdBinding: "cwd-identity",
      declaredAccess: [{ access: "ro", path: "C:\\Work" }],
      policyFingerprint: "b".repeat(64),
      commandConsent: { required: true, allowAlwaysAvailable: false },
    };
    expect(normalize(plan)).toMatchObject({
      argv: plan.argv,
      cwd: plan.cwd,
      executablePath: plan.executablePath,
      policyFingerprint: plan.policyFingerprint,
      commandConsent: plan.commandConsent,
    });
    expect(normalize({ ...plan, executableSha256: "bad" })).toBeNull();
    expect(
      normalize({ ...plan, declaredAccess: [{ access: "admin", path: "C:\\Work" }] }),
    ).toBeNull();
    expect(normalize({ ...plan, providerInitialization: {} })).toBeNull();
  });

  it("admits only a consumed operator one-use approval and defers proof minting", async () => {
    const plan = { argv: ["cmd.exe", "/c", "echo ok"], commandText: "echo ok", cwd: "C:\\Work" };
    const consume = vi.fn(async () => true);
    let decision: string | undefined = "allow-once",
      resolutionSource = "operator";
    const snapshot = () => ({
      decision,
      resolutionSource,
      resolvedAtMs: 42,
      requestedByDeviceId: "device",
      request: { nodeId: "node", host: "node", systemRunPlan: plan, systemRunBinding: {} },
    });
    const normalizeNullableString = (value: unknown) =>
      typeof value === "string" && value.trim() ? value.trim() : null;
    const guards = functions(
      source("nodeGateway"),
      [
        "sanitizeSystemRunParamsForForwarding",
        "pickSystemRunParams",
        "normalizeApprovalDecision",
        "clientHasApprovals",
        "resolveForwardedRawCommand",
      ],
      {
        asNullableRecord: (value: unknown) => (value && typeof value === "object" ? value : null),
        normalizeNullableString,
        normalizeOptionalString: normalizeNullableString,
        systemRunApprovalGuardError: (code: string) => ({ ok: false, code }),
        systemRunApprovalRequired: () => ({ ok: false, code: "APPROVAL_REQUIRED" }),
        resolveSystemRunCommandRequest: () => ({ ok: true }),
        resolveSystemRunApprovalRuntimeContext: () => ({
          ok: true,
          plan,
          argv: plan.argv,
          cwd: plan.cwd,
        }),
        buildSystemRunApprovalBinding: () => ({ binding: {}, envKeys: [] }),
        matchSystemRunApprovalBinding: () => ({ ok: true }),
        toSystemRunApprovalMismatchError: () => ({ ok: false }),
      },
    );
    const input = {
      nodeId: "node",
      client: { connect: { device: { id: "device" }, scopes: ["operator.approvals"] } },
      rawParams: {
        approved: true,
        approvalDecision: "allow-once",
        runId: "run",
        command: plan.argv,
      },
      execApprovalManager: {
        getSnapshot: async () => snapshot(),
        projectDecisionIfActive: () => decision,
        consumeAllowOnce: consume,
      },
    };
    const result = await guards.sanitizeSystemRunParamsForForwarding(input);
    expect(result).toMatchObject({
      ok: true,
      microclawApprovalProofRequest: {
        approvalId: "run",
        nodeId: "node",
        plan,
        decisionAtUnixMs: 42,
      },
    });
    expect(result.params.microclawApprovalProof).toBeUndefined();
    expect(consume).toHaveBeenCalledTimes(1);
    decision = "allow-always";
    expect((await guards.sanitizeSystemRunParamsForForwarding(input)).ok).toBe(false);
    decision = "allow-once";
    resolutionSource = "auto-review";
    expect((await guards.sanitizeSystemRunParamsForForwarding(input)).ok).toBe(false);
    resolutionSource = "operator";
    consume.mockResolvedValue(false);
    expect((await guards.sanitizeSystemRunParamsForForwarding(input)).ok).toBe(false);
  });

  it("projects only MicroClaw plan extensions and retains the original request", () => {
    const validator = vi.fn(
      (value: { systemRunPlan: Record<string, unknown> }) =>
        !Object.hasOwn(value.systemRunPlan, "unknown"),
    );
    const validate = functions(
      source("execApproval"),
      ["microclawValidateExecApprovalRequestParams"],
      { validateExecApprovalRequestParams: validator },
    ).microclawValidateExecApprovalRequestParams;
    const request = Object.freeze({
      systemRunPlan: Object.freeze({
        argv: ["cmd"],
        executablePath: "C:\\cmd.exe",
        policyFingerprint: "hash",
        unknown: true,
      }),
    });
    expect(validate(request)).toBe(false);
    expect(validator.mock.calls[0][0].systemRunPlan).toEqual({ argv: ["cmd"], unknown: true });
    expect(request.systemRunPlan.executablePath).toBe("C:\\cmd.exe");
  });

  it.each([true, false])(
    "serializes the proof only after current dispatch authorization (%s)",
    async (allowed) => {
      const order: string[] = [];
      const node = { connId: "connection", client: { invalidated: false } };
      const pending = new Map<string, { resolve(value: unknown): void }>();
      let transported: Record<string, unknown> | undefined;
      const prepare = vi.fn((request: Record<string, unknown>) => ({
        payload: {
          id: request.id,
          paramsJSON: JSON.stringify(request.params),
          timeoutMs: request.timeoutMs,
        },
        workTimeoutLimit: 30_000,
      }));
      const invoke = functions(
        source("nodeRegistryPrivate"),
        ["invokeNodeRegistryCore", "nodeInvokeError"],
        {
          performance: { now: () => 1 },
          resolveTimerTimeoutMs: (value: number | undefined, fallback: number) => value ?? fallback,
          isPrivateNodeInvokeCommand: () => false,
          randomUUID: () => "invocation",
          normalizeSystemRunInvokeParams: ({ params }: { params: unknown }) => params,
          prepareNodeInvokeRequest: prepare,
          resolvePendingSystemRunEvent: () => undefined,
          runWithSessionSourceScope: async (_check: unknown, run: () => unknown) => run(),
          awaitWithinDeadline: (run: () => unknown) => run(),
          racePromiseWithAbortSignal: (promise: unknown) => promise,
          ABSOLUTE_DEADLINE_EXPIRED: Symbol("expired"),
        },
      ).invokeNodeRegistryCore;
      const result = await invoke(
        {
          context: {
            getNode: () => node,
            isCommandAllowed: () => true,
            pendingInvokes: pending,
            invokeStreams: {
              armPending: ({
                requestId,
                pending: item,
              }: {
                requestId: string;
                pending: { resolve(value: unknown): void };
              }) => pending.set(requestId, item),
            },
            sendEventToSession: (
              _node: unknown,
              _event: string,
              payload: { id: string; paramsJSON: string; timeoutMs: number },
            ) => {
              order.push("send");
              transported = JSON.parse(payload.paramsJSON);
              expect(payload.timeoutMs).toBe(0);
              pending.get(payload.id)!.resolve({ ok: true });
              return true;
            },
          },
        },
        {
          nodeId: "node",
          command: "system.run",
          params: { command: ["never-executed"] },
          timeoutMs: 0,
          authorizeDispatch: async () => {
            order.push("lease");
            return true;
          },
          isDispatchAuthorized: () => {
            order.push("authority");
            return allowed;
          },
          onDispatchPreparing: (params: Record<string, unknown>) => {
            order.push("proof");
            params.microclawApprovalProof = "fixture-proof";
          },
        },
        false,
      );
      expect(result.ok).toBe(allowed);
      expect(order).toEqual(
        allowed ? ["lease", "authority", "proof", "send"] : ["lease", "authority"],
      );
      if (allowed) expect(transported?.microclawApprovalProof).toBe("fixture-proof");
      else expect(transported).toBeUndefined();
    },
  );
});
