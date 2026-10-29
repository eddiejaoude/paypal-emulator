/**
 * The browser policy proxy.ts puts on every response (#870).
 *
 * The Content Security Policy is the backstop that keeps a stored webhook
 * payload from running if a rendering path ever stops escaping it, so its
 * script rule is pinned here: a fresh nonce per request, 'strict-dynamic',
 * and in a production build neither 'unsafe-inline' nor 'unsafe-eval'.
 * The policy also has to reach Next on the REQUEST, which is where Next
 * reads the nonce it stamps on its own scripts, and the response it ends up
 * on has to be the same one. The rest of the header set rides along on every
 * branch the proxy has, refusals included.
 *
 * Unit-tested because the e2e servers only run production builds behind a
 * loopback Host: the development allowance and the tunnel branches are
 * unreachable from there. e2e/csp.spec.ts covers what the browser does.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { proxy } from "@/proxy";

const TUNNEL_HOST = "abc-def-ghi.trycloudflare.com";

function request(
  path: string,
  { method = "GET", host = "localhost:2999" } = {},
): NextRequest {
  return new NextRequest(`http://${host}${path}`, {
    method,
    headers: { host },
  });
}

function policyOf(res: Response): Map<string, string> {
  const header = res.headers.get("content-security-policy") ?? "";
  return new Map(
    header.split(";").map((part) => {
      const [name = "", ...values] = part.trim().split(/\s+/);
      return [name, values.join(" ")] as const;
    }),
  );
}

function nonceOf(res: Response): string | undefined {
  return /'nonce-([^']+)'/.exec(policyOf(res).get("script-src") ?? "")?.[1];
}

/** The request headers `NextResponse.next({ request })` hands to the route. */
function forwardedRequestHeader(res: Response, name: string): string | null {
  return res.headers.get(`x-middleware-request-${name}`);
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("proxy — the script policy", () => {
  it("allows only this response's nonce and what it loads in a production build", () => {
    vi.stubEnv("NODE_ENV", "production");
    const scriptSrc = policyOf(proxy(request("/"))).get("script-src");
    expect(scriptSrc).toMatch(
      /^'self' 'nonce-[A-Za-z0-9+/]+=*' 'strict-dynamic'$/,
    );
  });

  it("mints a different nonce for each of two consecutive requests", () => {
    const first = nonceOf(proxy(request("/docs")));
    const second = nonceOf(proxy(request("/docs")));
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(first).not.toBe(second);
  });

  it.each([
    ["production", false],
    ["test", false],
    ["development", true],
  ])("NODE_ENV=%s allows 'unsafe-eval': %s", (env, allowed) => {
    vi.stubEnv("NODE_ENV", env);
    const scriptSrc = policyOf(proxy(request("/"))).get("script-src") ?? "";
    expect(scriptSrc.includes("'unsafe-eval'")).toBe(allowed);
    expect(scriptSrc).not.toContain("'unsafe-inline'");
  });

  it("refuses plugins and framing, and reports to the local endpoint", () => {
    const policy = policyOf(proxy(request("/")));
    expect(policy.get("object-src")).toBe("'none'");
    expect(policy.get("frame-ancestors")).toBe("'none'");
    expect(policy.get("base-uri")).toBe("'self'");
    expect(policy.get("form-action")).toBe("'self'");
    expect(policy.get("report-uri")).toBe("/api/paypal-emulator/csp-report");
  });
});

describe("proxy — the policy reaches Next on the request", () => {
  it.each(["/", "/docs/webhooks", "/dashboard", "/dashboard/webhooks"])(
    "forwards %s with the same policy the response carries",
    (path) => {
      const res = proxy(request(path));
      expect(forwardedRequestHeader(res, "content-security-policy")).toBe(
        res.headers.get("content-security-policy"),
      );
    },
  );

  it("replaces a policy the browser sent with its own", () => {
    const forged = new NextRequest("http://localhost:2999/", {
      headers: {
        host: "localhost:2999",
        "content-security-policy": "script-src 'nonce-chosen-by-attacker'",
      },
    });
    const res = proxy(forged);
    expect(
      forwardedRequestHeader(res, "content-security-policy"),
    ).not.toContain("chosen-by-attacker");
  });
});

describe("proxy — every branch carries the header set", () => {
  const branches: Array<[string, NextRequest]> = [
    ["a local page", request("/")],
    ["a local static asset", request("/_next/static/chunks/main.js")],
    ["a local API call", request("/api/paypal-emulator/search")],
    [
      "the tunnel's one webhook POST",
      request("/api/webhooks/paypal", { method: "POST", host: TUNNEL_HOST }),
    ],
    ["a refused tunnel request", request("/dashboard", { host: TUNNEL_HOST })],
    [
      "the JSON 403 for a LAN Host (#1221)",
      request("/dashboard", { host: "10.0.2.2:2999" }),
    ],
  ];

  it.each(branches)("%s", (_name, req) => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PAYPAL_EMULATOR_E2E", undefined);
    const res = proxy(req);
    expect(nonceOf(res)).toBeTruthy();
    expect(res.headers.get("permissions-policy")).toBe(
      "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    );
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("a test-only route refused off PAYPAL_EMULATOR_E2E", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PAYPAL_EMULATOR_E2E", undefined);
    const res = proxy(request("/paypal-emulator-csp-probe"));
    expect(res.status).toBe(404);
    expect(nonceOf(res)).toBeTruthy();
    expect(res.headers.get("permissions-policy")).toBeTruthy();
  });

  it("the JSON 403 for a LAN Host is the refusal, with the full policy", () => {
    vi.stubEnv("NODE_ENV", "production");
    const res = proxy(request("/dashboard", { host: "10.0.2.2:2999" }));
    expect(res.status).toBe(403);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    expect(policyOf(res).get("frame-ancestors")).toBe("'none'");
    expect(nonceOf(res)).toBeTruthy();
  });
});
