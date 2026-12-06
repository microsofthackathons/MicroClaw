import type { LocalModelFileStatus } from "./local-model-types";
import sources from "./local-model-sources.json";

export const LOCAL_MODEL_SELECTION_PROMPT = "MicroClaw: select the exact local model";
export const LOCAL_MODEL_DOWNLOAD_PROMPT = "MicroClaw: confirm the exact local model download";
export const LOCAL_MODEL_PRESETS = sources.models;

export interface LocalModelCatalogEntry {
  modelRef: string;
  name: string;
  downloadBytes: number;
  preferred: boolean;
  configured: boolean;
  fileStatus: LocalModelFileStatus | "not-downloaded";
}

export function isManagedLocalModel(modelRef: string): boolean {
  return LOCAL_MODEL_PRESETS.some((model) => model.modelRef === modelRef);
}

/**
 * Local llama.cpp models share a single local inference slot and can take tens of
 * seconds on CPU, so firing a background LLM title-summary turn after every reply
 * routinely times out and blocks follow-up user turns and model settings changes.
 */
export function shouldSkipSessionTitleGeneration(modelRef: string | undefined): boolean {
  return typeof modelRef === "string" && modelRef.startsWith("llama-cpp/");
}
