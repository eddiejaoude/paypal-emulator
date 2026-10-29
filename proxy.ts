import { NextResponse, type NextRequest } from "next/server";
import { testRoutesEnabled } from "@/lib/e2e-only";
import { LIVE_VERSION_HEADER, liveVersion } from "@/lib/event-bus";
import {
  hostHeaderParts,
  isCloudflareEdgeRequest,
  isTunnelRequest,
  nonLoopbackHostMessage,
} from "@/lib/request-origin";

/**
 * Gate for tunnel traffic, the live version stamp on dashboard renders, and
 * the browser policy every response carries.
 *
 * The Cloudflare Quick Tunnel forwards the whole app (cloudflared can't scope
 * to a path), and PayPal Emulator has no auth — so without this gate the public tunnel
 * URL would expose every page, Server Action, and API route to the internet,
 * with PayPal Emulator's PayPal credentials behind them.
 *
 * A request is tunnelled when a Cloudflare edge header is present or its Host
 * is neither localhost / 127.0.0.1 / [::1] nor a host the developer listed in
 * PAYPAL_EMULATOR_TRUSTED_HOSTS (#1186), so there are three answers:
 *   • local or trusted requests with no Cloudflare edge header continue to
 *     the route, carrying this request's Content Security Policy so Next can
 *     nonce its own scripts; a local /dashboard request also carries
 *     `x-paypal-emulator-live-version` (`continueLocal`, #1067)
 *   • tunnelled requests may ONLY deliver webhooks: POST /api/webhooks/paypal.
 *     Anything else that came through Cloudflare (an edge header, or a
 *     trycloudflare.com Host), or that names no parseable Host, gets an empty
 *     404 that tells the internet nothing
 *   • any other Host (an Android emulator's 10.0.2.2, a phone, a container
 *     name) gets a JSON 403 `PAYPAL_EMULATOR_FORBIDDEN_HOST` saying why and
 *     how to reach PayPal Emulator instead (#1221). It reveals that PayPal
 *     Emulator answers on this port, which the empty 404 did not; it carries
 *     no data and allows nothing more
 *
 * No `config.matcher` on purpose: a matcher that skipped any path would
 * re-expose that path through the tunnel, and would ship that path without
 * the browser policy. The gate is cheap; run it on everything.
 */

const TUNNEL_ALLOWED_PATH = "/api/webhooks/paypal";

/**
 * The test-only routes (lib/e2e-only.ts): the two throw routes, and the CSP
 * probe that renders a stored payload unescaped (#870). Each page also calls
 * `notFound()` when the gate is off. That was not enough for the one under
 * /dashboard while a dashboard-wide `loading.tsx` put a Suspense boundary
 * above it: Next had already flushed the streamed shell, and its 200, by the
 * time the page ran. That boundary is gone (#1200) and a /dashboard
 * `notFound()` answers 404 again, but the gate stays here: whether a route
 * exists is decided before rendering starts, so a loader added above it
 * later cannot turn it back into a 200, and it is the same empty 404 the
 * host gate below uses.
 */
const TEST_ONLY_PATHS: Record<string, true> = {
  "/paypal-emulator-throw": true,
  "/dashboard/paypal-emulator-throw": true,
  "/paypal-emulator-csp-probe": true,
};

/**
 * Where the browser posts what the policy refused, so a violation shows in
 * the terminal running PayPal Emulator (app/api/paypal-emulator/csp-report).
 */
const CSP_REPORT_PATH = "/api/paypal-emulator/csp-report";

/**
 * Enforced. It ran report-only first (house rule), and across the CSP,
 * landing, docs, webhooks, explorer and payload-tools specs the only reports
 * were the ones the hostile probe payload produced (#870).
 */
const CSP_HEADER = "Content-Security-Policy";

/**
 * The rest of the browser policy, beside the CSP so all of it lives in one
 * place (house rule) and reaches every response this proxy sees, which
 * without a matcher is every response, `_next/static` included.
 *
 *   X-Content-Type-Options  webhook bodies and fixture downloads are served
 *                           as text/JSON; never let a browser sniff one into
 *                           something executable.
 *   Referrer-Policy         PayPal Emulator's URLs carry event and order ids.
 *                           Nothing off-origin needs to know which one the
 *                           developer was looking at.
 *   Permissions-Policy      denies the powerful features PayPal Emulator
 *                           never uses, so a payload cannot ask for them
 *                           either. Nothing in the app calls the camera,
 *                           microphone, geolocation, Payment Request or
 *                           WebUSB APIs.
 */
const BROWSER_POLICY_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["X-Content-Type-Options", "nosniff"],
  ["Referrer-Policy", "no-referrer"],
  [
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  ],
];

