/**
 * A request as Studio's own dashboard sends it to a route handler: addressed
 * to localhost, with no Origin and no Cloudflare edge header.
 *
 * The handlers under app/api/studio, the forward-target probe, MCP and the
 * catalog endpoint run a Host gate before they read or change anything
 * (`forbiddenTunnel` or `forbiddenLocalControl` in lib/request-origin.ts,
 * #858), and a `Request`
 * built in a test carries no Host header unless one is set, which that gate
 * reads as a request from off this machine. A test that calls one of those
 * handlers as the developer's own browser builds its request here. The
 * handlers that run no Host gate are listed, with the reason, in
 * `NOT_HOST_GATED` in tests/unit/route-handler-local-gate.test.ts.
 */
export function loopbackRequest(path: string, method = "GET"): Request {
  return new Request(`http://localhost:2999${path}`, {
    method,
    headers: { host: "localhost:2999" },
  });
}
