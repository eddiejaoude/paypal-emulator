/**
 * Spec-driven request validation — the pre-dispatch gate and the vendored
 * slices behind it.
 *
 * Two kinds of claim live here. The first is about the SLICES: that they are
 * PayPal's documents and not someone's summary of them — every pattern
 * compiles, every `$ref` resolves, every gated slice pins the 400 envelope the
 * emulator actually sends, and every router route has a contract. The second
 * is about the VALIDATOR: one case per spec family for the four things that
 * break an integration in sandbox — a missing field, a bad enum, a bad
 * currency, a field PayPal refuses — asserting the exact `details[]` entry,
 * because that is what an integration branches on.
 *
 * Nothing here reaches the database: the gate answers before dispatch, so
 * `specViolations` is the whole surface.
 */
import { describe, expect, it } from "vitest";
import {
  ALL_OPERATIONS,
  GATED_SPECS,
  VENDORED_SPECS,
  findOperation,
  specValidationFailure,
  specViolations,
} from "@/lib/emulator/openapi";
import { bodyViolations } from "@/lib/emulator/openapi/schema";
import type { Schema } from "@/lib/emulator/openapi/schema";
import type { ValidationDetail } from "@/lib/emulator/validate";
import {
  SAMPLE_EVENTS,
  SAMPLE_PLANS,
  SAMPLE_WEBHOOK_ENDPOINTS,
} from "@/lib/sample-ids";
import { at } from "../support/at";

const NO_QUERY = new URLSearchParams();

function violations(
  method: string,
  segments: string[],
  body: Record<string, unknown> = {},
  query = NO_QUERY,
): ValidationDetail[] {
  return specViolations(method, segments, body, query);
}

/** The vendored commit every slice must agree on. */
const PINNED_COMMIT = "90e8041ffe02d80c452d2b476bedd59a8d219bdc";

