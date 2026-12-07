import { evaluateWebSearchLifecycle } from "../../../runtime/web-search-verifier.mjs";
import { runVerifierIfMain } from "../../../runtime/verify.mjs";
export const evaluate = evaluateWebSearchLifecycle;
await runVerifierIfMain(evaluate, import.meta.url);
