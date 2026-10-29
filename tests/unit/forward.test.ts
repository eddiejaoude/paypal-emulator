/**
 * The shared webhook-forwarding client (lib/forward.ts).
 *
 * One implementation of "POST this body to the developer's app with a 5s
 * ceiling and record what happened" serves the tunnel route, the retry
 * endpoint and the emulator. What is pinned here: the PayPal signature
 * headers cross unchanged (so the app can verify for itself), PayPal Emulator's marker
 * is always present, a non-2xx is a recorded refusal (not an exception), the
 * 5s ceiling fires and is classified as a timeout, and a network error is
 * recorded as an attempt with its message.
 *
 * `fetch` is stubbed; the module under test is not.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { at } from "../support/at";
import {
  fakeDelay,
  hangUntilAborted,
  recordFetch,
} from "../support/fetch-recorder";

import {
  buildForwardHeaders,
  deliveryOrder,
  FORWARD_TIMEOUT_MS,
  forwardToApp,
  receiverTimeoutSeconds,
  type DeliveryMode,
} from "@/lib/forward";
import { MASK, TRUNCATED_SUFFIX } from "@/lib/redact";

const MODES: DeliveryMode[] = [
  "normal",
  "duplicate",
  "out-of-order",
  "delayed",
  "dropped",
  "receiver-timeout",
  "stale-timestamp",
  "tampered-body",
  "invalid-signature",
];

const TARGET = "http://localhost:3000/api/paypal/webhook";
const BODY = JSON.stringify({ id: "WH-1", event_type: "X" });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("buildForwardHeaders", () => {
  const source = {
    "content-type": "application/json; charset=utf-8",
    "paypal-transmission-id": "TX-1",
    "paypal-transmission-sig": "SIG-1",
    "paypal-transmission-time": "2026-09-03T10:00:00Z",
    "paypal-cert-url": "https://api.sandbox.paypal.com/cert.pem",
    "paypal-auth-algo": "SHA256withRSA",
    // Things that must NOT be forwarded.
    host: "abc.trycloudflare.com",
    "cf-connecting-ip": "203.0.113.9",
    authorization: "Bearer leaked",
    cookie: "session=1",
  };

  it("passes the five PayPal signature headers through verbatim", () => {
    const headers = buildForwardHeaders(source, {}, null);
    expect(headers["paypal-transmission-id"]).toBe("TX-1");
    expect(headers["paypal-transmission-sig"]).toBe("SIG-1");
    expect(headers["paypal-transmission-time"]).toBe("2026-09-03T10:00:00Z");
    expect(headers["paypal-cert-url"]).toBe(
      "https://api.sandbox.paypal.com/cert.pem",
    );
    expect(headers["paypal-auth-algo"]).toBe("SHA256withRSA");
    expect(headers["content-type"]).toBe("application/json; charset=utf-8");
  });

  it("always adds PayPal Emulator's forwarded marker", () => {
    expect(
      buildForwardHeaders(source, {}, null)["x-paypal-emulator-forwarded"],
    ).toBe("1");
    expect(
      buildForwardHeaders({}, {}, null)["x-paypal-emulator-forwarded"],
    ).toBe("1");
  });

  it("forwards ONLY the allowlisted headers — hop-by-hop and sender headers stay behind", () => {
    const headers = buildForwardHeaders(source, {}, null);
    expect(Object.keys(headers).sort()).toEqual(
      [
        "content-type",
        "paypal-auth-algo",
        "paypal-cert-url",
        "paypal-transmission-id",
        "paypal-transmission-sig",
        "paypal-transmission-time",
        "x-paypal-emulator-forwarded",
      ].sort(),
    );
    expect(headers).not.toHaveProperty("host");
    expect(headers).not.toHaveProperty("authorization");
    expect(headers).not.toHaveProperty("cookie");
    expect(headers).not.toHaveProperty("cf-connecting-ip");
  });

  it("defaults a missing content-type to application/json and missing PayPal headers to empty strings", () => {
    const headers = buildForwardHeaders({}, {}, null);
    expect(headers["content-type"]).toBe("application/json");
    expect(headers["paypal-transmission-id"]).toBe("");
    expect(headers["paypal-transmission-sig"]).toBe("");
    expect(headers["paypal-transmission-time"]).toBe("");
    expect(headers["paypal-cert-url"]).toBe("");
    expect(headers["paypal-auth-algo"]).toBe("");
  });

  it("lets `extra` add markers and override defaults, and never mutates the source", () => {
    const before = { ...source };
    const headers = buildForwardHeaders(
      source,
      {
        "x-paypal-emulator-verification": "paypal-emulator-signed",
        "x-paypal-emulator-forwarded": "retry",
      },
      null,
    );
    expect(headers["x-paypal-emulator-verification"]).toBe(
      "paypal-emulator-signed",
    );
    expect(headers["x-paypal-emulator-forwarded"]).toBe("retry");
    expect(source).toEqual(before);
  });

  it("states the stored webhook id a real PayPal delivery cannot carry", () => {
    const headers = buildForwardHeaders(source, {}, "WH-STORED");
    expect(headers["x-paypal-emulator-webhook-id"]).toBe("WH-STORED");
  });

  it("prefers the stored webhook id over a source header claiming another", () => {
    // They can only disagree when a sender invented the header: PayPal Emulator
    // verified against the stored id, so that is what the signature covers.
    const headers = buildForwardHeaders(
      { ...source, "x-paypal-emulator-webhook-id": "WH-CLAIMED" },
      {},
      "WH-STORED",
    );
    expect(headers["x-paypal-emulator-webhook-id"]).toBe("WH-STORED");
  });

  it("keeps the source webhook id when nothing was stored, as the emulator sends", () => {
    const headers = buildForwardHeaders(
      {
        ...source,
        "x-paypal-emulator-webhook-id": "WH-MOCK-EP-EMULATOR",
      },
      {},
      null,
    );
    expect(headers["x-paypal-emulator-webhook-id"]).toBe("WH-MOCK-EP-EMULATOR");
  });

  it("omits the webhook id when neither source states one", () => {
    // A legacy row has no stored id. Inventing one would only produce a
    // signature failure at the receiver, so the header stays absent.
    expect(buildForwardHeaders(source, {}, null)).not.toHaveProperty(
      "x-paypal-emulator-webhook-id",
    );
  });
});

describe("forwardToApp", () => {
  it("POSTs the body and headers to the target and records a 2xx as accepted", async () => {
    const calls = recordFetch(() => new Response("ok", { status: 200 }));
    const headers = buildForwardHeaders(
      { "paypal-transmission-id": "TX-1" },
      {},
      null,
    );

    const result = await forwardToApp(TARGET, headers, BODY);

    expect(calls).toHaveLength(1);
    expect(at(calls, 0).url).toBe(TARGET);
    expect(at(calls, 0).init.method).toBe("POST");
    expect(at(calls, 0).init.body).toBe(BODY);
    expect(at(calls, 0).init.headers).toEqual(headers);
    expect(at(calls, 0).init.cache).toBe("no-store");
    expect(at(calls, 0).init.signal).toBeInstanceOf(AbortSignal);

    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    expect(result.attempt.status).toBe(200);
    expect(result.attempt.targetUrl).toBe(TARGET);
    expect(result.attempt.error).toBeUndefined();
    expect(result.attempt.latencyMs).toBeGreaterThanOrEqual(0);
    expect(Number.isNaN(Date.parse(result.attempt.timestamp))).toBe(false);
  });

  it("treats every 2xx as accepted", async () => {
    for (const status of [200, 201, 202, 204]) {
      recordFetch(() => new Response(null, { status }));
      const result = await forwardToApp(TARGET, {}, BODY);
      expect(result.ok, String(status)).toBe(true);
      expect(result.status).toBe(status);
    }
  });

  it("records a non-2xx as a refused attempt WITH its status, without throwing", async () => {
    for (const status of [301, 400, 401, 403, 404, 422, 500, 502, 503]) {
      recordFetch(() => new Response("no", { status }));
      const result = await forwardToApp(TARGET, {}, BODY);
      expect(result.ok, String(status)).toBe(false);
      expect(result.status).toBe(status);
      expect(result.attempt.status).toBe(status);
      // A refusal is not an error — the app answered.
      expect(result.attempt.error).toBeUndefined();
      expect(result.attempt.targetUrl).toBe(TARGET);
    }
  });

  it("measures latency from before the request to after the response", async () => {
    vi.useFakeTimers();
    recordFetch(async () => {
      await fakeDelay(1_234);
      return new Response(null, { status: 200 });
    });
    const pending = forwardToApp(TARGET, {}, BODY);
    await vi.advanceTimersByTimeAsync(1_234);
    const result = await pending;
    expect(result.attempt.latencyMs).toBe(1_234);
  });

  it("aborts after 5 seconds and classifies the abort as a timeout", async () => {
    vi.useFakeTimers();
    expect(FORWARD_TIMEOUT_MS).toBe(5_000);

    let aborted = false;
    recordFetch(({ init }) =>
      hangUntilAborted(init.signal!, () => (aborted = true)),
    );

    const pending = forwardToApp(TARGET, {}, BODY);
    await vi.advanceTimersByTimeAsync(FORWARD_TIMEOUT_MS - 1);
    expect(aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(aborted).toBe(true);

    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.status).toBeNull();
    expect(result.attempt.status).toBeNull();
    expect(result.attempt.error).toBe("Request timed out after 5s");
    expect(result.attempt.latencyMs).toBe(FORWARD_TIMEOUT_MS);
    expect(result.attempt.targetUrl).toBe(TARGET);
  });

  it("aborts at a shorter deadline when one is given, and names it", async () => {
    // The receiver-timeout fault case (#359): the request must be cut off at
    // the chosen deadline, not left running to the ordinary ceiling.
    vi.useFakeTimers();
    let aborted = false;
    recordFetch(({ init }) =>
      hangUntilAborted(init.signal!, () => (aborted = true)),
    );

    const pending = forwardToApp(TARGET, {}, BODY, 2_000);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(aborted).toBe(true);

    const result = await pending;
    expect(result.timedOut).toBe(true);
    expect(result.attempt.error).toBe("Request timed out after 2s");
    expect(result.attempt.latencyMs).toBe(2_000);
  });

  it("does not abort a response that arrives inside the ceiling", async () => {
    vi.useFakeTimers();
    let aborted = false;
    recordFetch(async ({ init }) => {
      init.signal!.addEventListener("abort", () => (aborted = true));
      await fakeDelay(100);
      return new Response(null, { status: 200 });
    });
    const pending = forwardToApp(TARGET, {}, BODY);
    await vi.advanceTimersByTimeAsync(100);
    const result = await pending;
    // Run past the ceiling: the timer must have been cleared.
    await vi.advanceTimersByTimeAsync(FORWARD_TIMEOUT_MS);
    expect(aborted).toBe(false);
    expect(result.ok).toBe(true);
  });

  it("records a network error as an attempt carrying the error message", async () => {
    recordFetch(() => {
      throw new TypeError("fetch failed: ECONNREFUSED 127.0.0.1:3000");
    });
    const result = await forwardToApp(TARGET, {}, BODY);
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(false);
    expect(result.status).toBeNull();
    expect(result.attempt.status).toBeNull();
    expect(result.attempt.error).toBe(
      "fetch failed: ECONNREFUSED 127.0.0.1:3000",
    );
    expect(result.attempt.targetUrl).toBe(TARGET);
  });

  it("does not call a transport error a timeout because its text says abort", async () => {
    // Only PayPal Emulator's own deadline is a timeout. A connection the app aborted
    // is the app's answer, and must read as the transport error it was.
    recordFetch(() => {
      throw new Error("socket connection aborted by peer");
    });
    const result = await forwardToApp(TARGET, {}, BODY);
    expect(result.timedOut).toBe(false);
    expect(result.attempt.error).toBe("socket connection aborted by peer");
  });

  it("falls back to a generic message when the thrown value is not an Error", async () => {
    recordFetch(() => {
      throw "boom";
    });
    const result = await forwardToApp(TARGET, {}, BODY);
    expect(result.ok).toBe(false);
    expect(result.attempt.error).toBe("Network error");
  });
});

/**
 * The handler's answer on each attempt (#1220), against a real local HTTP
 * server rather than a stubbed fetch: the cap, the deadline and the stream
 * reads are behaviour of the body stream itself, which a canned Response
 * does not have.
 */
