/**
 * Request-origin helper shared by the proxy tunnel gate and the webhook route.
 *
 * Tunnel traffic is identified by Cloudflare edge headers or a non-loopback
 * Host. Option 1 from #524 is sufficient on its own: edge headers fail closed
 * even when a tunnel request carries a spoofed loopback Host, so also setting
 * cloudflared's `--http-host-header` would duplicate the boundary while adding
 * another launch option that could drift. No "server-only" import: proxy.ts
 * also uses this and is bundled outside the React server graph.
 */

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** True when the Host header names this machine (localhost / loopback). */
export function isLocalHostHeader(hostHeader: string): boolean {
  try {
    // URL parsing strips the port and normalises IPv6 brackets safely —
    // a plain startsWith("localhost") would also match "localhost.evil.com".
    return LOCAL_HOSTNAMES.has(new URL(`http://${hostHeader}`).hostname);
  } catch {
    return false;
  }
}

export function isTunnelRequest(
  headers: Pick<Headers, "get" | "has">,
): boolean {
  return (
    headers.has("cf-ray") ||
    headers.has("cf-connecting-ip") ||
    !isLocalHostHeader(headers.get("host") ?? "")
  );
}

/**
 * True when an `Origin` header names a loopback host (any port).
 *
 * The allowlist is fixed, NOT derived from the request's Host header — that
 * makes it resistant to DNS-rebinding, where an attacker page controls both
 * Origin and Host and a "do they match?" check would pass.
 */
export function isLocalOrigin(originHeader: string): boolean {
  try {
    return LOCAL_HOSTNAMES.has(new URL(originHeader).hostname);
  } catch {
    return false;
  }
}

/**
 * Decide whether to reject a request as cross-origin. A browser attaches an
 * `Origin` header to cross-origin requests, so a non-loopback Origin is a
 * drive-by page (or LAN neighbour). Real API clients (the catalog CLI, curl,
 * MCP clients, PayPal SDKs, PayPal's own webhook sender) send no Origin and
 * pass — safe because PayPal Emulator binds loopback (`-H 127.0.0.1`).
 *
 * This is the guard on every unauthenticated POST surface: the emulator, the
 * recording proxy, the webhook route, and the catalog and MCP control
 * endpoints. It is what stops a page the developer visits from driving PayPal Emulator
 * with a "simple" cross-origin POST — CORS gates whether that page may READ
 * the response, never whether it may send the request.
 */
export function isCrossOriginBlocked(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return false;
  return !isLocalOrigin(origin);
}

/**
 * The 403 every Origin-gated surface returns, or null when the request may
 * proceed. `surface` names the endpoint in the message ("emulator", "API
 * proxy", "webhook route").
 *
 * A plain `Response`, not a `NextResponse`: this module is also imported by
 * proxy.ts, which is bundled outside the React server graph, and a route
 * handler may return either.
 *
 * One body shape for all of them — `{ name: "PAYPAL_EMULATOR_FORBIDDEN_ORIGIN",
 * message }` — so the docs, the e2e specs and anyone reading a refusal key on
 * a single name. Since #182 that is the shape EVERY endpoint under app/api
 * answers a refusal with (lib/api-error.ts), gates and handlers alike, so a
 * caller has one thing to parse.
 */
export function forbiddenOrigin(
  req: Request,
  surface: string,
): Response | null {
  if (!isCrossOriginBlocked(req)) return null;
  return Response.json(
    {
      name: "PAYPAL_EMULATOR_FORBIDDEN_ORIGIN",
      message:
        `Cross-origin requests to the ${surface} are not allowed. Its ` +
        "legitimate senders (server-side integrations and PayPal's own " +
        "delivery agent) send no Origin header.",
    },
    { status: 403 },
  );
}

/**
 * The Host half of the local gates: a 403 `Response` when the request did not
 * come from this machine, or null when it may proceed.
 *
 * This is the gate a READ-ONLY route handler runs as its first statement
 * (the GETs under app/api/paypal-emulator, the forward-target probe). proxy.ts
 * already answers a tunneled request with an empty 404 before any route
 * runs, but that is one gate and not the authorization: a matcher added to
 * the proxy, or a regression in it, would otherwise publish recorded payer
 * emails, order ids and the activity feed at the tunnel URL with nothing
 * behind it (#858). A read needs no Origin check, because CORS already stops
 * a cross-origin page from reading the answer. The emulator's OPTIONS and the
 * v6 SDK shim's script run it alone too, because both answer any Origin on
 * purpose: the bare 204 is what fails a cross-origin preflight, and a
 * `<script src>` carries no data (#944).
 *
 * Refused when a Cloudflare edge header is present or the Host is not
 * loopback (`isTunnelRequest`). `surface` names the endpoint in the message
 * ("search index", "activity feed"). Same `{ name, message }` body shape as
 * `forbiddenOrigin`, with its own name so a caller can tell which gate turned
 * it away. `tests/unit/route-handler-local-gate.test.ts` calls every route
 * handler with a tunneled Host, so a route that skips this fails there.
 */
export function forbiddenTunnel(
  req: Request,
  surface: string,
): Response | null {
  if (!isTunnelRequest(req.headers)) return null;
  return Response.json(
    {
      name: "PAYPAL_EMULATOR_FORBIDDEN_HOST",
      message:
        `The ${surface} only accepts requests addressed to localhost. ` +
        "PayPal Emulator binds 127.0.0.1; a request that arrived under any other " +
        "host name came from off this machine.",
    },
    { status: 403 },
  );
}

/**
 * Both gates a LOCAL CONTROL surface needs, in the order they must run.
 * Returns a 403 `Response`, or null when the request may proceed.
 *
 * A control surface is one that drives PayPal Emulator itself — the catalog endpoint
 * that reconciles a real sandbox, the MCP endpoint that exposes every tool,
 * the watermark writes behind the rail's badges. The emulator, the recording
 * proxy (which spends PayPal Emulator's sandbox token) and the SDK shim's approval
 * endpoint run it as well, so a regression in proxy.ts cannot put them at
 * the tunnel URL (#944). They are unauthenticated, so two different senders
 * have to be excluded and one Origin check can't do both:
 *
 *   1. Host must be loopback and Cloudflare edge headers must be absent
 *      (`forbiddenTunnel`). The npm scripts bind `-H 127.0.0.1`, but a custom
 *      start (`-H 0.0.0.0`, a container) would otherwise publish the surface
 *      to the LAN — and a non-browser client sends no Origin, so the Origin
 *      gate never sees it.
 *   2. Origin, when present, must be loopback (see `isCrossOriginBlocked`) —
 *      that's the drive-by browser page.
 *
 * `surface` names the endpoint in the message ("catalog control endpoint",
 * "MCP endpoint").
 */
export function forbiddenLocalControl(
  req: Request,
  surface: string,
): Response | null {
  return forbiddenTunnel(req, surface) ?? forbiddenOrigin(req, surface);
}
