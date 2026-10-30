"use server";

/**
 * Server Actions for the MCP endpoint toggle in the toolbar.
 *
 * The endpoint (/api/mcp) is a route handler that runs in this same process, so
 * "enabling" it is just flipping a persisted flag the route checks — there is
 * no separate server to spawn. See lib/mcp/enabled and app/api/mcp/route.
 *
 * No revalidatePath: nothing server-rendered reads the flag beyond the layout's
 * initial-prop read (the toolbar chip owns its state client-side after that).
 */

import { assertLocalRequest } from "@/app/actions/result";
import { mcpPinnedByEnv, setMcpEnabled } from "@/lib/mcp/enabled";

export async function toggleMcp(enabled: boolean): Promise<boolean> {
  // This action gates the MCP endpoint's exposure, so it takes the same
  // loopback-Host + loopback-Origin gate the endpoint itself enforces.
  await assertLocalRequest("MCP toggle");
  // PAYPAL_EMULATOR_MCP=1 holds the endpoint on whatever is stored, so a
  // write here would change nothing the route reads and would only surface
  // after a restart without the variable. The chip shows the pin instead of
  // a disable button; this answers the state that actually holds.
  if (mcpPinnedByEnv()) return true;
  await setMcpEnabled(enabled);
  return enabled;
}
