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