describe("the vendored slices", () => {
  it("all come from one pinned upstream commit", () => {
    expect(VENDORED_SPECS).toHaveLength(8);
    for (const spec of VENDORED_SPECS) {
      expect(spec.commit, spec.source).toBe(PINNED_COMMIT);
    }
  });

  it("pin the 400 envelope the emulator sends, or are not gated at all", () => {
    // `validationError` emits this envelope. A slice whose API answers with
    // something else must not be gated — see the slices' README on Disputes.
    for (const spec of GATED_SPECS) {
      expect(spec.invalidRequest, spec.source).toEqual({
        name: "INVALID_REQUEST",
        message:
          "Request is not well-formed, syntactically incorrect, or violates schema.",
      });
    }
    expect(GATED_SPECS).toHaveLength(7);
    expect(
      VENDORED_SPECS.filter((spec) => spec.invalidRequest === null).map(
        (spec) => spec.source,
      ),
    ).toEqual(["openapi/customer_disputes_v1.json"]);
  });

  it("resolve every $ref they contain", () => {
    for (const spec of VENDORED_SPECS) {
      const names = new Set(Object.keys(spec.components.schemas));
      const walk = (node: unknown): void => {
        if (Array.isArray(node)) return node.forEach(walk);
        if (!node || typeof node !== "object") return;
        for (const [key, value] of Object.entries(node)) {
          if (key === "$ref" && typeof value === "string") {
            expect(value.startsWith("#/components/schemas/"), value).toBe(true);
            expect(
              names.has(value.slice("#/components/schemas/".length)),
              `${spec.source} → ${value}`,
            ).toBe(true);
          }
          walk(value);
        }
      };
      walk(spec.paths);
      walk(spec.components.schemas);
    }
  });

  it("carry only patterns that compile, so no rule is silently skipped", () => {
    let patterns = 0;
    for (const spec of VENDORED_SPECS) {
      const walk = (node: unknown): void => {
        if (Array.isArray(node)) return node.forEach(walk);
        if (!node || typeof node !== "object") return;
        const record = node as Record<string, unknown>;
        if (typeof record.pattern === "string") {
          patterns++;
          expect(
            () => new RegExp(record.pattern as string),
            `${spec.source} → ${String(record.pattern)}`,
          ).not.toThrow();
        }
        Object.values(record).forEach(walk);
      };
      walk(spec.components.schemas);
    }
    // A refresh that dropped every pattern would pass the loop above.
    expect(patterns).toBeGreaterThan(100);
  });

  it("hold parameters to type, enum and bounds only — never to an id shape", () => {
    // PayPal's parameter patterns reject the readable ids the emulator mints
    // (`ORD-4KJ2M9` against Orders v2's `^[A-Z0-9]+$`), so the vendor script
    // drops them. If one ever survives, every emulator request 400s.
    for (const spec of VENDORED_SPECS) {
      for (const methods of Object.values(spec.paths)) {
        for (const operation of Object.values(methods)) {
          for (const parameter of operation.parameters) {
            expect(
              Object.keys(parameter.schema).sort(),
              `${spec.source} → ${parameter.name}`,
            ).toEqual(
              Object.keys(parameter.schema)
                .filter((key) =>
                  ["type", "enum", "minimum", "maximum"].includes(key),
                )
                .sort(),
            );
          }
        }
      }
    }
  });

  it("cover every route the router serves, or say why not", () => {
    // The router's own list, minus the two PayPal publishes no contract for
    // (the token exchange and the approve leg, both named in the test below)
    // and the four dispute routes, which are vendored but not gated. Every
    // row here has to resolve to a vendored operation, and the count at the
    // bottom is what stops a route being added to one list and not the
    // other: two rows missing from BOTH lists still satisfied the bijection,
    // which is how the capture and the transaction list went ungated
    // (issue #222).
    const routed: Array<[string, string[]]> = [
      ["POST", ["v2", "checkout", "orders"]],
      ["GET", ["v2", "checkout", "orders", "ORD-1"]],
      ["POST", ["v2", "checkout", "orders", "ORD-1", "capture"]],
      ["POST", ["v2", "checkout", "orders", "ORD-1", "authorize"]],
      ["POST", ["v2", "payments", "captures", "CAP-1", "refund"]],
      ["POST", ["v2", "payments", "authorizations", "AUTH-1", "capture"]],
      ["POST", ["v2", "payments", "authorizations", "AUTH-1", "void"]],
      ["GET", ["v2", "payments", "captures", "CAP-1"]],
      ["GET", ["v2", "payments", "authorizations", "AUTH-1"]],
      ["GET", ["v2", "payments", "refunds", "REF-1"]],
      ["POST", ["v1", "billing", "subscriptions"]],
      ["GET", ["v1", "billing", "subscriptions", "I-1"]],
      ["PATCH", ["v1", "billing", "subscriptions", "I-1"]],
      ["POST", ["v1", "billing", "subscriptions", "I-1", "suspend"]],
      ["POST", ["v1", "billing", "subscriptions", "I-1", "cancel"]],
      ["POST", ["v1", "billing", "subscriptions", "I-1", "activate"]],
      ["POST", ["v1", "billing", "subscriptions", "I-1", "revise"]],
      ["POST", ["v1", "billing", "subscriptions", "I-1", "capture"]],
      ["GET", ["v1", "billing", "subscriptions", "I-1", "transactions"]],
      ["GET", ["v1", "billing", "plans"]],
      ["POST", ["v1", "billing", "plans"]],
      ["GET", ["v1", "billing", "plans", "P-1"]],
      ["PATCH", ["v1", "billing", "plans", "P-1"]],
      ["POST", ["v1", "billing", "plans", "P-1", "activate"]],
      ["POST", ["v1", "billing", "plans", "P-1", "deactivate"]],
      ["POST", ["v1", "billing", "plans", "P-1", "update-pricing-schemes"]],
      ["POST", ["v1", "catalogs", "products"]],
      ["GET", ["v1", "catalogs", "products"]],
      ["GET", ["v1", "catalogs", "products", "PROD-1"]],
      ["PATCH", ["v1", "catalogs", "products", "PROD-1"]],
      ["POST", ["v1", "notifications", "webhooks"]],
      ["GET", ["v1", "notifications", "webhooks"]],
      ["GET", ["v1", "notifications", "webhooks", "WH-1"]],
      ["PATCH", ["v1", "notifications", "webhooks", "WH-1"]],
      ["DELETE", ["v1", "notifications", "webhooks", "WH-1"]],
      ["GET", ["v1", "notifications", "webhooks-events", "EV-1"]],
      ["POST", ["v1", "notifications", "webhooks-events", "EV-1", "resend"]],
      ["POST", ["v1", "notifications", "verify-webhook-signature"]],
      ["POST", ["v3", "vault", "setup-tokens"]],
      ["GET", ["v3", "vault", "setup-tokens", "SETUP-1"]],
      ["POST", ["v3", "vault", "payment-tokens"]],
      ["GET", ["v3", "vault", "payment-tokens"]],
      ["GET", ["v3", "vault", "payment-tokens", "VT-1"]],
      ["DELETE", ["v3", "vault", "payment-tokens", "VT-1"]],
      ["GET", ["v1", "reporting", "balances"]],
    ];
    for (const [method, segments] of routed) {
      expect(
        findOperation(method, segments)?.id,
        `${method} /${segments.join("/")}`,
      ).toBeTruthy();
    }
    expect(ALL_OPERATIONS).toHaveLength(routed.length);
  });

  it("say why not, route by route, for everything the gate skips", () => {
    // The other half of the census, and the half that used to be implied
    // rather than checked (issue #222). `findOperation` returning null IS
    // what ungated means: the request reaches its handler with nothing but
    // that handler's own rules between it and the store. Every row carries
    // the reason it is not gated, so a reader never has to guess whether an
    // omission was a decision.
    const ungated: Array<[string, string[], string]> = [
      // No contract exists to validate against.
      ["POST", ["v1", "oauth2", "token"], "form-encoded; no OpenAPI document"],
      [
        "GET",
        ["approve"],
        "Studio's buyer-approval leg; PayPal's is paypal.com",
      ],
      [
        "GET",
        ["v1", "notifications", "certs", "CERT-1"],
        "Studio serves the verification certificate; Webhooks Management publishes no such operation",
      ],
      // Vendored, gate deliberately off: this API answers validation with
      // VALIDATION_ERROR, not INVALID_REQUEST (the slices' README says so
      // at length, and handlers/disputes.ts sends it).
      ["GET", ["v1", "customer", "disputes"], "Disputes v1 is ungated"],
      [
        "GET",
        ["v1", "customer", "disputes", "PP-D-1"],
        "Disputes v1 is ungated",
      ],
      [
        "POST",
        ["v1", "customer", "disputes", "PP-D-1", "accept-claim"],
        "Disputes v1 is ungated",
      ],
      [
        "POST",
        ["v1", "customer", "disputes", "PP-D-1", "adjudicate"],
        "Disputes v1 is ungated",
      ],
      // Published by PayPal, served by the router, and not in any slice —
      // so these are validated by their handlers alone. Not a decision
      // anyone recorded: a gap, listed here so the count above cannot hide
      // it the way it hid the subscription capture.
      [
        "PATCH",
        ["v2", "checkout", "orders", "ORD-1"],
        "checkout_orders_v2.json publishes it; not vendored",
      ],
      [
        "POST",
        ["v2", "checkout", "orders", "ORD-1", "track"],
        "checkout_orders_v2.json publishes it; not vendored",
      ],
      [
        "PATCH",
        ["v2", "checkout", "orders", "ORD-1", "trackers", "TRK-1"],
        "checkout_orders_v2.json publishes it; not vendored",
      ],
      [
        "POST",
        ["v2", "invoicing", "invoices"],
        "invoicing_v2.json publishes it; not vendored",
      ],
      [
        "POST",
        ["v1", "payments", "payouts"],
        "payments_payouts_batch_v1.json publishes it; not vendored",
      ],
      // And the shape of a route that exists nowhere at all.
      ["POST", ["v9", "not", "a", "thing"], "not a PayPal path"],
    ];
    for (const [method, segments, why] of ungated) {
      expect(
        findOperation(method, segments),
        `${method} /${segments.join("/")} — ${why}`,
      ).toBeNull();
    }
    // Ungated means the gate contributes nothing, not that it guesses.
    expect(violations("POST", ["v1", "oauth2", "token"], {})).toEqual([]);
  });
});

