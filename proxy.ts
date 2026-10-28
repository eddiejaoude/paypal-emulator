import { NextResponse, type NextRequest } from "next/server";
import { testRoutesEnabled } from "@/lib/e2e-only";
import { LIVE_VERSION_HEADER, liveVersion } from "@/lib/event-bus";
import { isTunnelRequest } from "@/lib/request-origin";

/**
 * Gate for tunnel traffic, and the live version stamp on dashboard renders.
 *
 * The Cloudflare Quick Tunnel forwards the whole app (cloudflared can't scope
 * to a path), and PayPal Emulator has no auth — so without this gate the public tunnel
 * URL would expose every page, Server Action, and API route to the internet,
 * with PayPal Emulator's PayPal credentials behind them.
 *
 * A request is tunnelled when a Cloudflare edge header is present or its Host
 * is not localhost / 127.0.0.1 / [::1], so:
 *   • local requests with no Cloudflare edge header continue to the route; a
 *     local /dashboard request continues with `x-paypal-emulator-live-version` set on
 *     it, every other local request untouched (`continueLocal`, #1067)
 *   • tunnelled requests may ONLY deliver webhooks: POST /api/webhooks/paypal
 *   • every other tunnelled request gets an empty 404
 *
 * No `config.matcher` on purpose: a matcher that skipped any path would
 * re-expose that path through the tunnel. The gate is cheap; run it on
 * everything.
 */

const TUNNEL_ALLOWED_PATH = "/api/webhooks/paypal";

/**
 * The test-only routes (lib/e2e-only.ts): the two throw routes, and the CSP
 * probe that renders a stored payload unescaped (#870). Each page also calls
 * `notFound()` when the gate is off, but that is no longer enough for the one
 * under /dashboard: app/dashboard/loading.tsx puts a Suspense boundary above
 * it, so Next has already flushed the streamed shell — and its 200 — by the
 * time the page runs, and the route answers 200 with not-found UI instead of
 * 404. Whether a route exists has to be decided before rendering starts, so
 * it is decided here, with the same empty 404 the host gate below uses.
 */
const TEST_ONLY_PATHS: Record<string, true> = {
  "/paypal-emulator-throw": true,
  "/dashboard/paypal-emulator-throw": true,
  "/paypal-emulator-csp-probe": true,
};

/**
 * Local traffic continues to the route. A dashboard render also carries the
 * live version as it stands BEFORE anything renders (#1067): layouts and
 * pages render in parallel, so the layout cannot read it first itself, and a
 * version read after a page's own reads would hide a change that landed
 * between them. The layout hands it to the header's stream, which compares.
 * `set` replaces any copy the browser sent, so the value is always ours.
 */
function continueLocal(request: NextRequest): NextResponse {
  const { pathname } = request.nextUrl;
  if (pathname !== "/dashboard" && !pathname.startsWith("/dashboard/")) {
    return NextResponse.next();
  }
  const headers = new Headers(request.headers);
  headers.set(LIVE_VERSION_HEADER, liveVersion());
  return NextResponse.next({ request: { headers } });
}

export function proxy(request: NextRequest): NextResponse {
  if (TEST_ONLY_PATHS[request.nextUrl.pathname] && !testRoutesEnabled()) {
    return new NextResponse(null, { status: 404 });
  }

  if (!isTunnelRequest(request.headers)) return continueLocal(request);

  if (
    request.nextUrl.pathname === TUNNEL_ALLOWED_PATH &&
    request.method === "POST"
  ) {
    return NextResponse.next();
  }

  return new NextResponse(null, { status: 404 });
}
