/**
 * The HAR and Postman exports of recorded requests.
 *
 * Two contracts, and the second is the important one:
 *
 *   1. SHAPE — a HAR that devtools refuses to open, or a collection Postman
 *      will not import, is a broken feature that no screenshot reveals. So
 *      the required keys of HAR 1.2 (log.version/creator/entries, and per
 *      entry request/response/cache/timings with `timings` summing to `time`)
 *      and of Postman v2.1 (info.schema, item[].request.url) are asserted
 *      here rather than eyeballed.
 *   2. REDACTION — an export is a file that leaves the machine, often into a
 *      support ticket. These tests plant a real-looking bearer token, a
 *      client secret and a card number in the recorded exchange and assert
 *      that NONE of them survive into either export, in any field.
 */

import { describe, expect, it } from "vitest";
import type { ApiLogEntry } from "@/lib/api-log-store";
import { buildHar, exportFileName } from "@/lib/har";
import {
  buildPostmanCollection,
  CLIENT_ID_VARIABLE,
  CLIENT_SECRET_VARIABLE,
  TOKEN_VARIABLE,
} from "@/lib/postman";
import { MASK } from "@/lib/redact";
import { at } from "../support/at";

const ORIGIN = "http://localhost:2999";
const TOKEN = "A21AAJ-real-bearer-token-value";
const SECRET = "EL1tVxAjhT7c-real-client-secret";
const CARD = "4111111111111111";
const ACCOUNT = "123456789";
const ROUTING = "021000021";
const IBAN = "DE89370400440532013000";

function entry(over: Partial<ApiLogEntry> = {}): ApiLogEntry {
  return {
    id: "req-1",
    method: "POST",
    path: "/v2/checkout/orders?page=2",
    status: 201,
    durationMs: 42,
    target: "emulator",
    debugId: "mock-abc123",
    requestHeaders: {
      authorization: `Bearer ${MASK}`,
      "content-type": "application/json",
      "paypal-request-id": "idem-1",
    },
    requestBody: JSON.stringify({
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "USD", value: "12.34" } }],
    }),
    responseBody: JSON.stringify({ id: "ORD-1", status: "CREATED" }),
    createdAt: "2026-03-17T14:23:45.000Z",
    ...over,
  };
}