describe("the 400 it answers with", () => {
  it("is PayPal's INVALID_REQUEST envelope, with the failing fields", () => {
    const refusal = specValidationFailure(
      "POST",
      ["v2", "checkout", "orders"],
      {},
      NO_QUERY,
    );
    expect(refusal?.status).toBe(400);
    const body = refusal?.body as {
      name: string;
      message: string;
      debug_id: string;
      details: ValidationDetail[];
      links: Array<{ rel: string }>;
    };
    expect(body.name).toBe("INVALID_REQUEST");
    expect(body.message).toBe(
      "Request is not well-formed, syntactically incorrect, or violates schema.",
    );
    expect(body.debug_id).toMatch(/^mock-/);
    expect(at(body.links, 0).rel).toBe("information_link");
    expect(body.details.map((d) => [d.field, d.issue])).toEqual([
      ["/intent", "MISSING_REQUIRED_PARAMETER"],
      ["/purchase_units", "MISSING_REQUIRED_PARAMETER"],
    ]);
  });

  it("is null when the request conforms", () => {
    expect(
      specValidationFailure(
        "POST",
        ["v2", "checkout", "orders"],
        {
          intent: "CAPTURE",
          purchase_units: [
            { amount: { currency_code: "USD", value: "25.00" } },
          ],
        },
        NO_QUERY,
      ),
    ).toBeNull();
  });
});

