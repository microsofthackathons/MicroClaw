import { getWeixinNativeState } from "./native-state.js";

/** OpenClaw owns authorization persistence and migration; there is no JSON fallback. */
export async function readFrameworkAllowFromList(accountId: string): Promise<string[]> {
  const entries = await getWeixinNativeState().readAllowFrom(accountId);
  return [...new Set(entries.filter((entry) => typeof entry === "string" && entry.trim()))];
}
