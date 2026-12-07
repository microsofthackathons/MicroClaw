import { evaluateCloudModelLifecycle } from "../../../runtime/cloud-model-verifier.mjs";
import { runVerifierIfMain } from "../../../runtime/verify.mjs";
export const evaluate = evaluateCloudModelLifecycle;
await runVerifierIfMain(evaluate, import.meta.url);
