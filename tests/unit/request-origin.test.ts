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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  forwardTargetProblem,
  getApiBaseOverride,
  getMockBaseUrl,
} from "@/lib/env";
import {
  forbiddenLocalControl,
  forbiddenOrigin,
  forbiddenTunnel,
  hostHeaderParts,
  isCloudflareEdgeRequest,
  isCrossOriginBlocked,
  isLocalHostHeader,
  isLocalOrigin,
  isTunnelRequest,
  nonLoopbackHostMessage,
  parseTrustedHosts,
  trustedHosts,
  trustedHostsNotices,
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
      "The search index only accepts requests addressed to localhost or to " +
        "a host listed in PAYPAL_EMULATOR_TRUSTED_HOSTS, and never through " +
        "the Cloudflare tunnel. This request arrived under another host " +
        "name or through the tunnel.",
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

/**
 * PAYPAL_EMULATOR_TRUSTED_HOSTS (#1186): names the developer adds to the Host
 * check. Everything below is about what it must NOT do as much as what it
 * does: widen anything but the Host check, accept a pattern, a port or a
 * bind address, or match a name that merely resembles a listed one.
 */
describe("PAYPAL_EMULATOR_TRUSTED_HOSTS", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function trust(value: string): void {
    vi.stubEnv("PAYPAL_EMULATOR_TRUSTED_HOSTS", value);
  }

  const REASON = {
    wildcard: "wildcards are not accepted. List each host name.",
    unspecified:
      "that is an address a server binds to, never one a client sends. " +
      "List the name or address clients use to reach this machine.",
    port: "entries carry no port. List the host alone; it is accepted on any port.",
    other:
      "not a host name or IP literal. List a bare name such as " +
      "paypal-emulator or an address such as 10.0.2.2, with no scheme, " +
      "path or port.",
  };

  describe("parsing", () => {
    it("trims, lowercases, skips empty entries and collapses duplicates", () => {
      expect(parseTrustedHosts(" 10.0.2.2 , ,paypal-emulator, ")).toEqual({
        hosts: ["10.0.2.2", "paypal-emulator"],
        rejected: [],
      });
      expect(
        parseTrustedHosts("Paypal-Emulator,paypal-emulator,PAYPAL-EMULATOR")
          .hosts,
      ).toEqual(["paypal-emulator"]);
      expect(parseTrustedHosts("a,,b,").hosts).toEqual(["a", "b"]);
    });

    it.each([
      ["unset", undefined],
      ["empty", ""],
      ["whitespace only", "  \t "],
      ["commas only", " , ,, "],
    ])("widens nothing when %s", (_name, value) => {
      vi.stubEnv("PAYPAL_EMULATOR_TRUSTED_HOSTS", value);
      expect(trustedHosts()).toEqual({ hosts: [], rejected: [] });
      expect(trustedHostsNotices()).toEqual([]);
      expect(isLocalHostHeader("10.0.2.2:2999")).toBe(false);
    });

    it("accepts host names, IPv4 literals and bracketed IPv6 literals", () => {
      const accepted = [
        "paypal-emulator",
        "host.docker.internal",
        "my-mac.local",
        "10.0.2.2",
        "192.168.1.20",
        "[fd00::1]",
      ];
      expect(parseTrustedHosts(accepted.join(","))).toEqual({
        hosts: accepted,
        rejected: [],
      });
    });

    it.each([
      ["*", REASON.wildcard],
      ["*.local", REASON.wildcard],
      ["10.0.2.*", REASON.wildcard],
      ["0.0.0.0", REASON.unspecified],
      ["[::]", REASON.unspecified],
      ["10.0.2.2:2999", REASON.port],
      ["[fd00::1]:2999", REASON.port],
      ["http://10.0.2.2", REASON.other],
      ["10.0.0.0/8", REASON.other],
      ["user@host", REASON.other],
      ["fd00::1", "an IPv6 address needs brackets. List it as [fd00::1]."],
      ["10.2", REASON.other],
      ["paypal emulator", REASON.other],
    ])("refuses %j and says why", (entry, reason) => {
      expect(parseTrustedHosts(entry)).toEqual({
        hosts: [],
        rejected: [{ entry, reason }],
      });
    });

    it("never matches a refused entry, on any Host", () => {
      trust(
        "*,*.local,0.0.0.0,[::],10.0.2.2:2999,http://10.0.2.2,fd00::1,10.2",
      );
      for (const host of [
        "anything.local:2999",
        "0.0.0.0:2999",
        "[::]:2999",
        "10.0.2.2:2999",
        "10.0.2.2",
        "http:2999",
        "[fd00::1]:2999",
        "10.0.0.2:2999",
      ]) {
        expect(isLocalHostHeader(host), host).toBe(false);
      }
    });

    it("keeps the valid entries of a list that mixes them with invalid ones", () => {
      expect(
        parseTrustedHosts("10.0.2.2,*,paypal-emulator,10.0.2.2:2999"),
      ).toEqual({
        hosts: ["10.0.2.2", "paypal-emulator"],
        rejected: [
          { entry: "*", reason: REASON.wildcard },
          { entry: "10.0.2.2:2999", reason: REASON.port },
        ],
      });
    });

    it("reports a refused entry once, as written", () => {
      expect(parseTrustedHosts("*.Local, *.Local,*.Local").rejected).toEqual([
        { entry: "*.Local", reason: REASON.wildcard },
      ]);
    });

    it("accepts a loopback entry without listing it as widened", () => {
      expect(parseTrustedHosts("localhost,127.0.0.1,[::1],LOCALHOST")).toEqual({
        hosts: [],
        rejected: [],
      });
      trust("localhost");
      expect(trustedHostsNotices()).toEqual([]);
    });

    it("reads the variable on every call", () => {
      trust("10.0.2.2");
      expect(isLocalHostHeader("10.0.2.2:2999")).toBe(true);
      expect(isLocalHostHeader("paypal-emulator:2999")).toBe(false);

      trust("paypal-emulator");
      expect(isLocalHostHeader("10.0.2.2:2999")).toBe(false);
      expect(isLocalHostHeader("paypal-emulator:2999")).toBe(true);

      vi.stubEnv("PAYPAL_EMULATOR_TRUSTED_HOSTS", undefined);
      expect(isLocalHostHeader("paypal-emulator:2999")).toBe(false);
      expect(trustedHosts().hosts).toEqual([]);
    });
  });

  describe("the Host check", () => {
    beforeEach(() => trust("10.0.2.2,paypal-emulator,[fd00::1]"));

    it("accepts a listed host on any port, in any case, and with no port", () => {
      for (const host of [
        "10.0.2.2:2999",
        "10.0.2.2",
        "10.0.2.2:3100",
        "paypal-emulator:2999",
        "PAYPAL-EMULATOR:2999",
        "[fd00::1]:2999",
        "[FD00::1]",
      ]) {
        expect(isLocalHostHeader(host), host).toBe(true);
        expect(isTunnelRequest(request({ host }).headers), host).toBe(false);
      }
    });

    it("still accepts the loopback names", () => {
      for (const host of ["localhost:2999", "127.0.0.1", "[::1]:2999"]) {
        expect(isLocalHostHeader(host), host).toBe(true);
      }
    });

    it("refuses look-alikes of a listed host", () => {
      for (const host of [
        "10.0.2.20:2999",
        "110.0.2.2:2999",
        "10.0.2.2.nip.io:2999",
        "paypal-emulator.evil.example:2999",
        "evil-paypal-emulator:2999",
        "paypal-emulator2:2999",
        "[fd00::2]:2999",
        "fd00::1",
      ]) {
        expect(isLocalHostHeader(host), host).toBe(false);
        expect(isTunnelRequest(request({ host }).headers), host).toBe(true);
      }
    });

    it.each([
      ["cf-ray", "8f2c1a3b4d5e6f70-LHR"],
      ["cf-connecting-ip", "203.0.113.9"],
    ])(
      "still treats a trusted Host with %s as tunnel traffic",
      (edgeHeader, value) => {
        expect(
          isTunnelRequest(
            request({ host: "10.0.2.2:2999", [edgeHeader]: value }).headers,
          ),
        ).toBe(true);
      },
    );

    it("does not open the tunnel for a listed trycloudflare.com name", () => {
      trust("abc.trycloudflare.com");
      expect(
        isTunnelRequest(
          request({ host: "abc.trycloudflare.com", "cf-ray": "x" }).headers,
        ),
      ).toBe(true);
      expect(
        forbiddenTunnel(
          request({ host: "abc.trycloudflare.com", "cf-ray": "x" }),
          "search index",
        )?.status,
      ).toBe(403);
    });
  });

  describe("the gates", () => {
    beforeEach(() => trust("10.0.2.2,paypal-emulator"));

    it("passes a trusted Host with no Origin through both Host gates", () => {
      for (const host of [
        "10.0.2.2:2999",
        "paypal-emulator:2999",
        "PAYPAL-EMULATOR:2999",
      ]) {
        expect(forbiddenTunnel(request({ host }), "health"), host).toBeNull();
        expect(forbiddenLocalControl(request({ host }), "emulator")).toBeNull();
      }
    });

    it("still refuses that Host's own Origin: the Origin allowlist is not widened", async () => {
      expect(isLocalOrigin("http://10.0.2.2:2999")).toBe(false);
      expect(isLocalOrigin("http://paypal-emulator:2999")).toBe(false);
      const res = forbiddenLocalControl(
        request({ host: "10.0.2.2:2999", origin: "http://10.0.2.2:2999" }),
        "emulator",
      );
      expect(res?.status).toBe(403);
      expect((await body(res!)).name).toBe("PAYPAL_EMULATOR_FORBIDDEN_ORIGIN");
    });

    it("refuses an untrusted Host without listing the trusted ones", async () => {
      const res = forbiddenTunnel(
        request({ host: "192.168.1.20:2999" }),
        "search index",
      );
      expect(res?.status).toBe(403);
      const json = await body(res!);
      expect(json.name).toBe("PAYPAL_EMULATOR_FORBIDDEN_HOST");
      expect(json.message).toContain("PAYPAL_EMULATOR_TRUSTED_HOSTS");
      expect(json.message).not.toContain("10.0.2.2");
      expect(json.message).not.toContain("paypal-emulator,");
    });

    it("leaves the configured-URL fences at loopback", () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.stubEnv("PAYPAL_EMULATOR_MOCK_URL", "http://10.0.2.2:2999/api/mock");
      vi.stubEnv("PAYPAL_EMULATOR_PAYPAL_API_BASE", "http://10.0.2.2:3993");

      expect(new URL(getMockBaseUrl()).hostname).toBe("127.0.0.1");
      expect(getApiBaseOverride()).toBeNull();
      expect(forwardTargetProblem("http://10.0.2.2:3000/hook")).toContain(
        "Settings only forwards to this machine",
      );
    });
  });

  describe("the startup notices", () => {
    it("names exactly the widened non-loopback hosts, in order, deduplicated", () => {
      trust("10.0.2.2, localhost, paypal-emulator, 10.0.2.2");
      expect(trustedHostsNotices()).toEqual([
        "[paypal-emulator] PAYPAL_EMULATOR_TRUSTED_HOSTS: also accepting " +
          "requests addressed to 10.0.2.2, paypal-emulator. Anyone who can " +
          "reach this port under those names can use PayPal Emulator and " +
          "its sandbox credentials. Origin checks and the tunnel gate are " +
          "unchanged.",
      ]);
    });

    it("adds one line per ignored entry, after the widened hosts", () => {
      trust("*.local,10.0.2.2,fd00::1");
      expect(trustedHostsNotices()).toEqual([
        expect.stringContaining(
          "also accepting requests addressed to 10.0.2.2.",
        ),
        '[paypal-emulator] Ignoring "*.local" in PAYPAL_EMULATOR_TRUSTED_HOSTS: ' +
          "wildcards are not accepted. List each host name.",
        '[paypal-emulator] Ignoring "fd00::1" in PAYPAL_EMULATOR_TRUSTED_HOSTS: ' +
          "an IPv6 address needs brackets. List it as [fd00::1].",
      ]);
    });

    it("prints only the ignored entries when nothing valid is widened", () => {
      trust("0.0.0.0");
      expect(trustedHostsNotices()).toEqual([
        '[paypal-emulator] Ignoring "0.0.0.0" in PAYPAL_EMULATOR_TRUSTED_HOSTS: ' +
          REASON.unspecified,
      ]);
    });
  });
});