describe("Orders v2", () => {
  const unit = { amount: { currency_code: "USD", value: "25.00" } };

  it("names a missing intent, PayPal's own description included", () => {
    expect(
      violations("POST", ["v2", "checkout", "orders"], {
        purchase_units: [unit],
      }),
    ).toEqual([
      {
        field: "/intent",
        location: "body",
        issue: "MISSING_REQUIRED_PARAMETER",
        description: "A required field or parameter is missing.",
      },
    ]);
  });

  it("refuses an intent outside the enum, echoing the value", () => {
    expect(
      violations("POST", ["v2", "checkout", "orders"], {
        intent: "SETTLE",
        purchase_units: [unit],
      }),
    ).toEqual([
      {
        field: "/intent",
        value: "SETTLE",
        location: "body",
        issue: "INVALID_PARAMETER_VALUE",
        description: "The value of a field is invalid.",
      },
    ]);
  });

  it("reports an empty purchase_units as INVALID_ARRAY_MIN_ITEMS, like PayPal's own example", () => {
    expect(
      violations("POST", ["v2", "checkout", "orders"], {
        intent: "CAPTURE",
        purchase_units: [],
      }),
    ).toEqual([
      {
        field: "/purchase_units",
        value: "[]",
        location: "body",
        issue: "INVALID_ARRAY_MIN_ITEMS",
        description: "The number of items in an array parameter is too small.",
      },
    ]);
  });

  it("holds a currency code to three characters, and addresses the unit by reference_id", () => {
    expect(
      violations("POST", ["v2", "checkout", "orders"], {
        intent: "CAPTURE",
        purchase_units: [
          {
            reference_id: "cart-1",
            amount: { currency_code: "USDX", value: "1.00" },
          },
        ],
      }),
    ).toEqual([
      {
        field: "/purchase_units/@reference_id=='cart-1'/amount/currency_code",
        value: "USDX",
        location: "body",
        issue: "INVALID_STRING_LENGTH",
        description: "The value of a field is either too short or too long.",
      },
    ]);
  });

  it("reads a number where PayPal wants a string as a syntax error", () => {
    expect(
      violations("POST", ["v2", "checkout", "orders"], {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: 25 } }],
      }).map((d) => [d.field, d.issue]),
    ).toEqual([
      [
        "/purchase_units/@reference_id=='default'/amount/value",
        "INVALID_PARAMETER_SYNTAX",
      ],
    ]);
  });

  it("refuses a field the spec forbids in a request, as NOT_SUPPORTED", () => {
    // `payer.address` carries `not: { anyOf: [{ required: ["admin_area_3"] }…]}`,
    // and PayPal documents `NOT_SUPPORTED` — "This field is not currently
    // supported" — for exactly these locations on Create Order.
    expect(
      violations("POST", ["v2", "checkout", "orders"], {
        intent: "CAPTURE",
        purchase_units: [unit],
        payer: { address: { country_code: "US", admin_area_3: "Anywhere" } },
      }),
    ).toEqual([
      {
        field: "/payer/address/admin_area_3",
        value: "Anywhere",
        location: "body",
        issue: "NOT_SUPPORTED",
        description: "This field is not currently supported.",
      },
    ]);
  });

  it("accepts a field the document does not mention at all", () => {
    // No request schema in the vendored slices sets
    // `additionalProperties: false`, and PayPal publishes no 400 issue name
    // for an unrecognised field, so inventing a refusal here would be the
    // guesswork this module exists to remove.
    expect(
      violations("POST", ["v2", "checkout", "orders"], {
        intent: "CAPTURE",
        purchase_units: [unit],
        studio_was_here: true,
      }),
    ).toEqual([]);
  });

  it("checks a query parameter it publishes, against its own rule", () => {
    expect(
      violations(
        "GET",
        ["v2", "checkout", "orders", "ORD-1"],
        {},
        new URLSearchParams({ fields: "payment_source" }),
      ),
    ).toEqual([]);
  });
});

