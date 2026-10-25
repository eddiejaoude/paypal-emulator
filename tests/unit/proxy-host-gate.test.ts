/**
 * The tunnel host gate (proxy.ts).
 *
 * The Cloudflare Quick Tunnel forwards the WHOLE app and PayPal Emulator has no auth,
 * so this gate is the only thing between the public tunnel URL and every
 * page, Server Action and API route — with PayPal Emulator's PayPal credentials behind
 * them. Both sides are pinned: loopback traffic passes untouched on every
 * method and path; a tunnel Host may reach exactly one method on exactly one
 * path, and everything else is an empty 404 that reveals nothing.
 *
 * Unit-tested because the e2e servers only ever see a loopback Host; the
 * refusal side is unreachable from there.
 */
import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";

import { proxy } from "@/proxy";

const TUNNEL_HOST = "abc-def-ghi.trycloudflare.com";
const WEBHOOK_PATH = "/api/webhooks/paypal";

function tunnelRequest(
  path: string,
  method = "GET",
  host: string | null = TUNNEL_HOST,
): NextRequest {
  return new NextRequest(`https://${TUNNEL_HOST}${path}`, {
    method,
    headers: host === null ? {} : { host },
  });
}

function localRequest(
  path: string,
  method = "GET",
  host = "localhost:2999",
  headers: Record<string, string> = {},
) {
  return new NextRequest(`http://${host}${path}`, {
    method,
    headers: { host, ...headers },
  });
}

/** `NextResponse.next()` — the request continues to the route. */
function passesThrough(res: Response): boolean {
  return res.headers.get("x-middleware-next") === "1";
}

/** The gate's refusal: an empty 404 with no body and no hint. */
async function isEmpty404(res: Response): Promise<boolean> {
  return (
    res.status === 404 &&
    !passesThrough(res) &&
    (await res.text()) === "" &&
    res.headers.get("content-type") === null
  );
}

const SENSITIVE_PATHS = [
  "/",
  "/dashboard",
  "/dashboard/webhooks",
  "/api/webhooks",
  "/api/webhooks/paypal/anything",
  "/api/webhooks/paypal-not",
  "/api/mock/v2/checkout/orders",
  "/api/paypal/v1/oauth2/token",
  "/api/catalog/status",
  "/api/mcp",
  "/api/setup/credentials",
  "/_next/static/chunks/main.js",
];

describe("proxy — loopback Host passes through", () => {
  it("passes every path and method for localhost, 127.0.0.1 and [::1] with ports", () => {
    for (const host of [
      "localhost:2999",
      "localhost",
      "127.0.0.1:2999",
      "127.0.0.1",
      "[::1]:2999",
      "[::1]",
    ]) {
      for (const path of [...SENSITIVE_PATHS, WEBHOOK_PATH]) {
        for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
          const res = proxy(localRequest(path, method, host));
          expect(passesThrough(res), `${method} ${host}${path}`).toBe(true);
        }
      }
    }
  });
});

describe("proxy — Cloudflare edge headers override a loopback Host", () => {
  it("answers a sensitive path with an empty 404 when cf-ray is present", async () => {
    const res = proxy(
      localRequest("/dashboard", "GET", "localhost:2999", {
        "cf-ray": "edge-ray",
      }),
    );
    expect(await isEmpty404(res)).toBe(true);
  });

  it("still lets a webhook POST through when cf-connecting-ip is present", () => {
    const res = proxy(
      localRequest(WEBHOOK_PATH, "POST", "127.0.0.1:2999", {
        "cf-connecting-ip": "203.0.113.9",
      }),
    );
    expect(passesThrough(res)).toBe(true);
  });
});

describe("proxy — tunnel Host may only deliver webhooks", () => {
  it("passes POST /api/webhooks/paypal", () => {
    expect(passesThrough(proxy(tunnelRequest(WEBHOOK_PATH, "POST")))).toBe(
      true,
    );
  });

  it("passes the webhook POST even with a query string", () => {
    expect(
      passesThrough(proxy(tunnelRequest(`${WEBHOOK_PATH}?x=1`, "POST"))),
    ).toBe(true);
  });

  it("answers every other method on the webhook path with an empty 404", async () => {
    for (const method of ["GET", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
      const res = proxy(tunnelRequest(WEBHOOK_PATH, method));
      expect(await isEmpty404(res), method).toBe(true);
    }
  });

  it("answers every other path with an empty 404, on any method", async () => {
    for (const path of SENSITIVE_PATHS) {
      for (const method of ["GET", "POST"]) {
        const res = proxy(tunnelRequest(path, method));
        expect(await isEmpty404(res), `${method} ${path}`).toBe(true);
      }
    }
  });

  it("does not accept a path that merely starts with, ends with, or resembles the webhook path", async () => {
    for (const path of [
      `${WEBHOOK_PATH}/`,
      `${WEBHOOK_PATH}/retry`,
      "/api/webhooks/PayPal",
      "/api/webhooks/paypal%2F",
      "/API/webhooks/paypal",
      "/prefix/api/webhooks/paypal",
    ]) {
      expect(await isEmpty404(proxy(tunnelRequest(path, "POST"))), path).toBe(
        true,
      );
    }
  });

  it("treats a LAN or loopback-lookalike Host like the tunnel", async () => {
    for (const host of [
      "192.168.1.20:2999",
      "localhost.evil.example.com",
      "127.0.0.1.nip.io:2999",
    ]) {
      expect(
        await isEmpty404(proxy(tunnelRequest("/dashboard", "GET", host))),
        host,
      ).toBe(true);
      expect(
        passesThrough(proxy(tunnelRequest(WEBHOOK_PATH, "POST", host))),
        host,
      ).toBe(true);
    }
  });
});

describe("proxy — missing or unparseable Host", () => {
  it("answers a request with no Host header with an empty 404", async () => {
    // Fail closed: no Host means the gate cannot prove the request is local.
    expect(
      await isEmpty404(proxy(tunnelRequest("/dashboard", "GET", null))),
    ).toBe(true);
    expect(
      await isEmpty404(proxy(tunnelRequest("/api/mcp", "POST", null))),
    ).toBe(true);
  });

  it("still lets a webhook POST through without a Host, since that path is public anyway", () => {
    expect(
      passesThrough(proxy(tunnelRequest(WEBHOOK_PATH, "POST", null))),
    ).toBe(true);
  });

  it("answers an unparseable Host with an empty 404", async () => {
    for (const host of ["[::1", "a b", "::1", "localhost:abc"]) {
      expect(
        await isEmpty404(proxy(tunnelRequest("/dashboard", "GET", host))),
        JSON.stringify(host),
      ).toBe(true);
    }
  });
});
