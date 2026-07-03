import { NextResponse, type NextRequest } from "next/server";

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
 */

const TUNNEL_ALLOWED_PATH = "/api/webhooks/paypal";

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

function isLocalHost(hostHeader: string): boolean {
  try {
    // URL parsing strips the port and normalises IPv6 brackets safely —
    // a plain startsWith("localhost") would also match "localhost.evil.com".
    return LOCAL_HOSTNAMES.has(new URL(`http://${hostHeader}`).hostname);
  } catch {
    return false;
  }
}

export function proxy(request: NextRequest): NextResponse {
  const host = request.headers.get("host") ?? "";
  if (isLocalHost(host)) return NextResponse.next();

  if (
    request.nextUrl.pathname === TUNNEL_ALLOWED_PATH &&
    request.method === "POST"
  ) {
    return NextResponse.next();
  }

  return new NextResponse(null, { status: 404 });
}
