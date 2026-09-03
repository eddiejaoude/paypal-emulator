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