/** A row that (wrongly) still holds credentials — the export must catch it. */
function leakyEntry(): ApiLogEntry {
  return entry({
    id: "req-leak",
    path: "/v1/oauth2/token",
    requestHeaders: {
      authorization: `Basic ${Buffer.from(`id:${SECRET}`).toString("base64")}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    requestBody: `grant_type=client_credentials&client_secret=${SECRET}`,
    responseBody: JSON.stringify({
      access_token: TOKEN,
      token_type: "Bearer",
      expires_in: 32400,
    }),
  });
}

/** An ACH/SEPA exchange: bank coordinates leave the machine in an export too. */
function bankEntry(): ApiLogEntry {
  return entry({
    id: "req-bank",
    requestBody: JSON.stringify({
      payment_source: {
        bank: {
          ach_debit: { account_number: ACCOUNT, routing_number: ROUTING },
          sepa_debit: { iban: IBAN },
        },
      },
    }),
  });
}

describe("buildHar — shape", () => {
  it("is a HAR 1.2 log devtools can open", () => {
    const har = buildHar([entry()], { origin: ORIGIN, version: "0.1.0" });

    expect(har.log.version).toBe("1.2");
    expect(har.log.creator).toEqual({
      name: "PayPal Emulator",
      version: "0.1.0",
    });
    expect(har.log.entries).toHaveLength(1);

    const first = at(har.log.entries, 0);
    expect(first.startedDateTime).toBe("2026-03-17T14:23:45.000Z");
    expect(first.request.method).toBe("POST");
    expect(first.request.url).toBe(
      "http://localhost:2999/api/paypal/v2/checkout/orders?page=2",
    );
    // The query string is broken out as well as kept in the URL.
    expect(first.request.queryString).toEqual([{ name: "page", value: "2" }]);
    expect(first.request.postData?.mimeType).toBe("application/json");
    expect(first.response.status).toBe(201);
    expect(first.response.statusText).toBe("Created");
    expect(first.response.content.text).toContain("ORD-1");
    expect(first.cache).toEqual({});
    // HAR's own invariant: the timings must add up to `time`.
    const { send, wait, receive } = first.timings;
    expect(send + wait + receive).toBe(first.time);
    expect(first.time).toBe(42);
  });

  it("carries PayPal Emulator's own facts in a _-prefixed field, as the spec requires", () => {
    const first = at(
      buildHar([entry()], { origin: ORIGIN, version: "0.1.0" }).log.entries,
      0,
    );
    expect(first._paypal_emulator).toEqual({
      target: "emulator",
      debugId: "mock-abc123",
      logId: "req-1",
    });
    expect(first.response.headers).toEqual([
      { name: "paypal-debug-id", value: "mock-abc123" },
    ]);
  });

  it("orders entries oldest first — a HAR reads as the session", () => {
    const har = buildHar(
      [
        entry({ id: "b", createdAt: "2026-03-17T14:30:00.000Z" }),
        entry({ id: "a", createdAt: "2026-03-17T14:00:00.000Z" }),
      ],
      { origin: ORIGIN, version: "0.1.0" },
    );
    expect(har.log.entries.map((e) => e._paypal_emulator.logId)).toEqual([
      "a",
      "b",
    ]);
  });

  it("records a network failure without inventing a status text", () => {
    const first = at(
      buildHar(
        [
          entry({
            status: 0,
            responseBody: "fetch failed",
            debugId: undefined,
          }),
        ],
        { origin: ORIGIN, version: "0.1.0" },
      ).log.entries,
      0,
    );
    expect(first.response.status).toBe(0);
    expect(first.response.statusText).toBe("");
    expect(first.response.headers).toEqual([]);
    expect(first._paypal_emulator.debugId).toBeUndefined();
  });

  it("omits postData for a GET with no recorded body", () => {
    const first = at(
      buildHar([entry({ method: "GET", requestBody: "" })], {
        origin: ORIGIN,
        version: "0.1.0",
      }).log.entries,
      0,
    );
    expect(first.request.postData).toBeUndefined();
    expect(first.request.bodySize).toBe(0);
  });

  it("exports the answer headers a row recorded, and the debug id fallback for one that recorded none (#1220)", () => {
    const har = buildHar(
      [
        entry({
          id: "with-headers",
          createdAt: "2026-03-17T14:00:00.000Z",
          status: 429,
          responseHeaders: {
            "content-type": "application/json",
            "retry-after": "1",
          },
        }),
        entry({ id: "older", createdAt: "2026-03-17T14:30:00.000Z" }),
      ],
      { origin: ORIGIN, version: "0.1.0" },
    );
    expect(at(har.log.entries, 0).response.headers).toEqual([
      { name: "content-type", value: "application/json" },
      { name: "retry-after", value: "1" },
    ]);
    expect(at(har.log.entries, 1).response.headers).toEqual([
      { name: "paypal-debug-id", value: "mock-abc123" },
    ]);
  });

  it("states the recorded content type as the answer's mimeType, and JSON for a row that recorded none", () => {
    const har = buildHar(
      [
        entry({
          id: "html",
          createdAt: "2026-03-17T14:00:00.000Z",
          status: 502,
          responseHeaders: { "content-type": "text/html; charset=utf-8" },
          responseBody: "<html><body>Bad gateway</body></html>",
        }),
        entry({ id: "older", createdAt: "2026-03-17T14:30:00.000Z" }),
      ],
      { origin: ORIGIN, version: "0.1.0" },
    );
    expect(at(har.log.entries, 0).response.content.mimeType).toBe(
      "text/html; charset=utf-8",
    );
    expect(at(har.log.entries, 1).response.content.mimeType).toBe(
      "application/json",
    );
  });
});

describe("buildPostmanCollection — shape", () => {
  it("is a v2.1 collection with a runnable, variable-driven request", () => {
    const collection = buildPostmanCollection([entry()], {
      origin: ORIGIN,
      name: "Session",
    });

    expect(collection.info.schema).toBe(
      "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
    );
    expect(collection.info.name).toBe("Session");
    expect(collection.variable).toEqual([
      { key: "baseUrl", value: ORIGIN, type: "string" },
      { key: TOKEN_VARIABLE, value: "", type: "string" },
      { key: CLIENT_ID_VARIABLE, value: "", type: "string" },
      { key: CLIENT_SECRET_VARIABLE, value: "", type: "string" },
    ]);

    const item = at(collection.item, 0);
    expect(item.name).toBe("POST /v2/checkout/orders?page=2");
    expect(item.request.method).toBe("POST");
    expect(item.request.url.raw).toBe(
      "{{baseUrl}}/api/paypal/v2/checkout/orders?page=2",
    );
    expect(item.request.url.path).toEqual([
      "api",
      "paypal",
      "v2",
      "checkout",
      "orders",
    ]);
    expect(item.request.url.query).toEqual([{ key: "page", value: "2" }]);
    expect(item.request.body?.mode).toBe("raw");
    expect(item.request.body?.options.raw.language).toBe("json");
    // The description is where the recorded outcome survives — Postman has no
    // field for "what happened last time".
    expect(item.request.description).toContain("201");
    expect(item.request.description).toContain("mock-abc123");
    expect(item.response).toEqual([]);
  });

  it("substitutes the token variable for the redacted Authorization", () => {
    const item = at(
      buildPostmanCollection([entry()], { origin: ORIGIN, name: "Session" })
        .item,
      0,
    );
    expect(item.request.header).toContainEqual({
      key: "authorization",
      value: `Bearer {{${TOKEN_VARIABLE}}}`,
    });
    // Everything else is passed through as recorded.
    expect(item.request.header).toContainEqual({
      key: "paypal-request-id",
      value: "idem-1",
    });
    // A bearer request is not given the client credentials.
    expect(item.request.auth).toBeUndefined();
  });

  it.each(["Basic", "basic"])(
    "replays a redacted %s credential through the basic auth helper, never the token",
    (scheme) => {
      // A Basic credential is base64(client_id:secret) (RFC 7617), so the
      // token variable in its place is answered 401 (#705). Postman's helper
      // does the base64 itself, which a header variable cannot.
      const item = at(
        buildPostmanCollection(
          [
            entry({
              path: "/v1/oauth2/token",
              requestHeaders: {
                authorization: `${scheme} ${MASK}`,
                "content-type": "application/x-www-form-urlencoded",
              },
              requestBody: "grant_type=client_credentials",
            }),
          ],
          { origin: ORIGIN, name: "Session" },
        ).item,
        0,
      );
      expect(item.request.auth).toEqual({
        type: "basic",
        basic: [
          {
            key: "username",
            value: `{{${CLIENT_ID_VARIABLE}}}`,
            type: "string",
          },
          {
            key: "password",
            value: `{{${CLIENT_SECRET_VARIABLE}}}`,
            type: "string",
          },
        ],
      });
      // The recorded header is dropped, so it cannot override the helper.
      expect(item.request.header).toEqual([
        { key: "content-type", value: "application/x-www-form-urlencoded" },
      ]);
      expect(JSON.stringify(item)).not.toContain(TOKEN_VARIABLE);
    },
  );

  it("marks a form-encoded body as text, not JSON", () => {
    const item = at(
      buildPostmanCollection(
        [
          entry({
            requestBody: "grant_type=client_credentials",
            requestHeaders: {
              "content-type": "application/x-www-form-urlencoded",
            },
          }),
        ],
        { origin: ORIGIN, name: "Session" },
      ).item,
      0,
    );
    expect(item.request.body?.options.raw.language).toBe("text");
  });
});

describe("exports never carry a credential", () => {
  const leaky = leakyEntry();

  it("masks a bearer token, a client secret, a card number and bank coordinates in the HAR", () => {
    const json = JSON.stringify(
      buildHar(
        [
          leaky,
          entry({
            id: "req-card",
            requestBody: JSON.stringify({
              payment_source: { card: { number: CARD, security_code: "123" } },
            }),
          }),
          bankEntry(),
        ],
        { origin: ORIGIN, version: "0.1.0" },
      ),
    );

    expect(json).not.toContain(TOKEN);
    expect(json).not.toContain(SECRET);
    expect(json).not.toContain(CARD);
    expect(json).not.toContain(ACCOUNT);
    expect(json).not.toContain(ROUTING);
    expect(json).not.toContain(IBAN);
    expect(json).toContain(MASK);
    // What makes the exchange useful survives the masking.
    expect(json).toContain("expires_in");
    expect(json).toContain("grant_type=client_credentials");
  });

  it("masks the same values in a Postman collection", () => {
    const collection = buildPostmanCollection(
      [
        leaky,
        entry({
          id: "req-card",
          requestBody: JSON.stringify({
            payment_source: { card: { number: CARD } },
          }),
        }),
        bankEntry(),
      ],
      { origin: ORIGIN, name: "Session" },
    );
    const json = JSON.stringify(collection);

    expect(json).not.toContain(TOKEN);
    expect(json).not.toContain(SECRET);
    expect(json).not.toContain(CARD);
    expect(json).not.toContain(ACCOUNT);
    expect(json).not.toContain(ROUTING);
    expect(json).not.toContain(IBAN);
    // The Basic credential itself, which carries the secret base64-encoded,
    // becomes the client-credentials helper: never the recorded header and
    // never the token variable.
    expect(json).not.toContain(Buffer.from(`id:${SECRET}`).toString("base64"));
    const token = collection.item.find((item) =>
      item.name.includes("/v1/oauth2/token"),
    );
    expect(token?.request.auth?.type).toBe("basic");
    expect(token?.request.header).not.toContainEqual(
      expect.objectContaining({ key: "authorization" }),
    );
  });
});

describe("exportFileName", () => {
  it("is filesystem-safe and sorts by time", () => {
    const at = new Date("2026-03-17T14:23:45.678Z");
    expect(exportFileName("har", at)).toBe(
      "paypal-emulator-requests-2026-03-17T14-23-45-678Z.har",
    );
    expect(exportFileName("postman_collection.json", at)).not.toContain(":");
  });
});

describe("the caller's User-Agent and assertion claims (#1243)", () => {
  it("leave both exports exactly as they were", () => {
    // Kept in columns of their own so a replay or an export never sends a
    // header the proxy then drops.
    const plain = entry();
    const withCaller = entry({
      userAgent: "PayPal-Node-SDK/1.0",
      authAssertion: { alg: "none", signed: false, payer_id: "P1" },
    });
    const har = { origin: ORIGIN, version: "0.0.0" };
    const postman = { origin: ORIGIN, name: "Session" };
    expect(buildHar([withCaller], har)).toEqual(buildHar([plain], har));
    expect(buildPostmanCollection([withCaller], postman)).toEqual(
      buildPostmanCollection([plain], postman),
    );
  });
});
