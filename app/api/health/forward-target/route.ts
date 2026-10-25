import { NextResponse } from "next/server";
import {
  checkForwardTarget,
  type ForwardTargetHealth,
} from "@/lib/forward-target";
import { forbiddenTunnel } from "@/lib/request-origin";

/**
 * Whether a forward target is configured (in Settings, or by
 * PAYPAL_EMULATOR_FORWARD_URL) and the server at that address is responding.
 *
 * The configuration half is server-rendered into the header by the dashboard
 * layout (lib/forward-target.ts), so this endpoint exists for the one field
 * that needs the network: `reachable`. The header's AppIndicator calls it on
 * mount only when there is a target to dial, and every 30s after that.
 */
export async function GET(req: Request): Promise<Response> {
  const forbidden = forbiddenTunnel(req, "forward target check");
  if (forbidden) return forbidden;

  return NextResponse.json<ForwardTargetHealth>(await checkForwardTarget());
}