describe("isCloudflareEdgeRequest", () => {
  it.each([
    ["cf-ray under a loopback Host", { host: "localhost:2999", "cf-ray": "" }],
    [
      "cf-connecting-ip under a LAN Host",
      { host: "10.0.2.2:2999", "cf-connecting-ip": "203.0.113.9" },
    ],
    ["a Quick Tunnel Host", { host: "abc-def-ghi.trycloudflare.com" }],
    ["a Quick Tunnel Host with a port", { host: "abc.trycloudflare.com:443" }],
    ["a Quick Tunnel Host in capitals", { host: "ABC.TRYCLOUDFLARE.COM" }],
    [
      "a Quick Tunnel Host with a trailing dot",
      { host: "abc.trycloudflare.com." },
    ],
    ["the apex itself", { host: "trycloudflare.com" }],
  ])("is true for %s", (_name, headers) => {
    expect(isCloudflareEdgeRequest(request(headers).headers)).toBe(true);
  });

  it.each([
    ["a LAN Host", { host: "10.0.2.2:2999" }],
    ["a loopback Host", { host: "localhost:2999" }],
    ["a look-alike", { host: "trycloudflare.com.evil.example" }],
    ["a name that only ends in the word", { host: "eviltrycloudflare.com" }],
    ["no Host", {}],
    ["an unparseable Host", { host: "[::1" }],
  ])("is false for %s", (_name, headers) => {
    expect(isCloudflareEdgeRequest(request(headers).headers)).toBe(false);
  });
});

