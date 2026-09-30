/**
 * PayPal's `PayPal-Mock-Response` negative-testing header
 * (lib/emulator/failures.ts, over the table in lib/emulator/mock-codes.ts).
 *
 * The claim worth pinning is PARITY, not "an error came back": a code that
 * names a failure a magic amount already produces must answer with the very
 * same bytes, or the offline proof does not transfer to the sandbox — which
 * is the only reason to honour the header at all. Everything else here
 * guards the scoping PayPal documents: a code is honoured on the endpoints
 * its catalogue lists it under and nowhere else, so a request that works
 * here works against PayPal.
 *
 * https://developer.paypal.com/tools/sandbox/negative-testing/request-headers/
 */
import { describe, expect, it } from "vitest";

import { mockResponseFailure, scenarioFailure } from "@/lib/emulator/failures";
import {
  MOCK_CODES,
  mockCodesFor,
  mockCodeStatus,
  mockOperationFor,
  type MockOperation,
} from "@/lib/emulator/mock-codes";

/** The header exactly as PayPal's own curl example writes it. */
function mockHeader(code: string): Headers {
  return new Headers({
    "PayPal-Mock-Response": JSON.stringify({ mock_application_codes: code }),
  });
}

function bodyOf(response: { body: unknown }): Record<string, unknown> {
  return response.body as Record<string, unknown>;
}

/** Everything but `debug_id`, which PayPal mints fresh for every response. */
function comparable(response: { status: number; body: unknown }) {
  const { debug_id: _ignored, ...rest } = bodyOf(response);
  return { status: response.status, body: rest };
}

describe("mockOperationFor", () => {
  const ROUTES: Array<[string, string, MockOperation | null]> = [
    ["POST", "v2/checkout/orders", "orders.create"],
    ["GET", "v2/checkout/orders/ORD-1", "orders.get"],
    ["PATCH", "v2/checkout/orders/ORD-1", "orders.patch"],
    ["POST", "v2/checkout/orders/ORD-1/capture", "orders.capture"],
    ["POST", "v2/checkout/orders/ORD-1/authorize", "orders.authorize"],
    ["POST", "v2/payments/captures/CAP-1/refund", "payments.captures.refund"],
    ["GET", "v2/payments/refunds/REF-1", "payments.refunds.get"],
    [
      "POST",
      "v2/payments/authorizations/AUTH-1/void",
      "payments.authorizations.void",
    ],
    // PayPal's negative-testing page covers Orders v2 and Payments v2 only.
    ["POST", "v1/billing/subscriptions", null],
    ["POST", "v1/oauth2/token", null],
    ["GET", "v1/customer/disputes", null],
    // Right shape, wrong method.
    ["DELETE", "v2/checkout/orders/ORD-1", null],
  ];

  it.each(ROUTES)("maps %s /%s", (method, path, expected) => {
    expect(mockOperationFor(method, path.split("/"))).toBe(expected);
  });

  it("matches the method case-insensitively, as HTTP is", () => {
    expect(mockOperationFor("post", ["v2", "checkout", "orders"])).toBe(
      "orders.create",
    );
  });
});

describe("the header itself", () => {
  const CAPTURE = ["v2", "checkout", "orders", "ORD-1", "capture"];

  it("is ignored when absent", () => {
    expect(mockResponseFailure("POST", CAPTURE, new Headers())).toBe(null);
    expect(mockResponseFailure("POST", CAPTURE, undefined)).toBe(null);
  });

  it("is ignored when it is not the JSON object PayPal specifies", () => {
    for (const raw of ["INSTRUMENT_DECLINED", "{", "[]", "null", '{"x":1}']) {
      const headers = new Headers({ "PayPal-Mock-Response": raw });
      expect(mockResponseFailure("POST", CAPTURE, headers), raw).toBe(null);
    }
  });

  it("is read case-insensitively, as HTTP headers are", () => {
    const headers = new Headers({
      "paypal-mock-response":
        '{"mock_application_codes":"INSTRUMENT_DECLINED"}',
    });
    expect(mockResponseFailure("POST", CAPTURE, headers)?.status).toBe(422);
  });

  it("ignores a code that is not documented at all", () => {
    expect(
      mockResponseFailure("POST", CAPTURE, mockHeader("NOPE_NOT_REAL")),
    ).toBe(null);
  });

  it("ignores a real code on an endpoint PayPal does not document it for", () => {
    // ORDER_ALREADY_CAPTURED is a capture-only failure; authorize has its own.
    const authorize = ["v2", "checkout", "orders", "ORD-1", "authorize"];
    expect(
      mockResponseFailure(
        "POST",
        authorize,
        mockHeader("ORDER_ALREADY_CAPTURED"),
      ),
    ).toBe(null);
    expect(
      mockResponseFailure(
        "POST",
        CAPTURE,
        mockHeader("ORDER_ALREADY_CAPTURED"),
      ),
    ).not.toBe(null);
  });
});