describe("forwardToApp records the handler's answer", () => {
  const servers: Server[] = [];

  async function close(server: Server): Promise<void> {
    const closed = Promise.withResolvers<void>();
    server.closeAllConnections();
    server.close(() => closed.resolve());
    await closed.promise;
  }

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(close));
  });

  /** A handler on a free loopback port; resolves to its URL. */
  async function handler(
    answer: (req: IncomingMessage, res: ServerResponse) => void,
  ): Promise<string> {
    const server = createServer((req, res) => {
      // Drain the delivery first, as a real handler's body parser would.
      req.resume();
      req.on("end", () => answer(req, res));
    });
    servers.push(server);
    const listening = Promise.withResolvers<void>();
    server.listen(0, "127.0.0.1", listening.resolve);
    await listening.promise;
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
  }

  it("keeps a 500's JSON body, content type and headers", async () => {
    const url = await handler((_req, res) => {
      res.writeHead(500, {
        "content-type": "application/json",
        "content-length": "16",
      });
      res.end('{"error":"boom"}');
    });

    const result = await forwardToApp(url, {}, BODY);

    expect(result.ok).toBe(false);
    expect(result.attempt.status).toBe(500);
    expect(result.attempt.error).toBeUndefined();
    expect(result.attempt.response).toEqual({
      body: '{"error":"boom"}',
      truncated: false,
      contentType: "application/json",
      headers: {
        "content-type": "application/json",
        "content-length": "16",
      },
    });
  });

  it("stores the first 4096 bytes of a long body, and says it was cut", async () => {
    const url = await handler((_req, res) => {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("x".repeat(10 * 1024));
    });

    const { response } = (await forwardToApp(url, {}, BODY)).attempt;

    expect(response?.truncated).toBe(true);
    expect(response?.body).toBe(`${"x".repeat(4096)}${TRUNCATED_SUFFIX}`);
  });

  it("never splits a multi-byte character at the cut", async () => {
    // 4095 ASCII bytes, then a two-byte "é" straddling the 4096-byte cap.
    const url = await handler((_req, res) => {
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      res.end(`${"a".repeat(4095)}é${"b".repeat(5000)}`);
    });

    const { response } = (await forwardToApp(url, {}, BODY)).attempt;

    expect(response?.body).toBe(`${"a".repeat(4095)}${TRUNCATED_SUFFIX}`);
    expect(response?.body).not.toContain("\uFFFD");
  });

  it("masks credentials in the body, JSON or text, before it is stored", async () => {
    const bodies = [
      // Free text: an error page echoing the request.
      'token exchange said "access_token":"abc" for Authorization: Bearer xyz',
      // A JSON error object whose value names the credential.
      JSON.stringify({
        access_token: "abc",
        error: "Authorization: Bearer xyz rejected",
      }),
      // An HTML page, which no form or JSON rule claims.
      '<html><pre>Authorization: Bearer xyz\n"access_token":"abc"</pre></html>',
    ];
    for (const text of bodies) {
      const url = await handler((_req, res) => {
        res.writeHead(401, { "content-type": "text/html" });
        res.end(text);
      });
      const { response } = (await forwardToApp(url, {}, BODY)).attempt;
      expect(response?.body, text).toContain(MASK);
      expect(response?.body, text).not.toContain("abc");
      expect(response?.body, text).not.toContain("xyz");
    }
  });

  it("masks a secret the cap cut in half", async () => {
    // The token starts before the cap and runs past it, so the stored copy
    // ends inside the value with no closing quote for a rule to match.
    const url = await handler((_req, res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(
        `{"pad":"${"p".repeat(4060)}","access_token":"${"S".repeat(200)}"}`,
      );
    });

    const { response } = (await forwardToApp(url, {}, BODY)).attempt;

    expect(response?.truncated).toBe(true);
    expect(response?.body).not.toContain("SSS");
  });

  it("records only the listed headers, masked and capped", async () => {
    const url = await handler((_req, res) => {
      res.writeHead(500, {
        "content-type": "text/plain",
        "set-cookie": "session=secret-cookie",
        authorization: "Bearer echoed-token",
        "x-powered-by": "Express",
        "x-request-id": "r".repeat(300),
        "retry-after": "30",
        location:
          "https://user:hunter2@example.test/cb?state=s1&access_token=tok",
        "www-authenticate": 'Bearer realm="hook"',
      });
      res.end("no");
    });

    const { response } = (await forwardToApp(url, {}, BODY)).attempt;

    expect(Object.keys(response?.headers ?? {}).sort()).toEqual([
      // No content-length: writeHead without one answers chunked.
      "content-type",
      "location",
      "retry-after",
      "www-authenticate",
      "x-request-id",
    ]);
    expect(response?.headers["x-request-id"]).toBe("r".repeat(256));
    expect(response?.headers.location).toBe(
      `https://${MASK}@example.test/cb?state=s1&access_token=${MASK}`,
    );
    expect(JSON.stringify(response)).not.toContain("secret-cookie");
    expect(JSON.stringify(response)).not.toContain("echoed-token");
  });

  it("notes a body that is not text instead of storing it", async () => {
    const url = await handler((_req, res) => {
      res.writeHead(500, { "content-type": "image/png" });
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    });

    const { response } = (await forwardToApp(url, {}, BODY)).attempt;

    expect(response?.body).toBe("(non-text body, not stored)");
    expect(response?.truncated).toBe(false);
    expect(response?.contentType).toBe("image/png");
  });

  it("stores an empty body for a 204", async () => {
    const url = await handler((_req, res) => {
      res.writeHead(204);
      res.end();
    });

    const result = await forwardToApp(url, {}, BODY);

    expect(result.ok).toBe(true);
    expect(result.attempt.response).toEqual({
      body: "",
      truncated: false,
      headers: {},
    });
  });

  it("keeps the status of a handler that stalls its body past the deadline", async () => {
    const url = await handler((_req, res) => {
      res.writeHead(500, { "content-type": "text/plain" });
      // Headers and a first chunk go out, then the handler never finishes.
      res.write("partial stack trace");
    });

    const result = await forwardToApp(url, {}, BODY, 300);

    expect(result.status).toBe(500);
    expect(result.timedOut).toBe(false);
    expect(result.attempt.status).toBe(500);
    expect(result.attempt.error).toBeUndefined();
    expect(result.attempt.response?.truncated).toBe(true);
    expect(result.attempt.response?.body).toBe(
      `partial stack trace${TRUNCATED_SUFFIX}`,
    );
  });

  it("records a refused connection with no answer", async () => {
    // A port that was listening a moment ago and is not now.
    const url = await handler((_req, res) => res.end());
    await Promise.all(servers.splice(0).map(close));

    const result = await forwardToApp(url, {}, BODY);

    expect(result.attempt.status).toBeNull();
    expect(result.attempt.error).toBeTruthy();
    expect(result.attempt.response).toBeUndefined();
  });
});

