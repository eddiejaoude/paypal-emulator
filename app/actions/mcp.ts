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

import { headers } from "next/headers";
import { setMcpEnabled } from "@/lib/mcp/enabled";
import { isLocalHostHeader } from "@/lib/request-origin";

export async function toggleMcp(enabled: boolean): Promise<boolean> {
  // Next's built-in Server Action CSRF check compares Origin to Host — a
  // comparison DNS rebinding defeats (the attacker page controls both). This
  // action gates the MCP endpoint's exposure, so require a loopback Host
  // outright, the same fixed allowlist the endpoint itself enforces.
  const host = (await headers()).get("host");
  if (!host || !isLocalHostHeader(host)) {
    throw new Error(
      "The MCP toggle only accepts requests addressed to localhost.",
    );
  }
  await setMcpEnabled(enabled);
  return enabled;
}
