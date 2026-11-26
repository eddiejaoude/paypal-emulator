import { describe, expect, it } from "vitest";
import {
  catalogExplanation,
  errorBodyMessage,
  explainPayPalError,
  isLegacyPaymentsV1Path,
  PAYMENTS_V1_UPGRADE_GUIDE,
  paymentsV1Resource,
  showsLegacyPaymentsV1Chip,
  isLegacyPaymentsV1Segments,
  linksSandboxStatus,
  paypalDebugId,
  bodyDebugId,
} from "@/lib/paypal-errors";
import { notFound } from "@/lib/emulator/wire";
import { at } from "../support/at";

const body = (obj: unknown) => JSON.stringify(obj);

describe("explainPayPalError", () => {
  it("returns nothing for successful responses", () => {
    expect(explainPayPalError(200, body({ id: "x" }))).toEqual([]);
    expect(explainPayPalError(204, "")).toEqual([]);
  });

  it("explains details[].issue codes (the emulator's 422 shape)", () => {
    const out = explainPayPalError(
      422,
      body({
        name: "UNPROCESSABLE_ENTITY",
        details: [{ issue: "INSTRUMENT_DECLINED", description: "declined" }],
        debug_id: "mock-1",
      }),
    );
    expect(out).toHaveLength(1);
    expect(at(out, 0).code).toBe("INSTRUMENT_DECLINED");
    expect(at(out, 0).meaning).toMatch(/funding source/);
    expect(at(out, 0).fix).toMatch(/Restart the approval/);
    expect(at(out, 0).docsUrl).toMatch(/^https:\/\/developer\.paypal\.com\//);
  });

  it("explains top-level names when no detail matches", () => {
    const out = explainPayPalError(
      404,
      body({ name: "RESOURCE_NOT_FOUND", message: "Order X not found" }),
    );
    expect(at(out, 0).code).toBe("RESOURCE_NOT_FOUND");
    expect(at(out, 0).cause).toMatch(/environment/);
  });

  it("explains OAuth's error shape", () => {
    const out = explainPayPalError(
      401,
      body({
        error: "invalid_client",
        error_description: "Client Authentication failed",
      }),
    );
    expect(at(out, 0).code).toBe("invalid_client");
    expect(at(out, 0).fix).toMatch(/Apps & Credentials/);
  });

  it("dedupes repeated codes and explains multiple distinct issues", () => {
    const out = explainPayPalError(
      422,
      body({
        name: "UNPROCESSABLE_ENTITY",
        details: [
          { issue: "ORDER_NOT_APPROVED" },
          { issue: "ORDER_NOT_APPROVED" },
          { issue: "ACTION_DOES_NOT_MATCH_INTENT" },
        ],
      }),
    );
    expect(out.map((e) => e.code)).toEqual([
      "ORDER_NOT_APPROVED",
      "ACTION_DOES_NOT_MATCH_INTENT",
    ]);
  });

  it("falls back to an HTTP-status explanation for unknown codes", () => {
    const out = explainPayPalError(
      422,
      body({ name: "SOMETHING_BRAND_NEW", details: [{ issue: "NEVER_SEEN" }] }),
    );
    expect(out).toHaveLength(1);
    expect(at(out, 0).code).toBe("HTTP 422");
    expect(at(out, 0).fix).toMatch(/details\[\]\.issue/);
  });

  it("falls back cleanly for non-JSON bodies and 5xx", () => {
    const html = explainPayPalError(502, "<html>Bad Gateway</html>");
    expect(at(html, 0).code).toBe("HTTP 502");
    expect(at(html, 0).fix).toMatch(/PayPal-Request-Id/);
  });

  it("explains status 0 as a network failure (proxy never got a response)", () => {
    const out = explainPayPalError(0, "fetch failed");
    expect(at(out, 0).code).toBe("NO_RESPONSE");
    expect(at(out, 0).cause).toMatch(/emulator isn't running/);
  });

  it("covers every business-validation code the emulator can emit", () => {
    const emulatorIssues = [
      "ACTION_DOES_NOT_MATCH_INTENT",
      "AUTH_CAPTURE_CURRENCY_MISMATCH",
      "AUTHORIZATION_ALREADY_CAPTURED",
      "AUTHORIZATION_DENIED",
      "AUTHORIZATION_VOIDED",
      "CAPTURE_FULLY_REFUNDED",
      "DECIMAL_PRECISION",
      "DECIMALS_NOT_SUPPORTED",
      "DISPUTE_ALREADY_RESOLVED",
      "INSTRUMENT_DECLINED",
      "INVALID_PARAMETER_SYNTAX",
      "INVALID_RESOURCE_ID",
      "MAX_CAPTURE_AMOUNT_EXCEEDED",
      "MISSING_REQUIRED_PARAMETER",
      "ORDER_ALREADY_AUTHORIZED",
      "ORDER_ALREADY_CAPTURED",
      "ORDER_NOT_APPROVED",
      "PREVIOUSLY_CAPTURED",
      "REFUND_CAPTURE_CURRENCY_MISMATCH",
      "SUBSCRIPTION_STATUS_INVALID",
    ];
    for (const issue of emulatorIssues) {
      const out = explainPayPalError(422, body({ details: [{ issue }] }));
      expect(at(out, 0).code, issue).toBe(issue);
      expect(at(out, 0).meaning.length, issue).toBeGreaterThan(10);
      expect(at(out, 0).cause.length, issue).toBeGreaterThan(10);
      expect(at(out, 0).fix.length, issue).toBeGreaterThan(10);
    }
    // ...and the two named errors the failure simulator produces
    for (const name of ["RATE_LIMIT_REACHED", "INTERNAL_SERVICE_ERROR"]) {
      const out = explainPayPalError(
        name === "RATE_LIMIT_REACHED" ? 429 : 500,
        body({ name }),
      );
      expect(at(out, 0).code, name).toBe(name);
    }
  });
});

/**
 * The catalog is an object literal, so a bare index found Object's own
 * members: an issue named "constructor" came back as `{ code: "constructor" }`
 * with no meaning, cause or fix, and the inbox trusted it as an explanation
 * (#719).
 */
describe("catalogExplanation", () => {
  const INHERITED = ["constructor", "toString", "__proto__", "hasOwnProperty"];

  it("explains a code the catalog holds", () => {
    expect(catalogExplanation("INSTRUMENT_DECLINED")?.code).toBe(
      "INSTRUMENT_DECLINED",
    );
  });

  it.each(INHERITED)(
    "boundary: %s, a key every object inherits, has no explanation",
    (code) => {
      expect(catalogExplanation(code)).toBeUndefined();
    },
  );

  it.each(INHERITED)(
    "boundary: an issue named %s falls back to the HTTP status",
    (issue) => {
      const out = explainPayPalError(422, body({ details: [{ issue }] }));
      expect(out.map((e) => e.code)).toEqual(["HTTP 422"]);
    },
  );
});

/**
 * Payments v1 (#1032): a path rule on whole segments, so the Payouts v1 routes
 * that share `/v1/payments` are never mistaken for it, and a 404 on it is
 * explained as the deprecated API rather than as the id its body blames.
 */
describe("isLegacyPaymentsV1Path", () => {
  it.each([
    ["/v1/payments/payment", "payment"],
    ["v1/payments/payment", "payment"],
    ["/v1/payments/payment/", "payment"],
    ["/v1/payments/payment/PAY-1AB23456CD789012E/execute", "payment"],
    ["/v1/payments/payment?count=10", "payment"],
    ["//v1/payments/payment", "payment"],
    ["/v1/payments/sale/8AB12345CD678901E/refund", "sale"],
    ["/v1/payments/authorization/2DC87612EK520411B/capture", "authorization"],
    ["/v1/payments/orders/O-3SP845109F051535C/do-void", "orders"],
    ["/v1/payments/capture/8F148933LY9388354", "capture"],
    ["/v1/payments/refund/1JU08902781691411", "refund"],
  ])("matches %s as the %s family", (path, resource) => {
    expect(paymentsV1Resource(path)).toBe(resource);
    expect(isLegacyPaymentsV1Path(path)).toBe(true);
  });

  it.each([
    ["Payouts v1 batches", "/v1/payments/payouts"],
    ["a Payouts v1 batch", "/v1/payments/payouts/5UXD2E8A7EBQJ"],
    ["a Payouts v1 item", "/v1/payments/payouts-item/8AELMXH8UB2P8"],
    ["a Payouts v1 item cancel", "/v1/payments/payouts-item/8AELMXH8/cancel"],
    ["a longer segment", "/v1/payments/paymentx"],
    ["a plural segment", "/v1/payments/payments"],
    ["a segment that only starts the same", "/v1/payments/sales/1"],
    ["another case", "/v1/payments/Payment"],
    ["another version", "/v2/payments/payment"],
    ["Payments v2", "/v2/payments/captures/8F148933LY9388354"],
    ["Orders v2", "/v2/checkout/orders"],
    ["the bare API root", "/v1/payments"],
    ["the router's catch-all example", "/v9/not/a/real/endpoint"],
    [
      "the family in the query only",
      "/v1/oauth2/token?next=/v1/payments/payment",
    ],
    ["an empty path", ""],
    ["a lone slash", "/"],
  ])("boundary: %s (%s) is not Payments v1", (_name, path) => {
    expect(paymentsV1Resource(path)).toBeUndefined();
    expect(isLegacyPaymentsV1Path(path)).toBe(false);
  });

  it("reads a percent-encoded segment as the emulator route does", () => {
    expect(paymentsV1Resource("/v1/payments/%70ayment")).toBe("payment");
    expect(paymentsV1Resource("/v1/%70ayments/sale/1")).toBe("sale");
  });

  it.each([
    ["a malformed escape", "/v1/payments/%E0%A4%A"],
    ["an escape that decodes to another name", "/v1/payments/%70ayouts"],
    ["a double-encoded segment", "/v1/payments/%2570ayment"],
  ])("boundary: %s (%s) is not Payments v1", (_name, path) => {
    expect(paymentsV1Resource(path)).toBeUndefined();
  });
});

describe("isLegacyPaymentsV1Segments", () => {
  it("matches the router's already-decoded segments", () => {
    expect(isLegacyPaymentsV1Segments(["v1", "payments", "payment"])).toBe(
      true,
    );
  });

  it.each([
    ["Payouts v1", ["v1", "payments", "payouts"]],
    ["a segment still holding an escape", ["v1", "payments", "%70ayment"]],
    ["too few segments", ["v1", "payments"]],
  ])("boundary: %s is not Payments v1", (_name, segments) => {
    expect(isLegacyPaymentsV1Segments(segments)).toBe(false);
  });
});

describe("explainPayPalError with a Payments v1 path", () => {
  /** The emulator's own unserved-route answer, exactly as the router builds it. */
  const unserved = body(
    notFound("No mock handler for POST /v1/payments/payment").body,
  );
  const emulator = (path: string) => ({ path, target: "emulator" });

  it.each(["emulator", "sandbox", "cassette"])(
    "explains a %s 404 on a v1 payment as Payments v1 once, linking the upgrade guide, with no id explanation",
    (target) => {
      const out = explainPayPalError(404, unserved, {
        path: "/v1/payments/payment",
        target,
      });
      expect(out).toHaveLength(1);
      expect(at(out, 0).code).toBe("Payments v1");
      expect(at(out, 0).meaning).toMatch(/deprecated Payments v1/);
      expect(at(out, 0).fix).toMatch(/\/v2\/checkout\/orders/);
      expect(at(out, 0).docsUrl).toBe(PAYMENTS_V1_UPGRADE_GUIDE);
      expect(out.map((e) => e.code)).not.toContain("INVALID_RESOURCE_ID");
      expect(out.map((e) => e.code)).not.toContain("RESOURCE_NOT_FOUND");
    },
  );

  it("points an emulator sale's fix at the subscription row's refund control", () => {
    const [sale] = explainPayPalError(
      404,
      unserved,
      emulator("/v1/payments/sale/8AB12345CD678901E/refund"),
    );
    expect(sale?.code).toBe("Payments v1");
    expect(sale?.fix).toMatch(/Refund last payment/);
    expect(sale?.fix).toMatch(/\/v2\/payments\/captures\/\{id\}\/refund/);
    const [payment] = explainPayPalError(
      404,
      unserved,
      emulator("/v1/payments/payment"),
    );
    expect(payment?.fix).not.toMatch(/Refund last payment/);
  });

  it("explains an emulator 404 on a v1 refund read as Payments v1", () => {
    const out = explainPayPalError(
      404,
      unserved,
      emulator("/v1/payments/refund/1JU08902781691411"),
    );
    expect(out.map((e) => e.code)).toEqual(["Payments v1"]);
  });

  it.each([
    ["a sandbox sale", "sandbox", "/v1/payments/sale/8AB12345CD678901E"],
    [
      "a sandbox sale refund",
      "sandbox",
      "/v1/payments/sale/8AB12345CD678901E/refund",
    ],
    ["a sandbox v1 refund", "sandbox", "/v1/payments/refund/1JU08902781691411"],
    ["a replayed sale", "cassette", "/v1/payments/sale/8AB12345CD678901E"],
    ["an unknown target's sale", "", "/v1/payments/sale/8AB12345CD678901E"],
  ])(
    "boundary: %s 404 keeps the id explanation, since current subscription code calls it",
    (_name, target, path) => {
      const out = explainPayPalError(404, unserved, { path, target });
      expect(out.map((e) => e.code)).toEqual([
        "INVALID_RESOURCE_ID",
        "RESOURCE_NOT_FOUND",
      ]);
    },
  );

  it.each([
    ["a longer segment", "/v1/payments/paymentx"],
    ["the router's catch-all example", "/v9/not/a/real/endpoint"],
    ["a Payouts v1 item", "/v1/payments/payouts-item/8AELMXH8UB2P8"],
  ])("boundary: a 404 on %s keeps the body's explanation", (_name, path) => {
    const out = explainPayPalError(404, unserved, emulator(path));
    expect(out.map((e) => e.code)).toEqual([
      "INVALID_RESOURCE_ID",
      "RESOURCE_NOT_FOUND",
    ]);
  });

  it("boundary: an unknown Orders v2 id keeps RESOURCE_NOT_FOUND", () => {
    const out = explainPayPalError(
      404,
      body({ name: "RESOURCE_NOT_FOUND", message: "Order X not found" }),
      emulator("/v2/checkout/orders/ORDER-NEVER-CREATED"),
    );
    expect(out.map((e) => e.code)).toEqual(["RESOURCE_NOT_FOUND"]);
  });

  it.each([400, 401, 422, 500])(
    "boundary: a %i on a v1 path is explained by its body, as before",
    (status) => {
      const sent = body({ name: "INTERNAL_SERVICE_ERROR" });
      const withPath = explainPayPalError(
        status,
        sent,
        emulator("/v1/payments/payment"),
      );
      expect(withPath).toEqual(explainPayPalError(status, sent));
      expect(withPath.map((e) => e.code)).not.toContain("Payments v1");
    },
  );

  it("boundary: a v1 call that got no response is still a network failure", () => {
    const out = explainPayPalError(
      0,
      "fetch failed",
      emulator("/v1/payments/payment"),
    );
    expect(out.map((e) => e.code)).toEqual(["NO_RESPONSE"]);
  });

  it("boundary: a successful v1 call explains nothing", () => {
    expect(
      explainPayPalError(
        201,
        body({ id: "PAY-1" }),
        emulator("/v1/payments/payment"),
      ),
    ).toEqual([]);
  });

  it("boundary: no request is the explanation it always was", () => {
    expect(explainPayPalError(404, unserved).map((e) => e.code)).toEqual([
      "INVALID_RESOURCE_ID",
      "RESOURCE_NOT_FOUND",
    ]);
  });
});

describe("showsLegacyPaymentsV1Chip", () => {
  it.each(["sandbox", "cassette"])(
    "chips a %s call that creates, reads or executes a v1 payment",
    (target) => {
      for (const path of [
        "/v1/payments/payment",
        "/v1/payments/payment/PAY-1AB23456CD789012E",
        "/v1/payments/payment/PAY-1AB23456CD789012E/execute",
      ]) {
        expect(showsLegacyPaymentsV1Chip(target, path), path).toBe(true);
      }
    },
  );

  it.each([
    [
      "a sale, which subscription payments still are",
      "sandbox",
      "/v1/payments/sale/8AB12345CD678901E",
    ],
    ["a sale refund", "sandbox", "/v1/payments/sale/8AB12345CD678901E/refund"],
    ["a v1 refund read", "sandbox", "/v1/payments/refund/1JU08902781691411"],
    ["a replayed sale", "cassette", "/v1/payments/sale/8AB12345CD678901E"],
    ["Orders v2", "sandbox", "/v2/checkout/orders"],
    ["Payouts v1", "sandbox", "/v1/payments/payouts"],
    [
      "the emulator, whose 404 explains itself",
      "emulator",
      "/v1/payments/payment",
    ],
    ["an unknown target", "", "/v1/payments/payment"],
  ])("boundary: %s is not chipped", (_name, target, path) => {
    expect(showsLegacyPaymentsV1Chip(target, path)).toBe(false);
  });
});

/**
 * The other register: the ONE sentence a surface quotes when the call was
 * answered and the answer said no (#431).
 *
 * Seven call sites had their own copy of this read before it was extracted,
 * and they had drifted: two looked at `message` only, one was still on `??`.
 * The rows below are the narrowing branches, not the wording: every caller's
 * own refusal sentence is asserted through the real action in
 * tests/unit/action-failure-copy.test.ts, because the plausible bug there is
 * a call site handing over its neighbor's sentence.
 */
describe("errorBodyMessage", () => {
  const REFUSAL =
    "The local emulator refused that action and gave no reason. Reload the " +
    "page, then try again.";

  it("happy path: the detail's description wins over the envelope message", () => {
    // PayPal's envelope `message` is its generic sentence for the whole class
    // of refusal; `details[0].description` is the rule that actually refused,
    // and quoting the generic one tells a developer nothing new.
    expect(
      errorBodyMessage(
        {
          name: "UNPROCESSABLE_ENTITY",
          message: "The requested action could not be performed.",
          details: [
            {
              issue: "PAYOUT_ITEM_NOT_CANCELLABLE",
              description: "not unclaimed",
            },
          ],
        },
        REFUSAL,
      ),
    ).toBe("not unclaimed");
  });

  it("happy path: the envelope message is quoted when there is no detail", () => {
    // The legacy v1 envelope: `details` present and EMPTY, the code in
    // `name` (lib/emulator/wire.ts `legacyRefusal`).
    expect(
      errorBodyMessage(
        {
          name: "INVALID_RESOURCE_ID",
          message: "Resource id is invalid",
          details: [],
        },
        REFUSAL,
      ),
    ).toBe("Resource id is invalid");
  });

  it.each([
    [
      "an empty description falls through to the message, where `??` passed it on",
      { message: "Resource id is invalid", details: [{ description: "" }] },
      "Resource id is invalid",
    ],
    [
      "an empty description AND an empty message reach the refusal",
      { message: "", details: [{ description: "" }] },
      REFUSAL,
    ],
    ["an empty message alone reaches the refusal", { message: "" }, REFUSAL],
    [
      "an empty details array falls through to the message",
      { message: "m", details: [] },
      "m",
    ],
    ["no body at all", undefined, REFUSAL],
    ["a null body", null, REFUSAL],
    ["a body that is not an object", "502 Bad Gateway", REFUSAL],
    ["a body that is an array", [{ description: "d" }], REFUSAL],
    [
      "a `details` that is not an array",
      { message: "m", details: { description: "d" } },
      "m",
    ],
    ["a detail that is not an object", { message: "m", details: ["d"] }, "m"],
    [
      "a description that is not a string",
      { message: "m", details: [{ description: 7 }] },
      "m",
    ],
    ["a message that is not a string", { message: 7 }, REFUSAL],
  ])("boundary: %s", (_label, body, expected) => {
    expect(errorBodyMessage(body, REFUSAL)).toBe(expected);
  });
});

describe("linksSandboxStatus (#1033)", () => {
  it.each([
    ["sandbox", 0],
    ["sandbox", 500],
    ["sandbox", 502],
    ["sandbox", 503],
    ["sandbox", 599],
  ])(
    "links PayPal's status page for a %s call answered %i",
    (target, status) => {
      expect(linksSandboxStatus(target, status)).toBe(true);
    },
  );

  it.each([
    ["sandbox", 499, "one below the 5xx range"],
    ["sandbox", 429, "a rate limit, which is the caller's to back off"],
    ["sandbox", 422, "a business refusal"],
    ["sandbox", 403, "a scope refusal"],
    ["sandbox", 200, "a success"],
    ["sandbox", Number.NaN, "a status that is not a number"],
    ["emulator", 500, "the emulator's own 5xx (a .59 amount)"],
    ["emulator", 0, "a stopped PayPal Emulator"],
    ["cassette", 503, "a replayed recording"],
    ["", 503, "no target recorded"],
  ])("boundary: no link for a %s call answered %d: %s", (target, status) => {
    expect(linksSandboxStatus(target, status)).toBe(false);
  });
});

describe("paypalDebugId (#852)", () => {
  it("prefers the header PayPal's support tooling indexes", () => {
    expect(
      paypalDebugId(new Headers({ "Paypal-Debug-Id": "from-header" }), {
        debug_id: "from-body",
      }),
    ).toBe("from-header");
    expect(
      paypalDebugId({ "paypal-debug-id": "from-record" }, { status: "OK" }),
    ).toBe("from-record");
  });

  it("falls back to the error envelope when the header is missing", () => {
    expect(paypalDebugId(new Headers(), { debug_id: "mock-ABC123" })).toBe(
      "mock-ABC123",
    );
  });

  it("boundary: an empty header falls back to the body", () => {
    expect(
      paypalDebugId(new Headers({ "paypal-debug-id": "" }), {
        debug_id: "mock-BODY",
      }),
    ).toBe("mock-BODY");
  });

  it("is null when neither carries one, rather than a fake id", () => {
    expect(paypalDebugId(new Headers(), { status: "CREATED" })).toBeNull();
    expect(paypalDebugId({}, null)).toBeNull();
  });
});

describe("bodyDebugId (#852)", () => {
  it("reads the error envelope's debug_id", () => {
    expect(bodyDebugId({ name: "X", debug_id: "mock-1" })).toBe("mock-1");
  });

  it.each([
    ["no body", null],
    ["a scalar", "debug_id"],
    ["a success with no debug_id", { id: "ORDER-1" }],
    ["an empty debug_id", { debug_id: "" }],
    ["a debug_id that is not a string", { debug_id: 42 }],
  ])("boundary: null for %s", (_label, body) => {
    expect(bodyDebugId(body)).toBeNull();
  });
});

describe("explaining a credential the emulator's pair caused (#1192)", () => {
  const INVALID_CLIENT = body({
    error: "invalid_client",
    error_description: "Client Authentication failed",
  });
  const AUTH_FAILURE = body({
    name: "AUTHENTICATION_FAILURE",
    message: "Authentication failed due to invalid authentication credentials.",
  });

  it("names the emulator pair when a sandbox exchange sent it", () => {
    const out = explainPayPalError(401, INVALID_CLIENT, {
      path: "/v1/oauth2/token",
      target: "sandbox",
      credentialKind: "emulator-pair",
    });
    expect(out).toHaveLength(1);
    expect(at(out, 0).code).toBe("invalid_client");
    expect(at(out, 0).cause).toBe(
      "Your app sent PayPal Emulator's paypal-emulator-mock pair, which only the local emulator accepts.",
    );
    expect(at(out, 0).fix).toBe(
      "Put your sandbox app's client id and secret in your app's .env, restart it, and mint a new token through the proxy.",
    );
    // The meaning and the docs are the catalog's: only the guess is replaced.
    expect(at(out, 0).meaning).toBe(
      "The OAuth token exchange rejected the client credentials.",
    );
  });

  it.each([
    ["no stamp", { path: "/v1/oauth2/token", target: "sandbox" }],
    [
      "a PayPal-shaped id",
      {
        path: "/v1/oauth2/token",
        target: "sandbox",
        credentialKind: "paypal-shaped" as const,
      },
    ],
    [
      "the emulator pair on a cassette",
      {
        path: "/v1/oauth2/token",
        target: "cassette",
        credentialKind: "emulator-pair" as const,
      },
    ],
    ["no request at all", undefined],
  ])("boundary: %s keeps the extended static cause", (_, request) => {
    const out = explainPayPalError(401, INVALID_CLIENT, request);
    expect(at(out, 0).cause).toBe(
      "Typo'd credentials, credentials from a production app rather than a sandbox one, or the emulator's paypal-emulator-mock pair still in your app's .env after switching to the sandbox.",
    );
    expect(at(out, 0).fix).toMatch(/Apps & Credentials/);
  });

  it("AUTHENTICATION_FAILURE names an emulator token sent to the sandbox, stamp or not", () => {
    for (const request of [
      undefined,
      {
        path: "/v2/checkout/orders",
        target: "sandbox",
        credentialKind: "emulator-pair" as const,
      },
    ]) {
      const out = explainPayPalError(401, AUTH_FAILURE, request);
      expect(at(out, 0).code).toBe("AUTHENTICATION_FAILURE");
      expect(at(out, 0).cause).toMatch(
        /, or a token the local emulator minted sent to PayPal's sandbox\.$/,
      );
    }
  });
});
