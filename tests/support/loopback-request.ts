/**
 * A request as Studio's own dashboard sends it to a route handler: addressed
 * to localhost, with no Origin and no Cloudflare edge header.
 *
 * Every route handler under app/api runs a Host gate before anything else
 * (lib/request-origin.ts, #858), and a `Request` built in a test carries no
 * Host header unless one is set, which that gate reads as a request from off
 * this machine. A test that means "the developer's own browser asked" builds
 * the request here, so the Host it sends is the one the gate passes.
 */
export function loopbackRequest(path: string, method = "GET"): Request {
  return new Request(`http://localhost:2999${path}`, {
    method,
    headers: { host: "localhost:2999" },
  });
}