describe("Payments v2", () => {
  it("accepts a bodyless refund, and refuses a malformed refund amount", () => {
    const path = ["v2", "payments", "captures", "CAP-1", "refund"];
    expect(violations("POST", path, {})).toEqual([]);
    expect(
      violations("POST", path, { amount: { currency_code: "USD" } }),
    ).toEqual([
      {
        field: "/amount/value",
        location: "body",
        issue: "MISSING_REQUIRED_PARAMETER",
        description: "A required field or parameter is missing.",
      },
    ]);
    expect(
      violations("POST", path, {
        amount: { currency_code: "USD", value: "ten dollars" },
      }).map((d) => [d.field, d.issue]),
    ).toEqual([["/amount/value", "INVALID_PARAMETER_SYNTAX"]]);
  });
});

describe("Subscriptions v1", () => {
  it("names every missing plan field, in the document's order", () => {
    expect(
      violations("POST", ["v1", "billing", "plans"], {}).map((d) => [
        d.field,
        d.issue,
      ]),
    ).toEqual([
      ["/name", "MISSING_REQUIRED_PARAMETER"],
      ["/billing_cycles", "MISSING_REQUIRED_PARAMETER"],
      ["/payment_preferences", "MISSING_REQUIRED_PARAMETER"],
      ["/product_id", "MISSING_REQUIRED_PARAMETER"],
    ]);
  });

  it("addresses a billing cycle by its sequence, as PayPal does", () => {
    expect(
      violations("POST", ["v1", "billing", "plans"], {
        product_id: "PROD-1",
        name: "Plan",
        payment_preferences: {},
        billing_cycles: [{ sequence: 2, tenure_type: "REGULAR" }],
      }).map((d) => [d.field, d.issue]),
    ).toEqual([
      ["/billing_cycles/@sequence==2/frequency", "MISSING_REQUIRED_PARAMETER"],
    ]);
  });

  it("refuses a tenure type and an interval unit outside their enums", () => {
    expect(
      violations("POST", ["v1", "billing", "plans"], {
        product_id: "PROD-1",
        name: "Plan",
        payment_preferences: {},
        billing_cycles: [
          {
            sequence: 1,
            tenure_type: "FOREVER",
            frequency: { interval_unit: "FORTNIGHT", interval_count: 1 },
          },
        ],
      }).map((d) => [d.field, d.issue, d.value]),
    ).toEqual([
      [
        "/billing_cycles/@sequence==1/frequency/interval_unit",
        "INVALID_PARAMETER_VALUE",
        "FORTNIGHT",
      ],
      [
        "/billing_cycles/@sequence==1/tenure_type",
        "INVALID_PARAMETER_VALUE",
        "FOREVER",
      ],
    ]);
  });

  it("requires a plan_id to subscribe, and a reason to suspend or cancel", () => {
    expect(
      violations("POST", ["v1", "billing", "subscriptions"], {}).map(
        (d) => d.field,
      ),
    ).toEqual(["/plan_id"]);
    for (const action of ["suspend", "cancel"]) {
      expect(
        violations(
          "POST",
          ["v1", "billing", "subscriptions", "I-1", action],
          {},
        ),
      ).toEqual([
        {
          field: "/reason",
          location: "body",
          issue: "MISSING_REQUIRED_PARAMETER",
          description: "A required field or parameter is missing.",
        },
      ]);
    }
    // Activate takes none — the same asymmetry production has.
    expect(
      violations(
        "POST",
        ["v1", "billing", "subscriptions", "I-1", "activate"],
        {},
      ),
    ).toEqual([]);
  });

  it("takes the emulator's own short plan and product ids", () => {
    // PayPal fixes these at 26 and 22 characters; Studio mints readable ones.
    expect(
      violations("POST", ["v1", "billing", "subscriptions"], {
        plan_id: SAMPLE_PLANS.snackBoxWeekly,
      }),
    ).toEqual([]);
    expect(
      violations("POST", ["v1", "billing", "plans"], {
        product_id: "TIER2_PRO",
        name: "Plan",
        payment_preferences: {},
        billing_cycles: [
          {
            sequence: 1,
            tenure_type: "REGULAR",
            frequency: { interval_unit: "MONTH", interval_count: 1 },
          },
        ],
      }),
    ).toEqual([]);
  });

  it("holds a query parameter to its documented bounds", () => {
    const plans = ["v1", "billing", "plans"];
    expect(
      violations("GET", plans, {}, new URLSearchParams({ page_size: "20" })),
    ).toEqual([]);
    expect(
      violations("GET", plans, {}, new URLSearchParams({ page_size: "0" })),
    ).toEqual([
      {
        field: "page_size",
        value: "0",
        location: "query",
        issue: "INVALID_PARAMETER_VALUE",
        description: "The value of a field is invalid.",
      },
    ]);
    expect(
      violations("GET", plans, {}, new URLSearchParams({ page_size: "abc" })),
    ).toEqual([
      {
        field: "page_size",
        value: "abc",
        location: "query",
        issue: "INVALID_PARAMETER_SYNTAX",
        description:
          "The value of a field does not conform to the expected format.",
      },
    ]);
    expect(
      violations(
        "GET",
        plans,
        {},
        new URLSearchParams({ total_required: "maybe" }),
      ).map((d) => [d.field, d.issue]),
    ).toEqual([["total_required", "INVALID_PARAMETER_SYNTAX"]]);
    // A filter spelled out but left blank is a filter that was not applied.
    expect(
      violations("GET", plans, {}, new URLSearchParams({ page_size: "" })),
    ).toEqual([]);
  });

  it("owns the capture's required fields, its enum and its note length", () => {
    const capture = ["v1", "billing", "subscriptions", "I-1", "capture"];
    // What handlers/subscriptions.ts used to restate by hand, field for
    // field and issue for issue — except that a missing `amount` is now
    // reported once, as itself, instead of also reporting the two children
    // of an object that is not there (issue #222).
    expect(
      violations("POST", capture, {}).map((d) => [d.field, d.issue]),
    ).toEqual([
      ["/note", "MISSING_REQUIRED_PARAMETER"],
      ["/capture_type", "MISSING_REQUIRED_PARAMETER"],
      ["/amount", "MISSING_REQUIRED_PARAMETER"],
    ]);
    expect(
      violations("POST", capture, {
        note: "Charging the failed cycle",
        capture_type: "OUTSTANDING_BALANCE",
        amount: {},
      }).map((d) => [d.field, d.issue]),
    ).toEqual([
      ["/amount/currency_code", "MISSING_REQUIRED_PARAMETER"],
      ["/amount/value", "MISSING_REQUIRED_PARAMETER"],
    ]);

    const charge = {
      note: "Charging the failed cycle",
      capture_type: "OUTSTANDING_BALANCE",
      amount: { currency_code: "USD", value: "29.00" },
    };
    // OUTSTANDING_BALANCE is the only capture type the document defines.
    expect(
      violations("POST", capture, {
        ...charge,
        capture_type: "EVERYTHING",
      }).map((d) => [d.field, d.issue, d.value]),
    ).toEqual([["/capture_type", "INVALID_PARAMETER_VALUE", "EVERYTHING"]]);
    // `note` is minLength 1, maxLength 128 — a rule the hand-written
    // `required` answered with MISSING_REQUIRED_PARAMETER for a blank note
    // and did not answer at all for an over-long one.
    expect(
      violations("POST", capture, { ...charge, note: "" }).map((d) => [
        d.field,
        d.issue,
      ]),
    ).toEqual([["/note", "INVALID_STRING_LENGTH"]]);
    expect(
      violations("POST", capture, { ...charge, note: "x".repeat(129) }).map(
        (d) => [d.field, d.issue],
      ),
    ).toEqual([["/note", "INVALID_STRING_LENGTH"]]);
    expect(violations("POST", capture, charge)).toEqual([]);

    // And what the document is LOOSER about than PayPal, which is why the
    // handler keeps exactly two money rules: `money.value`'s pattern accepts
    // a negative and a third decimal, and `currency_code` is three
    // characters of anything.
    expect(
      violations("POST", capture, {
        ...charge,
        amount: { currency_code: "usd", value: "-29.000" },
      }),
    ).toEqual([]);
  });

  it("gates the transaction list without taking over its window rules", () => {
    const list = ["v1", "billing", "subscriptions", "I-1", "transactions"];
    expect(findOperation("GET", list)?.id).toBe(
      "GET /v1/billing/subscriptions/{id}/transactions",
    );
    // The document marks both parameters required, and the vendored slice
    // records that…
    expect(
      findOperation("GET", list)
        ?.parameters.filter((parameter) => parameter.in === "query")
        .map((parameter) => [parameter.name, parameter.required === true]),
    ).toEqual([
      ["start_time", true],
      ["end_time", true],
    ]);
    // …but the gate validates the parameter values it was GIVEN, so an
    // absent window is not a violation here, and `parametersOf` drops the
    // RFC-3339 `pattern` on purpose, so a bare date is not one either. Both
    // 400s stay in handlers/subscriptions.ts, which is what
    // tests/unit/emulator-subscriptions-plans.test.ts exercises.
    expect(violations("GET", list)).toEqual([]);
    expect(
      violations(
        "GET",
        list,
        {},
        new URLSearchParams({ start_time: "2026-01-01", end_time: "2026-12" }),
      ),
    ).toEqual([]);
    // A legal window is not refused by the newly added gate.
    expect(
      violations(
        "GET",
        list,
        {},
        new URLSearchParams({
          start_time: "2020-01-01T00:00:00Z",
          end_time: "2099-12-31T23:59:59Z",
        }),
      ),
    ).toEqual([]);
  });
});

