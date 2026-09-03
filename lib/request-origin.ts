/**
 * Request-origin helper shared by the proxy host gate and the webhook route.
 *
 * cloudflared preserves the original Host header (xxx.trycloudflare.com), so
 * the Host header distinguishes tunnel-origin traffic from local requests.
 * No "server-only" import: proxy.ts also uses this and is bundled outside the
 * React server graph.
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
 * pass — safe because Studio binds loopback (`-H 127.0.0.1`).
 *
 * This is the guard on every unauthenticated POST surface: the emulator, the
 * recording proxy, the webhook route, and the catalog and MCP control
 * endpoints. It is what stops a page the developer visits from driving Studio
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
 * One body shape for all of them — `{ name: "STUDIO_FORBIDDEN_ORIGIN",
 * message }` — so the docs, the e2e specs and anyone reading a refusal key on
 * a single name. That includes the webhook route, which answers with this
 * shape rather than the `{ error }` envelope its other refusals use: an
 * Origin refusal is not part of that route's protocol (no delivery agent and
 * no UI action ever sees one), so matching the sibling gates is worth more
 * than matching the neighbouring 400s.
 */
export function forbiddenOrigin(
  req: Request,
  surface: string,
): Response | null {
  if (!isCrossOriginBlocked(req)) return null;
  return Response.json(
    {
      name: "STUDIO_FORBIDDEN_ORIGIN",
      message:
        `Cross-origin requests to the ${surface} are not allowed. Its ` +
        "legitimate senders — server-side integrations and PayPal's own " +
        "delivery agent — send no Origin header.",
    },
    { status: 403 },
  );
}

/**
 * Both gates a LOCAL CONTROL surface needs, in the order they must run.
 * Returns a 403 `Response`, or null when the request may proceed.
 *
 * A control surface is one that drives Studio itself — the catalog endpoint
 * that reconciles a real sandbox, the MCP endpoint that exposes every tool.
 * They are unauthenticated, so two different senders have to be excluded and
 * one Origin check can't do both:
 *
 *   1. Host must be loopback. The npm scripts bind `-H 127.0.0.1`, but a
 *      custom start (`-H 0.0.0.0`, a container) would otherwise publish the
 *      surface to the LAN — and a non-browser client sends no Origin, so the
 *      Origin gate never sees it.
 *   2. Origin, when present, must be loopback (see `isCrossOriginBlocked`) —
 *      that's the drive-by browser page.
 *
 * `surface` names the endpoint in the message ("catalog control endpoint",
 * "MCP endpoint"). Same `{ name, message }` body shape as `forbiddenOrigin`,
 * with its own name for the Host refusal so a caller can tell which gate
 * turned it away.
 */
export function forbiddenLocalControl(
  req: Request,
  surface: string,
): Response | null {
  const host = req.headers.get("host");
  if (!host || !isLocalHostHeader(host)) {
    return Response.json(
      {
        name: "STUDIO_FORBIDDEN_HOST",
        message:
          `The ${surface} only accepts requests addressed to localhost. ` +
          "Studio binds 127.0.0.1; a request that arrived under any other " +
          "host name came from off this machine.",
      },
      { status: 403 },
    );
  }
  return forbiddenOrigin(req, surface);
}
