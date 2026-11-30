import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { finalizeVisualReport } from "./visual-evidence.mjs";

export async function runVerifierIfMain(evaluate, moduleUrl) {
  if (!process.argv[1] || pathToFileURL(path.resolve(process.argv[1])).href !== moduleUrl) return;
  const output = process.env.MICROCLAW_BENCH_REWARD;
  if (!output) throw new Error("Missing verifier directory");
  let result;
  try {
    const expected = JSON.parse(await fs.readFile(new URL("expected.json", moduleUrl), "utf8"));
    const evidence = JSON.parse(await fs.readFile(process.env.MICROCLAW_BENCH_EVIDENCE, "utf8"));
    result = evaluate(evidence, expected);
  } catch {
    result = { status: "FAIL", reward: 0, reason: "MISSING_OR_INVALID_EVIDENCE" };
  }
  await fs.mkdir(output, { recursive: true });
  await fs.writeFile(path.join(output, "result.json"), JSON.stringify(result, null, 2));
  await fs.writeFile(path.join(output, "reward.txt"), String(result.reward));
  await finalizeVisualReport(
    path.dirname(process.env.MICROCLAW_BENCH_EVIDENCE),
    result,
    process.env.MICROCLAW_BENCH_REPORT_DIR,
  );
  process.stdout.write(result.status + "\n");
}
