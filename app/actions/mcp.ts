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
import { setMcpEnabled } from "@/lib/mcp/enabled";

export async function toggleMcp(enabled: boolean): Promise<boolean> {
  // This action gates the MCP endpoint's exposure, so it takes the same
  // loopback-Host + loopback-Origin gate the endpoint itself enforces.
  await assertLocalRequest("MCP toggle");
  await setMcpEnabled(enabled);
  return enabled;
}