describe("receiverTimeoutSeconds", () => {
  it.each<[string, number | undefined, number]>([
    ["a chosen deadline", 2, 2],
    ["the lower bound", 1, 1],
    ["below the lower bound", 0, 1],
    ["the ordinary ceiling", 5, 5],
    ["past the ordinary ceiling", 60, 5],
    ["a fraction, rounded", 2.6, 3],
    ["NaN, as the default", Number.NaN, 2],
    ["nothing, as the default", undefined, 2],
  ])("clamps %s", (_name, requested, expected) => {
    expect(receiverTimeoutSeconds(requested)).toBe(expected);
  });
});

/**
 * The unhappy-delivery sequencer. PayPal is at-least-once and unordered, and
 * PayPal Emulator's simulator was neither — so this is what makes an idempotency bug
 * reproducible offline instead of visible only in production (#40).
 */
describe("deliveryOrder", () => {
  const EVENTS = ["A", "B"] as const;

  it("sends each item once, in order, for a normal delivery", () => {
    expect(deliveryOrder(EVENTS, "normal")).toEqual(["A", "B"]);
  });

  it("treats a delayed delivery as a normal one — the delay is the change", () => {
    expect(deliveryOrder(EVENTS, "delayed")).toEqual(["A", "B"]);
  });

  it("sends every item twice, back to back, for a duplicate delivery", () => {
    expect(deliveryOrder(EVENTS, "duplicate")).toEqual(["A", "A", "B", "B"]);
    expect(deliveryOrder(["A"], "duplicate")).toEqual(["A", "A"]);
  });

  it("sends the LAST event first when delivery is out of order", () => {
    expect(deliveryOrder(EVENTS, "out-of-order")).toEqual(["B", "A"]);
  });

  it("sends a fault case once, in order: the fault is in the delivery", () => {
    expect(deliveryOrder(["A"], "tampered-body")).toEqual(["A"]);
    expect(deliveryOrder(["A"], "dropped")).toEqual(["A"]);
  });

  it("never mutates what it was handed", () => {
    const input = ["A", "B"];
    deliveryOrder(input, "out-of-order");
    expect(input).toEqual(["A", "B"]);
  });

  it("has nothing to send when there is nothing to send", () => {
    for (const mode of MODES) expect(deliveryOrder([], mode)).toEqual([]);
  });
});
