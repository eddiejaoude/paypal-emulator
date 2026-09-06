import "server-only";

import { getConfig, setConfig } from "@/lib/state-store";

/**
 * Whether the MCP endpoint (/api/mcp) is exposed.
 *
 * Off by default and persisted in the shared state file, so the endpoint is
 * inert until the developer flips it on from the toolbar. The tools can drive
 * real sandbox state — money moves in a sandbox account, subscriptions
 * activate — so "opt-in" is the safe default.
 */
const KEY = "mcp_enabled";

export async function isMcpEnabled(): Promise<boolean> {
  return (await getConfig(KEY, "false")) === "true";
}

export async function setMcpEnabled(enabled: boolean): Promise<void> {
  await setConfig(KEY, enabled ? "true" : "false");
}