describe("Catalog products v1", () => {
  it("requires the type the emulator used to invent", () => {
    expect(
      violations("POST", ["v1", "catalogs", "products"], {
        name: "Studio",
      }).map((d) => [d.field, d.issue]),
    ).toEqual([["/type", "MISSING_REQUIRED_PARAMETER"]]);
  });

  it("refuses a type and a category outside PayPal's lists", () => {
    expect(
      violations("POST", ["v1", "catalogs", "products"], {
        name: "Studio",
        type: "SUBSCRIPTION",
        category: "VIBES",
      }).map((d) => [d.field, d.issue, d.value]),
    ).toEqual([
      ["/type", "INVALID_PARAMETER_VALUE", "SUBSCRIPTION"],
      ["/category", "INVALID_PARAMETER_VALUE", "VIBES"],
    ]);
  });
});

describe("Webhooks v1", () => {
  it("requires a url and at least one named event type", () => {
    expect(
      violations("POST", ["v1", "notifications", "webhooks"], {}).map(
        (d) => d.field,
      ),
    ).toEqual(["/url", "/event_types"]);
    expect(
      violations("POST", ["v1", "notifications", "webhooks"], {
        url: "https://example.test/hook",
        event_types: [{ name: "PAYMENT.CAPTURE.COMPLETED" }, {}],
      }).map((d) => [d.field, d.issue]),
    ).toEqual([["/event_types/1/name", "MISSING_REQUIRED_PARAMETER"]]);
  });

  it("requires all seven verification fields, and takes Studio's webhook id", () => {
    expect(
      violations(
        "POST",
        ["v1", "notifications", "verify-webhook-signature"],
        {},
      ).map((d) => d.field),
    ).toEqual([
      "/auth_algo",
      "/cert_url",
      "/transmission_id",
      "/transmission_sig",
      "/transmission_time",
      "/webhook_id",
      "/webhook_event",
    ]);
    expect(
      violations("POST", ["v1", "notifications", "verify-webhook-signature"], {
        auth_algo: "SHA256withRSA",
        cert_url: "https://api-m.paypal.com/cert.pem",
        transmission_id: SAMPLE_EVENTS.captureCompleted,
        transmission_sig: "c2ln",
        transmission_time: "2026-05-01T09:00:00Z",
        webhook_id: SAMPLE_WEBHOOK_ENDPOINTS.app,
        webhook_event: { id: SAMPLE_EVENTS.captureCompleted },
      }),
    ).toEqual([]);
  });

  it("checks the anchor_type enum on the endpoint list", () => {
    const webhooks = ["v1", "notifications", "webhooks"];
    expect(
      violations(
        "GET",
        webhooks,
        {},
        new URLSearchParams({ anchor_type: "ACCOUNT" }),
      ),
    ).toEqual([]);
    expect(
      violations(
        "GET",
        webhooks,
        {},
        new URLSearchParams({ anchor_type: "BOGUS" }),
      ).map((d) => [d.field, d.location, d.issue]),
    ).toEqual([["anchor_type", "query", "INVALID_PARAMETER_VALUE"]]);
  });
});

