import "server-only";

import { getConfig, setConfig } from "@/lib/state-store";

/**
 * Whether the MCP endpoint (/api/mcp) is exposed.
 *
 * Off by default and persisted in the shared state file, so the endpoint is
 * inert until the developer flips it on from the toolbar. The tools can drive
 * real sandbox state — money moves in a sandbox account, subscriptions
 * activate — so "opt-in" is the safe default.
 *
 * PAYPAL_EMULATOR_MCP=1 is the other way to opt in (#1185): an agent that
 * started PayPal Emulator from a terminal has no toolbar to click. The pin
 * only answers "enabled?"; the route's Host, Origin and protocol-version
 * gates run exactly as they do for the toolbar's flag.
 */
const KEY = "mcp_enabled";

/**
 * MCP is pinned on by the environment. Exactly "1", like
 * `pinnedOfflineByEnv()` (lib/env-flags.ts): `true`, `yes` or `0` are not a
 * yes, so a value written to mean "off" can never turn the endpoint on.
 *
 * Read at call time (the `env-lazy` check in scripts/check-docs.mjs), and
 * never written to state.json: unset the variable and restart, and the
 * endpoint follows whatever the toolbar last stored.
 */
export function mcpPinnedByEnv(): boolean {
  return process.env.PAYPAL_EMULATOR_MCP === "1";
}

export async function isMcpEnabled(): Promise<boolean> {
  if (mcpPinnedByEnv()) return true;
  return (await getConfig(KEY, "false")) === "true";
}

export async function setMcpEnabled(enabled: boolean): Promise<void> {
  await setConfig(KEY, enabled ? "true" : "false");
}
