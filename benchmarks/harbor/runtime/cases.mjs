import lifecycle from "../tasks/goals-chat-lifecycle/case.mjs";
import isolation from "../tasks/goals-agent-isolation/case.mjs";
import localModelLifecycle from "../tasks/local-model-ui-lifecycle/case.mjs";
import qwenModelLifecycle from "../tasks/qwen-model-ui-lifecycle/case.mjs";
import minimaxModelLifecycle from "../tasks/minimax-model-ui-lifecycle/case.mjs";
import webSearchParallelLifecycle from "../tasks/web-search-parallel-ui-lifecycle/case.mjs";
import webSearchBraveLifecycle from "../tasks/web-search-brave-ui-lifecycle/case.mjs";
import webSearchTavilyLifecycle from "../tasks/web-search-tavily-ui-lifecycle/case.mjs";
import settingsUiSmoke from "../tasks/settings-ui-smoke/case.mjs";
export const defaultTask = lifecycle.id;
export const cases = Object.freeze({
  [lifecycle.id]: lifecycle,
  [isolation.id]: isolation,
  [localModelLifecycle.id]: localModelLifecycle,
  [qwenModelLifecycle.id]: qwenModelLifecycle,
  [minimaxModelLifecycle.id]: minimaxModelLifecycle,
  [webSearchParallelLifecycle.id]: webSearchParallelLifecycle,
  [webSearchBraveLifecycle.id]: webSearchBraveLifecycle,
  [webSearchTavilyLifecycle.id]: webSearchTavilyLifecycle,
  [settingsUiSmoke.id]: settingsUiSmoke,
});
export function getCase(id = defaultTask) {
  if (!Object.hasOwn(cases, id)) throw new Error("Unknown Harbor task");
  return cases[id];
}
