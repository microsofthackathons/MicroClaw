import lifecycle from "../tasks/goals-chat-lifecycle/case.mjs";
import isolation from "../tasks/goals-agent-isolation/case.mjs";
import localModelLifecycle from "../tasks/local-model-ui-lifecycle/case.mjs";
import qwenModelLifecycle from "../tasks/qwen-model-ui-lifecycle/case.mjs";
import minimaxModelLifecycle from "../tasks/minimax-model-ui-lifecycle/case.mjs";
export const defaultTask = lifecycle.id;
export const cases = Object.freeze({
  [lifecycle.id]: lifecycle,
  [isolation.id]: isolation,
  [localModelLifecycle.id]: localModelLifecycle,
  [qwenModelLifecycle.id]: qwenModelLifecycle,
  [minimaxModelLifecycle.id]: minimaxModelLifecycle,
});
export function getCase(id = defaultTask) {
  if (!Object.hasOwn(cases, id)) throw new Error("Unknown Harbor task");
  return cases[id];
}
