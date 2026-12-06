import { evaluateLocalModelLifecycle } from "../../../runtime/local-model-verifier.mjs";
import { runVerifierIfMain } from "../../../runtime/verify.mjs";
export const evaluate = evaluateLocalModelLifecycle;
await runVerifierIfMain(evaluate, import.meta.url);
