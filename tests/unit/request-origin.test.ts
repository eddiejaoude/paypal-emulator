/**
 * The request-origin helpers (lib/request-origin.ts), every export, from both
 * sides.
 *
 * These are the two primitives every unauthenticated surface leans on: "is
 * this Host mine?" (the tunnel gate, the local-control gate) and "is this
 * Origin mine?" (the drive-by-page gate). The accept side is easy to get
 * right; the cases here are the ones a sloppy implementation lets through —
 * `localhost.evil.example.com`, `Origin: null`, IPv6 with a port, an Origin
 * whose host merely CONTAINS a loopback name.
 */
import { describe, expect, it } from "vitest";

import {
  forbiddenLocalControl,
  forbiddenOrigin,
  forbiddenTunnel,
  isCrossOriginBlocked,
  isLocalHostHeader,
  isLocalOrigin,
  isTunnelRequest,
} from "@/lib/request-origin";

function request(headers: Record<string, string>): Request {
  return new Request("http://127.0.0.1:2999/api/mock/v2/checkout/orders", {
    method: "POST",
    headers,
  });
}

async function body(res: Response): Promise<{ name: string; message: string }> {
  return (await res.json()) as { name: string; message: string };
}

describe("isLocalHostHeader", () => {
  it("accepts the three loopback names, with or without a port", () => {
    for (const host of [
      "localhost",
      "localhost:2999",
      "127.0.0.1",
      "127.0.0.1:2999",
      "[::1]",
      "[::1]:2999",
      "[::1]:5173",
      "LOCALHOST:2999",
    ]) {
      expect(isLocalHostHeader(host), host).toBe(true);
    }
  });

  it("rejects hosts that only start with or contain a loopback name", () => {
    for (const host of [
      "localhost.evil.example.com",
      "localhost.evil.example.com:2999",
      "127.0.0.1.nip.io",
      "127.0.0.1.evil.example",
      "evil.example.com/localhost",
      "notlocalhost",
      "localhost2",
    ]) {
      expect(isLocalHostHeader(host), host).toBe(false);
    }
  });

  it("rejects a tunnel hostname, a LAN address and other loopback-range addresses", () => {
    for (const host of [
      "abc-def.trycloudflare.com",
      "192.168.1.20:2999",
      "10.0.0.4",
      "127.0.0.2",
      "0.0.0.0",
      "[::]",
      "[::ffff:127.0.0.1]",
    ]) {
      expect(isLocalHostHeader(host), host).toBe(false);
    }
  });

  it("rejects an empty or unparseable Host instead of throwing", () => {
    for (const host of ["", " ", "::1", "[::1", "a b", "http://localhost"]) {
      expect(() => isLocalHostHeader(host)).not.toThrow();
      expect(isLocalHostHeader(host), JSON.stringify(host)).toBe(false);
    }
  });

  it("does not let a userinfo or path smuggle a loopback name in", () => {
    // `localhost@evil.example` parses with hostname evil.example.
    expect(isLocalHostHeader("localhost@evil.example.com")).toBe(false);
    // `evil.example.com/localhost`-style trickery is a path, not a host.
    expect(isLocalHostHeader("evil.example.com/localhost:2999")).toBe(false);
  });
});

describe("isTunnelRequest", () => {
  it("passes a loopback Host when no Cloudflare edge header is present", () => {
    expect(isTunnelRequest(request({ host: "localhost:2999" }).headers)).toBe(
      false,
    );
  });

  it("treats a non-loopback or missing Host as tunnelled", () => {
    expect(
      isTunnelRequest(request({ host: "abc.trycloudflare.com" }).headers),
    ).toBe(true);
    expect(isTunnelRequest(request({}).headers)).toBe(true);
  });

  it("treats a loopback Host with either Cloudflare edge header as tunnelled", () => {
    for (const [edgeHeader, value] of [
      ["cf-ray", ""],
      ["cf-connecting-ip", "edge-value"],
    ] as const) {
      expect(
        isTunnelRequest(
          request({ host: "localhost:2999", [edgeHeader]: value }).headers,
        ),
        edgeHeader,
      ).toBe(true);
    }
  });
});

describe("isLocalOrigin", () => {
  it("accepts loopback origins on any port and either scheme", () => {
    for (const origin of [
      "http://localhost:2999",
      "http://localhost:3000",
      "http://localhost",
      "https://localhost:8443",
      "http://127.0.0.1:2999",
      "http://[::1]:5173",
      "http://[::1]",
    ]) {
      expect(isLocalOrigin(origin), origin).toBe(true);
    }
  });

  it("rejects non-loopback origins, including look-alikes", () => {
    for (const origin of [
      "https://evil.example.com",
      "http://localhost.evil.example.com",
      "http://localhost.evil.example.com:2999",
      "http://127.0.0.1.nip.io",
      "http://192.168.1.20:2999",
      "http://abc.trycloudflare.com",
      "http://evil.example.com/?x=http://localhost",
      "http://evil.example.com#localhost",
    ]) {
      expect(isLocalOrigin(origin), origin).toBe(false);
    }
  });

  it('rejects the opaque "null" origin and non-URL values', () => {
    // A sandboxed iframe, a redirect chain, or a file:// page sends
    // `Origin: null`. It is not loopback and must not be trusted as such.
    for (const origin of ["null", "", "localhost:2999", "localhost", "*"]) {
      expect(() => isLocalOrigin(origin)).not.toThrow();
      expect(isLocalOrigin(origin), JSON.stringify(origin)).toBe(false);
    }
  });
});

