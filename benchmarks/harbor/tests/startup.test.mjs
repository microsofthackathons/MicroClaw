import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { startupFailed, waitForDesktopWindow } from "../runtime/desktop.mjs";

test("desktop readiness skips a splash with an application bridge until real controls are visible", async () => {
  const evaluateWindow = (visible) => async (fn) =>
    runInNewContext(`(${fn.toString()})()`, {
      window: { openclaw: { todos: {} } },
      document: { querySelector: () => (visible ? { getClientRects: () => [{}] } : null) },
    });
  const splash = { isClosed: () => false, evaluate: evaluateWindow(false) };
  const main = {
    isClosed: () => false,
    evaluate: evaluateWindow(true),
    setDefaultTimeout: () => {},
  };
  const captures = [];
  assert.equal(
    await waitForDesktopWindow(
      { firstWindow: async () => splash, windows: () => [splash, main] },
      async (page, name) => captures.push({ page, name }),
      1000,
    ),
    main,
  );
  assert.equal(captures[0].page, splash);
});

test("startup failure is detected without waiting for a window that never loads", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "harbor-startup-"));
  try {
    const log = path.join(root, "lifecycle.jsonl");
    await fs.writeFile(
      log,
      JSON.stringify({ event: "startup-runtime-phase", phase: "archive-extract" }) + "\n",
    );
    assert.equal(await startupFailed(log), false);
    await fs.appendFile(
      log,
      JSON.stringify({
        event: "gateway-security-stop-requested",
        reason: "Automatic readiness failed: synthetic multi-agent CWD probe rejection",
      }) + "\n",
    );
    assert.equal(await startupFailed(log), true);
    await fs.appendFile(log, JSON.stringify({ event: "startup-outcome", status: "ready" }) + "\n");
    assert.equal(await startupFailed(log), false);
    await fs.appendFile(
      log,
      JSON.stringify({ event: "startup-outcome", status: "failed" }) + '\n{"partial":',
    );
    assert.equal(await startupFailed(log), true);
    await assert.rejects(
      waitForDesktopWindow(
        { firstWindow: () => new Promise(() => {}), windows: () => [] },
        async () => {},
        1000,
        () => startupFailed(log),
      ),
      /DESKTOP_STARTUP_FAILED/,
    );
  } finally {
    const resolved = await fs.realpath(root);
    assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith("harbor-startup-"));
    await fs.rm(resolved, { recursive: true, force: true });
  }
});
