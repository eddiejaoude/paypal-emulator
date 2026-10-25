/**
 * The edit-and-resend contract (lib/replay.ts) — the parse between a textarea
 * the developer typed into and a request PayPal Emulator will really send.
 *
 * Every rule here exists because the alternative is a confusing replay:
 * forwarding the stored `Bearer ••••••••` produces a 401 that looks like the
 * request's fault, a pasted absolute URL would send the developer's edited
 * request somewhere other than the proxy, and a stale content-length makes
 * the body unreadable at the far end.
 */

import { describe, expect, it } from "vitest";
import {
  formatHeaderLines,
  isReplayableMethod,
  isTokenExchange,
  normaliseReplayPath,
  parseHeaderLines,
  REPLAY_METHODS,
} from "@/lib/replay";
import { MASK } from "@/lib/redact";

describe("formatHeaderLines", () => {
  it("shows the forwarded headers and drops the credential", () => {
    expect(
      formatHeaderLines({
        authorization: `Bearer ${MASK}`,
        "content-type": "application/json",
        "paypal-request-id": "idem-1",
      }),
    ).toBe("content-type: application/json\npaypal-request-id: idem-1");
  });

  it("drops empty values and the two hop-by-hop headers", () => {
    expect(
      formatHeaderLines({
        host: "localhost:2999",
        "content-length": "42",
        accept: "",
        prefer: "return=representation",
      }),
    ).toBe("prefer: return=representation");
  });
});

describe("parseHeaderLines", () => {
  it("round-trips what the editor showed", () => {
    const shown = formatHeaderLines({
      "content-type": "application/json",
      "paypal-request-id": "idem-1",
    });
    expect(parseHeaderLines(shown)).toEqual({
      "content-type": "application/json",
      "paypal-request-id": "idem-1",
    });
  });

  it("keeps colons inside a value", () => {
    expect(
      parseHeaderLines("x-callback: https://example.test:8443/hook"),
    ).toEqual({ "x-callback": "https://example.test:8443/hook" });
  });

  it("skips blank lines and comments", () => {
    expect(
      parseHeaderLines("\n# a note\naccept: application/json\n\n"),
    ).toEqual({ accept: "application/json" });
  });

  it("refuses a masked value rather than sending the mask", () => {
    expect(parseHeaderLines(`authorization: Bearer ${MASK}`)).toEqual({});
    expect(parseHeaderLines(`x-api-key: ${MASK}`)).toEqual({});
  });

  it("never lets the editor set a credential or a hop-by-hop header", () => {
    expect(
      parseHeaderLines(
        [
          "authorization: Bearer stolen-token",
          "content-length: 9999",
          "host: evil.test",
          "accept: application/json",
        ].join("\n"),
      ),
    ).toEqual({ accept: "application/json" });
  });

  it("ignores a line with no name or no value", () => {
    expect(parseHeaderLines(": value\nname:\nnonsense")).toEqual({});
  });

  it("lower-cases names, so one header cannot be sent twice", () => {
    expect(parseHeaderLines("Accept: a\naccept: b")).toEqual({ accept: "b" });
  });
});

describe("normaliseReplayPath", () => {
  it("keeps a recorded path with its query", () => {
    expect(normaliseReplayPath("/v2/checkout/orders?page=2")).toBe(
      "/v2/checkout/orders?page=2",
    );
  });

  it("adds the leading slash a developer left off", () => {
    expect(normaliseReplayPath(" v2/checkout/orders ")).toBe(
      "/v2/checkout/orders",
    );
  });

  it("strips the proxy prefix out of a pasted URL path", () => {
    expect(normaliseReplayPath("/api/paypal/v2/checkout/orders")).toBe(
      "/v2/checkout/orders",
    );
  });

  it("refuses anything that would leave the proxy", () => {
    expect(
      normaliseReplayPath(
        "https://api-m.sandbox.paypal.com/v2/checkout/orders",
      ),
    ).toBeNull();
    expect(
      normaliseReplayPath("//api-m.sandbox.paypal.com/v2/checkout/orders"),
    ).toBeNull();
    expect(normaliseReplayPath("/v2/../../etc/passwd")).toBeNull();
    expect(normaliseReplayPath("")).toBeNull();
  });
});

describe("method and path guards", () => {
  it("accepts exactly the methods the proxy forwards", () => {
    for (const method of REPLAY_METHODS) {
      expect(isReplayableMethod(method.toLowerCase())).toBe(true);
    }
    expect(isReplayableMethod("HEAD")).toBe(false);
    expect(isReplayableMethod("TRACE")).toBe(false);
  });

  it("recognises the token exchange, query string and all", () => {
    expect(isTokenExchange("/v1/oauth2/token")).toBe(true);
    expect(isTokenExchange("v1/oauth2/token?e2e-mask=1")).toBe(true);
    expect(isTokenExchange("/v2/checkout/orders")).toBe(false);
  });

  it("refuses ending a token too: its Basic pair and its token are not in the log (#1024)", () => {
    expect(isTokenExchange("/v1/oauth2/token/terminate")).toBe(true);
    expect(isTokenExchange("v1/oauth2/token/terminate?x=1")).toBe(true);
    expect(isTokenExchange("/v1/oauth2/token/other")).toBe(false);
  });
});
