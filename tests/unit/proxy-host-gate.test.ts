/**
 * The tunnel host gate (proxy.ts).
 *
 * The Cloudflare Quick Tunnel forwards the WHOLE app and PayPal Emulator has no auth,
 * so this gate is the only thing between the public tunnel URL and every
 * page, Server Action and API route — with PayPal Emulator's PayPal credentials behind
 * them. Every side is pinned: loopback traffic passes untouched on every
 * method and path, and so does a host listed in PAYPAL_EMULATOR_TRUSTED_HOSTS
 * (#1186); a tunnel request may reach exactly one method on exactly one path,
 * and everything else it sends is an empty 404 that reveals nothing; any
 * other Host is told why it was refused, as JSON (#1221).
 *
 * Unit-tested because the e2e servers only ever see a loopback Host; the
 * refusal side is unreachable from there.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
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

  it("lets a LAN or loopback-lookalike Host deliver a webhook too", () => {
    // The route keeps its own gates: an unregistered tunnel 404s there, and
    // a non-local delivery is verified with PayPal (route.ts).
    for (const host of [
      "192.168.1.20:2999",
      "localhost.evil.example.com",
      "127.0.0.1.nip.io:2999",
      "10.0.2.2:2999",
    ]) {
      expect(
        passesThrough(proxy(tunnelRequest(WEBHOOK_PATH, "POST", host))),
        host,
      ).toBe(true);
    }
  });

  it("keeps the empty 404 for a Quick Tunnel Host even without an edge header", async () => {
    for (const host of [
      TUNNEL_HOST,
      `${TUNNEL_HOST}:443`,
      "trycloudflare.com",
    ]) {
      expect(
        await isEmpty404(proxy(tunnelRequest("/dashboard", "GET", host))),
        host,
      ).toBe(true);
    }
  });
});

/** The proxy's JSON refusal: a 403 naming the host it was addressed to. */
async function forbiddenHost(
  res: Response,
): Promise<{ name: string; message: string } | null> {
  if (res.status !== 403 || passesThrough(res)) return null;
  if (!res.headers.get("content-type")?.startsWith("application/json")) {
    return null;
  }
  return (await res.json()) as { name: string; message: string };
}

describe("proxy — any other Host is told why (#1221)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ["GET", "/dashboard", "10.0.2.2:2999"],
    ["POST", "/api/mock/v1/oauth2/token", "10.0.2.2:2999"],
    ["GET", "/approve", "10.0.2.2:2999"],
    ["GET", "/dashboard", "192.168.1.20:2999"],
    ["GET", "/dashboard", "localhost.evil.example.com"],
    ["GET", "/dashboard", "127.0.0.1.nip.io:2999"],
  ])("answers %s %s under %s with the JSON 403", async (method, path, host) => {
    const json = await forbiddenHost(proxy(tunnelRequest(path, method, host)));
    expect(json?.name).toBe("PAYPAL_EMULATOR_FORBIDDEN_HOST");
    const hostname = new URL(`http://${host}`).hostname;
    expect(json?.message).toContain(
      `This request was addressed to ${hostname}.`,
    );
    expect(json?.message).toContain("adb reverse tcp:2999 tcp:2999");
    expect(json?.message).toContain("PAYPAL_EMULATOR_TRUSTED_HOSTS");
    expect(json?.message).toContain("http://localhost:2999/docs/mobile");
  });

  it.each([
    ["10.0.2.2", "2999"],
    ["10.0.2.2:3100", "3100"],
  ])("names the port of %s as %s", async (host, port) => {
    const json = await forbiddenHost(
      proxy(tunnelRequest("/dashboard", "GET", host)),
    );
    expect(json?.message).toContain(`adb reverse tcp:${port} tcp:${port}`);
    expect(json?.message).toContain(`http://localhost:${port}/docs/mobile`);
  });

  it("names an IPv6 Host in brackets", async () => {
    const json = await forbiddenHost(
      proxy(tunnelRequest("/dashboard", "GET", "[fe80::1]:2999")),
    );
    expect(json?.message).toContain("This request was addressed to [fe80::1].");
    expect(json?.message).toContain(
      "add [fe80::1] to PAYPAL_EMULATOR_TRUSTED_HOSTS",
    );
  });

  it("passes a trusted Host and refuses another without listing the trusted one", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_TRUSTED_HOSTS", "10.0.2.2");
    expect(
      passesThrough(proxy(tunnelRequest("/dashboard", "GET", "10.0.2.2:2999"))),
    ).toBe(true);
    const json = await forbiddenHost(
      proxy(tunnelRequest("/dashboard", "GET", "192.168.1.20:2999")),
    );
    expect(json?.name).toBe("PAYPAL_EMULATOR_FORBIDDEN_HOST");
    expect(json?.message).not.toContain("10.0.2.2");
  });
});

describe("proxy — PAYPAL_EMULATOR_TRUSTED_HOSTS (#1186)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("passes every path and method for a trusted Host, on any port and in any case", () => {
    vi.stubEnv(
      "PAYPAL_EMULATOR_TRUSTED_HOSTS",
      "10.0.2.2,paypal-emulator,[fd00::1]",
    );
    for (const host of [
      "10.0.2.2:2999",
      "10.0.2.2",
      "paypal-emulator:2999",
      "PAYPAL-EMULATOR:2999",
      "[fd00::1]:2999",
    ]) {
      for (const path of [...SENSITIVE_PATHS, WEBHOOK_PATH]) {
        for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
          const res = proxy(localRequest(path, method, host));
          expect(passesThrough(res), `${method} ${host}${path}`).toBe(true);
        }
      }
    }
  });

  it.each([
    ["cf-ray", "8f2c1a3b4d5e6f70-LHR"],
    ["cf-connecting-ip", "203.0.113.9"],
  ])(
    "still gates a trusted Host carrying %s as the tunnel",
    async (edgeHeader, value) => {
      vi.stubEnv("PAYPAL_EMULATOR_TRUSTED_HOSTS", "10.0.2.2");
      const headers = { [edgeHeader]: value };
      expect(
        await isEmpty404(
          proxy(localRequest("/dashboard", "GET", "10.0.2.2:2999", headers)),
        ),
      ).toBe(true);
      expect(
        passesThrough(
          proxy(localRequest(WEBHOOK_PATH, "POST", "10.0.2.2:2999", headers)),
        ),
      ).toBe(true);
    },
  );

  it("does not open the tunnel for a listed trycloudflare.com name", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_TRUSTED_HOSTS", TUNNEL_HOST);
    expect(
      await isEmpty404(
        proxy(
          localRequest("/dashboard", "GET", TUNNEL_HOST, { "cf-ray": "edge" }),
        ),
      ),
    ).toBe(true);
  });

  it("refuses look-alikes of a trusted Host", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_TRUSTED_HOSTS", "10.0.2.2,paypal-emulator");
    for (const host of [
      "10.0.2.20:2999",
      "110.0.2.2:2999",
      "paypal-emulator.evil.example",
      "evil-paypal-emulator",
    ]) {
      expect(
        (await forbiddenHost(proxy(tunnelRequest("/dashboard", "GET", host))))
          ?.name,
        host,
      ).toBe("PAYPAL_EMULATOR_FORBIDDEN_HOST");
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
