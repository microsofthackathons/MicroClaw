import { evaluateSettingsUiSmoke } from "../../../runtime/settings-smoke-verifier.mjs";
import { runVerifierIfMain } from "../../../runtime/verify.mjs";
export const evaluate = evaluateSettingsUiSmoke;
await runVerifierIfMain(evaluate, import.meta.url);
