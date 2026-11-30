import { evaluateGoals } from "../../../runtime/goals-verifier.mjs";
import { runVerifierIfMain } from "../../../runtime/verify.mjs";
export const evaluate = evaluateGoals;
await runVerifierIfMain(evaluate, import.meta.url);
