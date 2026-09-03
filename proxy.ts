import { NextResponse, type NextRequest } from "next/server";
import { testRoutesEnabled } from "@/lib/e2e-only";
import { isLocalHostHeader } from "@/lib/request-origin";

/**
 * Host gate for tunnel traffic.
 *
 * The Cloudflare Quick Tunnel forwards the whole app (cloudflared can't scope
 * to a path), and Studio has no auth — so without this gate the public tunnel
 * URL would expose every page, Server Action, and API route to the internet,
 * with Studio's PayPal credentials behind them.
 *
 * cloudflared preserves the original Host header (xxx.trycloudflare.com), so:
 *   • local requests (localhost / 127.0.0.1 / [::1]) pass through untouched
 *   • anything else may ONLY deliver webhooks: POST /api/webhooks/paypal
 *   • every other tunnelled request gets an empty 404
 *
 * No `config.matcher` on purpose: a matcher that skipped any path would
 * re-expose that path through the tunnel. The gate is cheap; run it on
 * everything.
 */

const TUNNEL_ALLOWED_PATH = "/api/webhooks/paypal";

/**
 * The test-only throw routes (lib/e2e-only.ts). Each page also calls
 * `notFound()` when the gate is off, but that is no longer enough for the one
 * under /dashboard: app/dashboard/loading.tsx puts a Suspense boundary above
 * it, so Next has already flushed the streamed shell — and its 200 — by the
 * time the page runs, and the route answers 200 with not-found UI instead of
 * 404. Whether a route exists has to be decided before rendering starts, so
 * it is decided here, with the same empty 404 the host gate below uses.
 */
const TEST_ONLY_PATHS: Record<string, true> = {
  "/studio-throw": true,
  "/dashboard/studio-throw": true,
};

export function proxy(request: NextRequest): NextResponse {
  if (TEST_ONLY_PATHS[request.nextUrl.pathname] && !testRoutesEnabled()) {
    return new NextResponse(null, { status: 404 });
  }

  const host = request.headers.get("host") ?? "";
  if (isLocalHostHeader(host)) return NextResponse.next();

  if (
    request.nextUrl.pathname === TUNNEL_ALLOWED_PATH &&
    request.method === "POST"
  ) {
    return NextResponse.next();
  }

  return new NextResponse(null, { status: 404 });
}
