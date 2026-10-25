/**
 * A request as a client on this machine sends it to a route handler:
 * addressed to localhost, with no Cloudflare edge header, and with no Origin
 * unless `init` adds one.
 *
 * The route handlers run a Host gate before they read or change anything
 * (`forbiddenTunnel` or `forbiddenLocalControl` in
 * lib/request-origin.ts, #858 and #944), and a `Request` built in a test
 * carries no Host header unless one is set, which that gate reads as a
 * request from off this machine. A test that calls a handler as PayPal Emulator's own
 * dashboard, the developer's app server or the developer's page builds its
 * request here; `init` carries its other headers and its body, and the Host
 * it sets is always the loopback one. The handlers that run no Host gate are
 * listed, with the reason, in `NOT_HOST_GATED` in
 * tests/unit/route-handler-local-gate.test.ts.
 */
export function loopbackRequest(
  path: string,
  method = "GET",
  init: Omit<RequestInit, "method"> = {},
): Request {
  const headers = new Headers(init.headers);
  headers.set("host", "localhost:2999");
  return new Request(`http://localhost:2999${path}`, {
    ...init,
    method,
    headers,
  });
}