describe("the walker itself", () => {
  const schemas = {
    thing: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", minLength: 2, maxLength: 4 },
        tags: {
          type: "array",
          minItems: 1,
          maxItems: 2,
          items: { type: "string" },
        },
        count: { type: "integer", minimum: 1, maximum: 3 },
        nested: { $ref: "#/components/schemas/thing" },
      },
    } satisfies Schema,
  };
  const root: Schema = { $ref: "#/components/schemas/thing" };

  it("reports a length, an array bound and a range with PayPal's issue names", () => {
    expect(
      bodyViolations(root, { name: "x", tags: [], count: 9 }, schemas).map(
        (d) => [d.field, d.issue],
      ),
    ).toEqual([
      ["/name", "INVALID_STRING_LENGTH"],
      ["/tags", "INVALID_ARRAY_MIN_ITEMS"],
      ["/count", "INVALID_PARAMETER_VALUE"],
    ]);
    expect(
      bodyViolations(root, { name: "ok", tags: ["a", "b", "c"] }, schemas).map(
        (d) => d.issue,
      ),
    ).toEqual(["INVALID_ARRAY_MAX_ITEMS"]);
  });

  it("follows a $ref through nesting, and indexes plain array members", () => {
    expect(
      bodyViolations(
        root,
        { name: "ok", nested: { tags: ["a"] } },
        schemas,
      ).map((d) => d.field),
    ).toEqual(["/nested/name"]);
    expect(
      bodyViolations(root, { name: "ok", tags: [1] }, schemas).map((d) => [
        d.field,
        d.issue,
      ]),
    ).toEqual([["/tags/0", "INVALID_PARAMETER_SYNTAX"]]);
  });

  it("treats an explicit null as absent, the way PayPal's required check does", () => {
    expect(
      bodyViolations(root, { name: null }, schemas).map((d) => d.issue),
    ).toEqual(["MISSING_REQUIRED_PARAMETER"]);
  });

  it("refuses a body that is not an object at all", () => {
    expect(
      bodyViolations(root, "not an object", schemas).map((d) => d.issue),
    ).toEqual(["INVALID_PARAMETER_SYNTAX"]);
  });
});