describe("header parity with the magic amounts", () => {
  const CAPTURE = ["v2", "checkout", "orders", "ORD-1", "capture"];

  /** The three codes that name a scenario an amount can also produce. */
  const PARITY: Array<
    [code: string, scenario: Parameters<typeof scenarioFailure>[0]]
  > = [
    ["INSTRUMENT_DECLINED", "instrument_declined"],
    ["RATE_LIMIT_REACHED", "rate_limit"],
    ["INTERNAL_SERVER_ERROR", "server_error"],
  ];

  it.each(PARITY)(
    "%s answers exactly what the %s amount answers",
    (code, scenario) => {
      const viaHeader = mockResponseFailure("POST", CAPTURE, mockHeader(code));
      expect(viaHeader).not.toBe(null);
      expect(comparable(viaHeader!)).toEqual(
        comparable(scenarioFailure(scenario)),
      );
      expect(viaHeader!.headers).toEqual(scenarioFailure(scenario).headers);
    },
  );

  it("carries the statuses PayPal documents for those three", () => {
    const statuses = PARITY.map(
      ([code]) =>
        mockResponseFailure("POST", CAPTURE, mockHeader(code))!.status,
    );
    expect(statuses).toEqual([422, 429, 500]);
  });

  it("keeps the Retry-After a 429 is only useful with", () => {
    const throttled = mockResponseFailure(
      "POST",
      CAPTURE,
      mockHeader("RATE_LIMIT_REACHED"),
    )!;
    expect(throttled.headers?.["Retry-After"]).toBe("1");
  });
});

describe("the documented envelopes", () => {
  const CAPTURE = ["v2", "checkout", "orders", "ORD-1", "capture"];
  const CREATE = ["v2", "checkout", "orders"];
  const PATCH = ["v2", "checkout", "orders", "ORD-1"];

  it("answers a 422 issue in PayPal's UNPROCESSABLE_ENTITY envelope", () => {
    const response = mockResponseFailure(
      "POST",
      CAPTURE,
      mockHeader("DUPLICATE_INVOICE_ID"),
    )!;
    expect(response.status).toBe(422);
    const body = bodyOf(response);
    expect(body.name).toBe("UNPROCESSABLE_ENTITY");
    expect(body.details).toEqual([
      {
        issue: "DUPLICATE_INVOICE_ID",
        description: expect.stringContaining("Duplicate Invoice ID detected."),
      },
    ]);
    // PayPal stamps every error with one, and support asks for it.
    expect(String(body.debug_id)).toMatch(/^mock-/);
  });

  it("answers a schema issue in the same 400 the emulator's own validation sends", () => {
    const response = mockResponseFailure(
      "POST",
      CREATE,
      mockHeader("MISSING_REQUIRED_PARAMETER"),
    )!;
    expect(response.status).toBe(400);
    expect(bodyOf(response).name).toBe("INVALID_REQUEST");
  });

  it("answers the non-422 envelopes with their own status and name", () => {
    const cases: Array<[string, string[], number, string]> = [
      ["INVALID_RESOURCE_ID", PATCH, 404, "RESOURCE_NOT_FOUND"],
      ["PERMISSION_DENIED", CREATE, 403, "NOT_AUTHORIZED"],
      ["INVALID_ACCOUNT_STATUS", CREATE, 401, "AUTHENTICATION_FAILURE"],
      ["PREVIOUS_REQUEST_IN_PROGRESS", CREATE, 409, "RESOURCE_CONFLICT"],
    ];
    for (const [code, segments, status, name] of cases) {
      const method = segments === PATCH ? "PATCH" : "POST";
      const response = mockResponseFailure(method, segments, mockHeader(code))!;
      expect(response.status, code).toBe(status);
      expect(bodyOf(response).name, code).toBe(name);
      expect(bodyOf(response).details, code).toEqual([
        { issue: code, description: expect.any(String) },
      ]);
    }
  });
});

