/**
 * GET /api/paypal-emulator/wiring
 *
 * The startup wiring block as JSON (#1258): the proxy base, emulator base,
 * API target, forward target and MCP flag `readStartupWiring()` reads for the
 * printed block (#1025), plus `dashboardUrl` and `mcpUrl` from the same
 * helper the block uses, plus the documented emulator credential pair while
 * the target is the emulator. A script or an agent reads it instead of
 * scraping the terminal, and gets it on CI too: suppression is a property of
 * the printed block, not of the values.
 *
 * Never a stored sandbox credential, and no PayPal call. Read-only, so the
 * Host gate alone (`forbiddenTunnel`); see the control route convention in
 * app/api/paypal-emulator/reset/route.ts.
 */

import { NextResponse } from "next/server";
import { forbiddenTunnel } from "@/lib/request-origin";
import { readStartupWiring, wiringJson } from "@/lib/startup-wiring";

export const runtime = "nodejs";

export async function GET(req: Request): Promise<Response> {
  const forbidden = forbiddenTunnel(req, "wiring endpoint");
  if (forbidden) return forbidden;
  return NextResponse.json(wiringJson(await readStartupWiring()));
}