describe("hostHeaderParts", () => {
  it.each([
    ["10.0.2.2:2999", { hostname: "10.0.2.2", port: "2999" }],
    ["10.0.2.2:3100", { hostname: "10.0.2.2", port: "3100" }],
    ["10.0.2.2", { hostname: "10.0.2.2", port: "2999" }],
    ["10.0.2.2:80", { hostname: "10.0.2.2", port: "80" }],
    ["Paypal-Emulator:2999", { hostname: "paypal-emulator", port: "2999" }],
    ["[fe80::1]:2999", { hostname: "[fe80::1]", port: "2999" }],
    ["[FE80::1]", { hostname: "[fe80::1]", port: "2999" }],
  ])("reads %j", (host, parts) => {
    expect(hostHeaderParts(host)).toEqual(parts);
  });

  it.each([null, "", "[::1", "a b", "::1", "localhost:abc"])(
    "answers null for %j",
    (host) => {
      expect(hostHeaderParts(host)).toBeNull();
    },
  );
});

describe("nonLoopbackHostMessage", () => {
  const message = nonLoopbackHostMessage("10.0.2.2", "2999");

  it("names the host, the loopback routes, the variable and the setup page", () => {
    expect(message).toBe(
      "PayPal Emulator only answers requests addressed to localhost, " +
        "127.0.0.1 or [::1], or to a host listed in " +
        "PAYPAL_EMULATOR_TRUSTED_HOSTS. This request was addressed to " +
        "10.0.2.2. PayPal Emulator has no sign-in, so a host you trust gets " +
        "the same access as localhost. To reach it through a loopback " +
        "address instead: for an Android emulator or a USB-connected " +
        "Android phone, run adb reverse tcp:2999 tcp:2999 on this machine " +
        "and open http://localhost:2999 on the device. An iOS simulator " +
        "already shares this machine's localhost. To accept this host name " +
        "as well, add 10.0.2.2 to PAYPAL_EMULATOR_TRUSTED_HOSTS and restart " +
        "PayPal Emulator. Setup steps: http://localhost:2999/docs/mobile",
    );
  });

  it("uses the port it is given", () => {
    const other = nonLoopbackHostMessage("10.0.2.2", "3100");
    expect(other).toContain("adb reverse tcp:3100 tcp:3100");
    expect(other).toContain("http://localhost:3100/docs/mobile");
    expect(other).not.toContain("2999");
  });

  it("names an IPv6 host in the bracketed form the variable accepts", () => {
    expect(nonLoopbackHostMessage("[fe80::1]", "2999")).toContain(
      "add [fe80::1] to PAYPAL_EMULATOR_TRUSTED_HOSTS",
    );
  });

  it("does not suggest listing a host the variable would refuse", () => {
    const unspecified = nonLoopbackHostMessage("0.0.0.0", "2999");
    expect(unspecified).toContain("addressed to 0.0.0.0.");
    expect(unspecified).not.toContain("add 0.0.0.0");
    expect(unspecified).toContain("Setup steps:");
  });

  it("names no environment variable but PAYPAL_EMULATOR_TRUSTED_HOSTS, and keeps to the house copy rules", () => {
    const names = new Set(message.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g));
    expect([...names]).toEqual(["PAYPAL_EMULATOR_TRUSTED_HOSTS"]);
    expect(message).not.toMatch(/[\u2013\u2014!]/);
  });
});
