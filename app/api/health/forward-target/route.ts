import { NextResponse } from "next/server";
import { checkForwardTarget } from "@/lib/forward-target";
import type { ForwardTargetHealth } from "@/lib/forward-target";

/**
 * Whether STUDIO_FORWARD_URL is configured and the server at that address is
 * responding.
 *
 * The configuration half is server-rendered into the header by the dashboard
 * layout (lib/forward-target.ts), so this endpoint exists for the one field
 * that needs the network: `reachable`. The header's AppIndicator calls it on
 * mount only when there is a target to dial, and every 30s after that.
 */
export async function GET(): Promise<NextResponse<ForwardTargetHealth>> {
  return NextResponse.json(await checkForwardTarget());
}