describe("isCrossOriginBlocked", () => {
  it("passes a request that carries no Origin at all (server-side clients)", () => {
    expect(isCrossOriginBlocked(request({}))).toBe(false);
  });

  it("passes a loopback Origin and blocks anything else", () => {
    expect(
      isCrossOriginBlocked(request({ origin: "http://localhost:2999" })),
    ).toBe(false);
    expect(isCrossOriginBlocked(request({ origin: "http://[::1]:5173" }))).toBe(
      false,
    );
    expect(
      isCrossOriginBlocked(request({ origin: "https://evil.example.com" })),
    ).toBe(true);
    expect(isCrossOriginBlocked(request({ origin: "null" }))).toBe(true);
    expect(
      isCrossOriginBlocked(
        request({ origin: "http://localhost.evil.example.com" }),
      ),
    ).toBe(true);
  });

  it("ignores the Host header — the allowlist is fixed, not derived", () => {
    // DNS rebinding: the attacker page controls Origin AND Host. A "do they
    // match?" check would pass this; the fixed allowlist must not.
    expect(
      isCrossOriginBlocked(
        request({
          host: "evil.example.com:2999",
          origin: "http://evil.example.com:2999",
        }),
      ),
    ).toBe(true);
  });
});

describe("forbiddenOrigin", () => {
  it("returns null for no Origin and for a loopback Origin", () => {
    expect(forbiddenOrigin(request({}), "emulator")).toBeNull();
    expect(
      forbiddenOrigin(request({ origin: "http://127.0.0.1:2999" }), "emulator"),
    ).toBeNull();
  });

  it("returns the shared 403 { name, message } for a cross-origin request", async () => {
    const res = forbiddenOrigin(
      request({ origin: "https://evil.example.com" }),
      "API proxy",
    );
    expect(res).not.toBeNull();
    expect(res!.status).toBe(403);
    expect(res!.headers.get("content-type")).toMatch(/application\/json/);
    const json = await body(res!);
    expect(json.name).toBe("PAYPAL_EMULATOR_FORBIDDEN_ORIGIN");
    expect(json.message).toContain("API proxy");
    expect(Object.keys(json).sort()).toEqual(["message", "name"]);
  });

  it('refuses "Origin: null" with the same 403', async () => {
    const res = forbiddenOrigin(request({ origin: "null" }), "webhook route");
    expect(res?.status).toBe(403);
    expect((await body(res!)).name).toBe("PAYPAL_EMULATOR_FORBIDDEN_ORIGIN");
  });
});

describe("forbiddenTunnel", () => {
  it("passes a loopback Host with no Cloudflare edge header", () => {
    for (const host of ["localhost:2999", "127.0.0.1:2999", "[::1]:2999"]) {
      expect(forbiddenTunnel(request({ host }), "search index"), host).toBe(
        null,
      );
    }
  });

  it("leaves Origin alone: a read is not a drive-by write", () => {
    // CORS already stops a cross-origin page reading the answer, so the read
    // gate refuses on Host alone and a remote Origin under loopback passes.
    expect(
      forbiddenTunnel(
        request({ host: "localhost:2999", origin: "https://evil.example.com" }),
        "search index",
      ),
    ).toBeNull();
  });

  it.each([
    ["a tunnel host name", { host: "friendly-turtle-runs.trycloudflare.com" }],
    ["a look-alike host", { host: "localhost.evil.example.com" }],
    ["no Host at all", {}],
    ["cf-ray under a loopback Host", { host: "localhost", "cf-ray": "x" }],
    [
      "cf-connecting-ip under a loopback Host",
      { host: "127.0.0.1:2999", "cf-connecting-ip": "203.0.113.9" },
    ],
  ])("refuses %s with the 403 naming the surface", async (_, headers) => {
    const res = forbiddenTunnel(request(headers), "search index");
    expect(res?.status).toBe(403);
    const json = await body(res!);
    expect(json.name).toBe("PAYPAL_EMULATOR_FORBIDDEN_HOST");
    expect(json.message).toBe(
      "The search index only accepts requests addressed to localhost. " +
        "PayPal Emulator binds 127.0.0.1; a request that arrived under any other " +
        "host name came from off this machine.",
    );
  });
});

describe("forbiddenLocalControl", () => {
  it("passes a loopback Host with no Origin, including IPv6 with a port", () => {
    expect(
      forbiddenLocalControl(request({ host: "[::1]:5173" }), "MCP endpoint"),
    ).toBeNull();
    expect(
      forbiddenLocalControl(request({ host: "localhost" }), "MCP endpoint"),
    ).toBeNull();
  });

  it("refuses a non-loopback Host before it even looks at Origin", async () => {
    // A cross-origin Origin is ALSO present; the Host gate runs first, so
    // the refusal must name the host.
    const res = forbiddenLocalControl(
      request({
        host: "localhost.evil.example.com",
        origin: "https://evil.example.com",
      }),
      "MCP endpoint",
    );
    expect(res?.status).toBe(403);
    const json = await body(res!);
    expect(json.name).toBe("PAYPAL_EMULATOR_FORBIDDEN_HOST");
    expect(json.message).toContain("MCP endpoint");
  });

  it("refuses an unparseable Host", async () => {
    const res = forbiddenLocalControl(request({ host: "[::1" }), "x");
    expect(res?.status).toBe(403);
    expect((await body(res!)).name).toBe("PAYPAL_EMULATOR_FORBIDDEN_HOST");
  });

  it("falls through to the Origin gate once Host is loopback", async () => {
    const res = forbiddenLocalControl(
      request({ host: "[::1]:2999", origin: "null" }),
      "catalog control endpoint",
    );
    expect(res?.status).toBe(403);
    const json = await body(res!);
    expect(json.name).toBe("PAYPAL_EMULATOR_FORBIDDEN_ORIGIN");
    expect(json.message).toContain("catalog control endpoint");
  });
});
