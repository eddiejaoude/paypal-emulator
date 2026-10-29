/**
 * GET /api/sdk-shim/v6/<revision>/approval?token=<id>: whether the buyer
 * approved the order, subscription or setup token that PayPal Emulator's v6 SDK
 * shim opened its checkout popup for (#620). lib/sdk-shim/approval.ts decides.
 *
 * This is the one PayPal Emulator endpoint a developer's page fetches, and that page
 * is another origin (its own port), so it is the one route that answers with
 * CORS headers. Kept narrow on purpose:
 *
 *   - a loopback Origin is echoed back, never `*`, with `Vary: Origin`;
 *   - any other Origin gets the 403 every gated surface sends
 *     (lib/request-origin.ts), so a page off this machine can neither read
 *     nor probe it;
 *   - a Host that is neither loopback nor in PAYPAL_EMULATOR_TRUSTED_HOSTS, or a Cloudflare edge header, gets the Host gate's
 *     403, here and not only in proxy.ts (#944);
 *   - GET only, no credentials, and it changes nothing.
 *
 * The emulator keeps its deliberately CORS-free OPTIONS
 * (app/api/mock/[...path]/route.ts): the shim never calls it from the page.
 */

import { NextResponse } from "next/server";
import { jsonError } from "@/lib/api-error";
import { isOffline } from "@/lib/env";
import { forbiddenLocalControl, isLocalOrigin } from "@/lib/request-origin";
import { readShimApproval } from "@/lib/sdk-shim/approval";
import {
  SDK_SHIM_APPROVAL_PATH,
  SDK_SHIM_HEADER,
  SDK_SHIM_ID,
  SDK_SHIM_REVISION,
} from "@/lib/sdk-shim/protocol";

export const runtime = "nodejs";

type Ctx = { params: Promise<{ revision: string }> };

const SURFACE = "SDK shim approval endpoint";

/** Sent on every answer, refusals included, so the shim can read why. */
function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("origin");
  return {
    Vary: "Origin",
    "Cache-Control": "no-store",
    [SDK_SHIM_HEADER]: SDK_SHIM_ID,
    ...(origin && isLocalOrigin(origin)
      ? { "Access-Control-Allow-Origin": origin }
      : {}),
  };
}

export async function GET(req: Request, ctx: Ctx): Promise<Response> {
  const forbidden = forbiddenLocalControl(req, SURFACE);
  if (forbidden) return forbidden;
  const headers = corsHeaders(req);

  const { revision } = await ctx.params;
  if (revision !== SDK_SHIM_REVISION) {
    return jsonError(
      404,
      "PAYPAL_EMULATOR_SDK_SHIM_REVISION",
      `PayPal Emulator serves its v6 SDK shim at revision ${SDK_SHIM_REVISION} only ` +
        `(${SDK_SHIM_APPROVAL_PATH}). Reload the page so it loads the current shim.`,
      undefined,
      { headers },
    );
  }

  const token = new URL(req.url).searchParams.get("token")?.trim() ?? "";
  if (!token) {
    return jsonError(
      400,
      "PAYPAL_EMULATOR_MISSING_TOKEN",
      "Name the token: ?token=<order, subscription or setup token id>.",
      undefined,
      { headers },
    );
  }

  if (!(await isOffline())) {
    return jsonError(
      409,
      "PAYPAL_EMULATOR_LOCAL_EMULATOR_DISABLED",
      "PayPal Emulator is showing real PayPal data, so its offline checkout is off " +
        "and nothing was approved here. Load PayPal's SDK from " +
        "https://www.sandbox.paypal.com/web-sdk/v6/core while you test " +
        "against the sandbox.",
      undefined,
      { headers },
    );
  }

  try {
    const approval = await readShimApproval(token);
    if (!approval) {
      return jsonError(
        404,
        "PAYPAL_EMULATOR_TOKEN_NOT_FOUND",
        `PayPal Emulator holds no order, subscription or setup token ${token}. It ` +
          "may have been removed by a data reset: create it again.",
        undefined,
        { headers },
      );
    }
    return NextResponse.json(approval, { headers });
  } catch (err) {
    return jsonError(
      500,
      "PAYPAL_EMULATOR_STORE_UNAVAILABLE",
      `PayPal Emulator could not read ${token}: ${
        err instanceof Error ? err.message : "unknown error"
      }. Check that PayPal Emulator's data directory is readable, then try again.`,
      undefined,
      { headers },
    );
  }
}

/**
 * The shim's own request is a simple GET and needs no preflight. A preflight
 * still gets a real answer, GET from a loopback origin with no extra request
 * headers, rather than Next's default 204 that allows nothing cross-origin.
 */
export function OPTIONS(req: Request): Response {
  const forbidden = forbiddenLocalControl(req, SURFACE);
  if (forbidden) return forbidden;
  return new Response(null, {
    status: 204,
    headers: {
      ...corsHeaders(req),
      "Access-Control-Allow-Methods": "GET",
      "Access-Control-Max-Age": "600",
    },
  });
}