describe("mockCodeStatus", () => {
  /** One concrete request path per documented operation. */
  const SEGMENTS: Record<MockOperation, [method: string, path: string]> = {
    "orders.create": ["POST", "v2/checkout/orders"],
    "orders.get": ["GET", "v2/checkout/orders/ORD-1"],
    "orders.patch": ["PATCH", "v2/checkout/orders/ORD-1"],
    "orders.authorize": ["POST", "v2/checkout/orders/ORD-1/authorize"],
    "orders.capture": ["POST", "v2/checkout/orders/ORD-1/capture"],
    "payments.authorizations.get": ["GET", "v2/payments/authorizations/A-1"],
    "payments.authorizations.capture": [
      "POST",
      "v2/payments/authorizations/A-1/capture",
    ],
    "payments.authorizations.void": [
      "POST",
      "v2/payments/authorizations/A-1/void",
    ],
    "payments.captures.get": ["GET", "v2/payments/captures/C-1"],
    "payments.captures.refund": ["POST", "v2/payments/captures/C-1/refund"],
    "payments.refunds.get": ["GET", "v2/payments/refunds/R-1"],
  };

  // The API Explorer states this status BEFORE the call is made
  // (lib/sandbox-scenarios.ts), so the promise has to be the answer the
  // emulator really sends, for every code on every endpoint it is offered on.
  it("promises the status the emulator answers, for every code on every documented endpoint", () => {
    for (const [code, entry] of Object.entries(MOCK_CODES)) {
      for (const operation of entry.operations) {
        const [method, path] = SEGMENTS[operation];
        const answer = mockResponseFailure(
          method,
          path.split("/"),
          mockHeader(code),
        );
        expect(answer?.status, `${code} on ${operation}`).toBe(
          mockCodeStatus(entry),
        );
      }
    }
  });
});

describe("mockCodesFor", () => {
  it("lists the codes each operation honours, sorted", () => {
    const capture = mockCodesFor("orders.capture");
    expect(capture).toEqual([...capture].sort());
    expect(capture).toContain("INSTRUMENT_DECLINED");
    expect(capture).toContain("ORDER_NOT_APPROVED");
    expect(capture).not.toContain("ORDER_ALREADY_AUTHORIZED");
  });

  it("gives every documented operation something to simulate", () => {
    const operations: MockOperation[] = [
      "orders.create",
      "orders.get",
      "orders.patch",
      "orders.authorize",
      "orders.capture",
      "payments.authorizations.get",
      "payments.authorizations.capture",
      "payments.authorizations.void",
      "payments.captures.get",
      "payments.captures.refund",
      "payments.refunds.get",
    ];
    for (const operation of operations) {
      expect(mockCodesFor(operation).length, operation).toBeGreaterThan(0);
    }
  });

  it("offers the cross-API codes everywhere and the scoped ones only where documented", () => {
    // A read cannot decline an instrument, but any call can be throttled.
    expect(mockCodesFor("orders.get")).toContain("RATE_LIMIT_REACHED");
    expect(mockCodesFor("orders.get")).not.toContain("INSTRUMENT_DECLINED");
    expect(mockCodesFor("payments.captures.refund")).toContain(
      "REFUND_AMOUNT_EXCEEDED",
    );
    expect(mockCodesFor("orders.capture")).not.toContain(
      "REFUND_AMOUNT_EXCEEDED",
    );
  });
});