/**
 * PayPal Emulator renders internet-supplied strings (webhook bodies, and the
 * headers a delivery arrived with) on an unauthenticated loopback origin
 * that can reveal a stored sandbox secret. React escapes them; this policy
 * is the backstop that keeps a stored payload from ever executing if a
 * rendering path regresses (#870, e2e/csp.spec.ts).
 *
 *   script-src   only scripts carrying this response's nonce, and whatever
 *                they load ('strict-dynamic'): Next nonces its own inline
 *                flight payload and chunks, and an injected script cannot
 *                know the nonce. 'unsafe-eval' only under `next dev`, where
 *                React rebuilds server error stacks with eval; `next build`
 *                ships neither it nor 'unsafe-inline'. (Next's CSP guide,
 *                node_modules/next/dist/docs/01-app/02-guides/
 *                content-security-policy.md, "Adding a nonce with Proxy".)
 *   style-src    'unsafe-inline' stays: React's inline `style` props and the
 *                flow diagram's element styles are attributes, which a nonce
 *                cannot cover. A style cannot run script.
 *   img-src      data: and blob: cover inline SVG data URIs and the payload
 *                drawer's client-side fixture downloads.
 *   connect-src  'self' is sufficient: the SSE stream, server actions and
 *                the emulator are all same-origin, and dev HMR's websocket
 *                counts as 'self' too.
 *   object-src   'none': no plugin content, ever.
 *   frame-ancestors 'none': nothing legitimately embeds a local dev tool.
 *   report-uri   rather than report-to: the Reporting API batches reports
 *                for up to a minute, and every engine still honors it.
 *
 * No `upgrade-insecure-requests`: PayPal Emulator is served over plain http on
 * loopback, so there is nothing to upgrade to.
 */
function contentSecurityPolicy(nonce: string): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${
      process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : ""
    }`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    `report-uri ${CSP_REPORT_PATH}`,
  ].join("; ");
}

/**
 * Local traffic continues to the route, carrying the policy: Next reads the
 * nonce from the REQUEST's policy header
 * (next/dist/server/route-modules/app-page/parse-request-headers.js) and
 * app-render stamps it on every script it writes, so the response header
 * alone would leave Next's own scripts refused. Next falls back to a
 * `Content-Security-Policy-Report-Only` request header when there is no
 * enforced one; because this always sets the enforced one, a report-only
 * header a browser sends is never consulted.
 *
 * A dashboard render also carries the live version as it stands BEFORE
 * anything renders (#1067): layouts and pages render in parallel, so the
 * layout cannot read it first itself, and a version read after a page's own
 * reads would hide a change that landed between them. The layout hands it to
 * the header's stream, which compares. `set` replaces any copy the browser
 * sent, so both values are always ours.
 */
function continueLocal(request: NextRequest, policy: string): NextResponse {
  const headers = new Headers(request.headers);
  headers.set(CSP_HEADER, policy);
  const { pathname } = request.nextUrl;
  if (pathname === "/dashboard" || pathname.startsWith("/dashboard/")) {
    headers.set(LIVE_VERSION_HEADER, liveVersion());
  }
  return NextResponse.next({ request: { headers } });
}

/** Every response leaves with the policy, whichever branch produced it. */
function withBrowserPolicy(
  response: NextResponse,
  policy: string,
): NextResponse {
  response.headers.set(CSP_HEADER, policy);
  for (const [name, value] of BROWSER_POLICY_HEADERS) {
    response.headers.set(name, value);
  }
  return response;
}

export function proxy(request: NextRequest): NextResponse {
  // A fresh nonce per request, as Next's CSP guide generates it: one an
  // attacker read off an earlier response is worthless on the next.
  const policy = contentSecurityPolicy(
    Buffer.from(crypto.randomUUID()).toString("base64"),
  );
  return withBrowserPolicy(route(request, policy), policy);
}

function route(request: NextRequest, policy: string): NextResponse {
  if (TEST_ONLY_PATHS[request.nextUrl.pathname] && !testRoutesEnabled()) {
    return new NextResponse(null, { status: 404 });
  }

  if (!isTunnelRequest(request.headers)) return continueLocal(request, policy);

  if (
    request.nextUrl.pathname === TUNNEL_ALLOWED_PATH &&
    request.method === "POST"
  ) {
    return NextResponse.next();
  }

  if (isCloudflareEdgeRequest(request.headers)) {
    return new NextResponse(null, { status: 404 });
  }

  const host = hostHeaderParts(request.headers.get("host"));
  if (!host) return new NextResponse(null, { status: 404 });

  return NextResponse.json(
    {
      name: "PAYPAL_EMULATOR_FORBIDDEN_HOST",
      message: nonLoopbackHostMessage(host.hostname, host.port),
    },
    { status: 403 },
  );
}
