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
  FAMILY_ISSUES,
  GATED_SPECS,
  VENDORED_SPECS,
  findOperation,
  specValidationFailure,
  specViolations,
} from "@/lib/emulator/openapi";
import {
  bodyViolations,
  compilePattern,
  DOMAIN_KEYS,
} from "@/lib/emulator/openapi/schema";
import type { Schema } from "@/lib/emulator/openapi/schema";
import {
  SHAPE_NAMED_ISSUES,
  type ValidationDetail,
} from "@/lib/emulator/validate";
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
    expect(VENDORED_SPECS).toHaveLength(10);
    for (const spec of VENDORED_SPECS) {
      expect(spec.commit, spec.source).toBe(PINNED_COMMIT);
    }
  });

  it("pin the 400 envelope the emulator sends, or are not gated at all", () => {
    // `validationError` emits this envelope. A slice whose API answers with
    // something else must not be gated — see the slices' README on Disputes
    // v1 and Payouts v1, both measured answering VALIDATION_ERROR.
    for (const spec of GATED_SPECS) {
      expect(spec.invalidRequest, spec.source).toEqual({
        name: "INVALID_REQUEST",
        message:
          "Request is not well-formed, syntactically incorrect, or violates schema.",
      });
    }
    expect(GATED_SPECS).toHaveLength(8);
    expect(
      VENDORED_SPECS.filter((spec) => spec.invalidRequest === null).map(
        (spec) => spec.source,
      ),
    ).toEqual([
      "openapi/customer_disputes_v1.json",
      "openapi/payments_payouts_batch_v1.json",
    ]);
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

  it("carry only patterns the walker can compile, so no rule is skipped", () => {
    // `compilePattern` is what the walker uses, so this asks the same
    // question the request path asks — including its one translation, a
    // leading PCRE `(?i)`, which `new RegExp` alone refuses. Asserting
    // against `new RegExp` instead would fail on `qr_config.action` while
    // the emulator enforced it perfectly well.
    let patterns = 0;
    for (const spec of VENDORED_SPECS) {
      const walk = (node: unknown): void => {
        if (Array.isArray(node)) return node.forEach(walk);
        if (!node || typeof node !== "object") return;
        const record = node as Record<string, unknown>;
        if (typeof record.pattern === "string") {
          patterns++;
          expect(
            compilePattern(record.pattern),
            `${spec.source} → ${record.pattern}`,
          ).not.toBeNull();
        }
        Object.values(record).forEach(walk);
      };
      walk(spec.components.schemas);
    }
    // A refresh that dropped every pattern would pass the loop above.
    expect(patterns).toBeGreaterThan(100);
  });

  it("translates PayPal's one inline flag rather than dropping the rule", () => {
    // The pattern that made this necessary, and the four inputs sandbox was
    // measured on: `""`, `"   "` and `"bogus"` are refused, `"PAY"` is not
    // (PR #259, credentialed).
    const action = compilePattern("(?i)^(pay|details)$");
    expect(action).not.toBeNull();
    expect(action?.flags).toBe("i");
    expect(action?.test("")).toBe(false);
    expect(action?.test("   ")).toBe(false);
    expect(action?.test("bogus")).toBe(false);
    expect(action?.test("PAY")).toBe(true);
    expect(action?.test("details")).toBe(true);
    // Anything else JavaScript cannot compile is still null, not silently
    // "translated" into something that happens to compile.
    expect(compilePattern("(?<=x)(?#nope")).toBeNull();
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
    // A hand-maintained list of what the router serves and the gate covers,
    // held against the vendored slices. What it deliberately excludes is the
    // ungated census in the test below: three routes PayPal publishes no
    // contract for, nine Disputes v1 and four Payouts v1. Every row here has
    // to resolve to a vendored operation, and the count at the bottom is what
    // stops a route being added to one list and not the other: two rows
    // missing from BOTH lists still satisfied the bijection, which is how the
    // capture and the transaction list went ungated (issue #222). Neither
    // list is read from the router, so a route in neither is still unheld.
    const routed: Array<[string, string[]]> = [
      ["POST", ["v2", "checkout", "orders"]],
      ["GET", ["v2", "checkout", "orders", "ORD-1"]],
      ["POST", ["v2", "checkout", "orders", "ORD-1", "capture"]],
      ["POST", ["v2", "checkout", "orders", "ORD-1", "authorize"]],
      ["PATCH", ["v2", "checkout", "orders", "ORD-1"]],
      ["POST", ["v2", "checkout", "orders", "ORD-1", "track"]],
      ["PATCH", ["v2", "checkout", "orders", "ORD-1", "trackers", "TRK-1"]],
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
      ["POST", ["v2", "invoicing", "generate-next-invoice-number"]],
      ["POST", ["v2", "invoicing", "invoices"]],
      ["GET", ["v2", "invoicing", "invoices"]],
      ["GET", ["v2", "invoicing", "invoices", "INV2-1"]],
      ["PUT", ["v2", "invoicing", "invoices", "INV2-1"]],
      ["POST", ["v2", "invoicing", "invoices", "INV2-1", "send"]],
      ["POST", ["v2", "invoicing", "invoices", "INV2-1", "cancel"]],
      ["POST", ["v2", "invoicing", "invoices", "INV2-1", "payments"]],
      ["POST", ["v2", "invoicing", "invoices", "INV2-1", "generate-qr-code"]],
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
      // ── No contract exists to validate against. ──────────────────────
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

      // ── Disputes v1: vendored, gate deliberately off. That API answers
      // validation with VALIDATION_ERROR, not INVALID_REQUEST (the slices'
      // README says so at length, and handlers/disputes.ts sends it), so
      // gating it would put the wrong envelope name on a real API. The
      // four vendored operations: ─────────────────────────────────────────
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
      // …and the five further actions the router serves, which are
      // published upstream but would buy no validation while the slice is
      // `gate: false`, so they are not vendored either.
      ...(
        [
          "provide-evidence",
          "send-message",
          "make-offer",
          "accept-offer",
          "escalate",
        ] as const
      ).map(
        (action) =>
          [
            "POST",
            ["v1", "customer", "disputes", "PP-D-1", action],
            "Disputes v1 is ungated; published upstream, not vendored",
          ] as [string, string[], string],
      ),

      // ── Payouts v1: vendored by #227, gate deliberately off. NOT a gap
      // and NOT blocked on an issue — a decision, in the Disputes shape.
      // Sandbox answers a payout schema violation
      // `VALIDATION_ERROR / "Invalid request - see details"` with prose
      // `details[].issue` strings ("size must be between 1 and 15000") and
      // `items[0].receiver` field paths, so gating the slice would put
      // `INVALID_REQUEST` on an API that answers something else (PR #259,
      // credentialed; the slice's comment in scripts/vendor-openapi.mjs
      // quotes the run). lib/emulator/handlers/payouts.ts owns every
      // payout refusal, as it did before #227. ────────────────────────────
      ...(
        [
          ["POST", ["v1", "payments", "payouts"]],
          ["GET", ["v1", "payments", "payouts", "PAYOUT-1"]],
          ["GET", ["v1", "payments", "payouts-item", "ITEM-1"]],
          ["POST", ["v1", "payments", "payouts-item", "ITEM-1", "cancel"]],
        ] as Array<[string, string[]]>
      ).map(
        ([method, segments]) =>
          [
            method,
            segments,
            "Payouts v1 is ungated: sandbox answers VALIDATION_ERROR",
          ] as [string, string[], string],
      ),
    ];
    // Every route `lib/emulator/handlers/router.ts` serves and the gate does
    // not: 3 with no contract, 9 Disputes v1, 4 Payouts v1. Add a route to
    // the router without vendoring it and this number is where it has to be
    // recorded.
    //
    // The twelve rows that used to read "publishes it; blocked on #227" —
    // PATCH order, the two tracking routes and nine Invoicing v2 — are in
    // the `routed` list above now. The four Payouts v1 rows stayed here and
    // changed REASON: the family is vendored, so it is no longer a gap, and
    // it is ungated on a measurement rather than on nobody having looked.
    expect(ungated).toHaveLength(16);
    for (const [method, segments, why] of ungated) {
      expect(
        findOperation(method, segments),
        `${method} /${segments.join("/")} — ${why}`,
      ).toBeNull();
    }
    // Ungated means the gate contributes nothing, not that it guesses.
    expect(violations("POST", ["v1", "oauth2", "token"], {})).toEqual([]);
    // A path that is not PayPal's at all matches nothing either — the
    // router answers it 404, and the gate must not 400 it first.
    expect(findOperation("POST", ["v9", "not", "a", "thing"])).toBeNull();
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
    // Orders v2 names the SHAPE that caught the value, and this is the one
    // row in the emulator that is measured against real sandbox rather than
    // inferred: the contract suite's `create an order with a two-letter
    // currency code` step compares the `field`+`issue` set exactly, carries
    // no `knownDrift`, and passed 31/31 on PR #219's credentialed runs with
    // the emulator answering INVALID_STRING_LENGTH.
    //
    // Subscriptions v1 answers INVALID_PARAMETER_VALUE for the same mistake
    // (#228). Two families, two validators, two vocabularies — which is why
    // the names are scoped per slice in lib/emulator/openapi/index.ts and not
    // per type.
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
    // Payments v2 has not been probed on this axis, so it keeps the name
    // the schema's own `pattern` implies. The domain vocabulary is scoped to
    // the family that was measured (#228 = Subscriptions v1), and Orders v2 —
    // the only other family with a measurement — answers the shape too.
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
    // OUTSTANDING_BALANCE is the only capture type the document defines, and
    // INVALID_CAPTURE_TYPE is what sandbox calls anything else (#228,
    // measured for `""`; every other non-member of the same field takes the
    // same name, because the name belongs to the FIELD and not to the input
    // that broke it).
    expect(
      violations("POST", capture, {
        ...charge,
        capture_type: "EVERYTHING",
      }).map((d) => [d.field, d.issue, d.value]),
    ).toEqual([["/capture_type", "INVALID_CAPTURE_TYPE", "EVERYTHING"]]);
    // `note` is minLength 1, maxLength 128. Over-length is MEASURED:
    // sandbox answers INVALID_STRING_MAX_LENGTH, not the
    // INVALID_STRING_LENGTH PayPal's published refund example shows.
    expect(
      violations("POST", capture, { ...charge, note: "x".repeat(129) }).map(
        (d) => [d.field, d.issue],
      ),
    ).toEqual([["/note", "INVALID_STRING_MAX_LENGTH"]]);
    // Under-length is NOT measured, and is a recorded divergence rather than
    // a verified pin: sandbox's pre-lookup layer let `note: ""` through to
    // resource lookup entirely, so it never named a too-short string here.
    // The emulator holds the published `minLength: 1` and the name that
    // document's own example carries; tests/contract/support/scenarios.ts
    // records why, and what would settle it.
    expect(
      violations("POST", capture, { ...charge, note: "" }).map((d) => [
        d.field,
        d.issue,
      ]),
    ).toEqual([["/note", "INVALID_STRING_LENGTH"]]);
    expect(violations("POST", capture, charge)).toEqual([]);

    // Present-but-blank, one row per input the sandbox probe sent (#228).
    // The first three now answer what sandbox answered; the two `amount`
    // rows are the recorded divergences:
    //
    //   `capture_type: ""`    INVALID_CAPTURE_TYPE — measured
    //   `value: ""`, `"   "`  INVALID_PARAMETER_VALUE — measured for `""`
    //   `amount: ""`          sandbox: INVALID_PARAMETER_VALUE
    //   `amount: "29.00"`     sandbox: MALFORMED_REQUEST_JSON
    //   `note: "   "`         three characters, `^.*$`: taken by both
    //                         surfaces, so the capture goes through
    //
    // The two `amount` rows keep INVALID_PARAMETER_SYNTAX on purpose. They
    // are one mistake — a string where an object belongs — that sandbox
    // answers two ways depending on whether the string is empty: an empty one
    // is INVALID_PARAMETER_VALUE and a non-empty one MALFORMED_REQUEST_JSON,
    // both naming `/amount` (re-measured in #264; #228 recorded no `field` on
    // the second, and sandbox sends one today). Reproducing that split would
    // mean naming every object-typed field in the emulator after one
    // measurement of one field on one endpoint. Recorded in scenarios.ts
    // instead; what would close it is a measured matrix over object-typed
    // fields on several endpoints.
    for (const [payload, expected] of [
      [{ capture_type: "" }, [["/capture_type", "INVALID_CAPTURE_TYPE"]]],
      [
        { amount: { currency_code: "USD", value: "" } },
        [["/amount/value", "INVALID_PARAMETER_VALUE"]],
      ],
      [
        { amount: { currency_code: "USD", value: "   " } },
        [["/amount/value", "INVALID_PARAMETER_VALUE"]],
      ],
      [{ amount: "" }, [["/amount", "INVALID_PARAMETER_SYNTAX"]]],
      [{ amount: "29.00" }, [["/amount", "INVALID_PARAMETER_SYNTAX"]]],
      [{ note: "   " }, []],
    ] as Array<[Record<string, unknown>, Array<[string, string]>]>) {
      expect(
        violations("POST", capture, { ...charge, ...payload }).map((d) => [
          d.field,
          d.issue,
        ]),
        JSON.stringify(payload),
      ).toEqual(expected);
    }

    // And what the document is LOOSER about than PayPal, which is why the
    // handler keeps exactly two money rules: `money.value`'s pattern accepts
    // a negative and a third decimal, and `currency_code` is three
    // characters of anything — `usd`, and whitespace too. The handler
    // refuses all three, with the SAME names this gate would have used, so
    // which gate caught a value never changes what the caller reads.
    expect(
      violations("POST", capture, {
        ...charge,
        amount: { currency_code: "usd", value: "-29.000" },
      }),
    ).toEqual([]);
    expect(
      violations("POST", capture, {
        ...charge,
        amount: { currency_code: "   ", value: "29.00" },
      }),
    ).toEqual([]);
  });

  it("keys the domain and family tables on things the slices still define", () => {
    // Both tables are keyed on the vendored documents: DOMAIN_KEYS on PayPal's
    // type names, FAMILY_ISSUES on a slice's `source`. A re-vendored document
    // that renames a type — or a slice that moves — would leave a row matching
    // nothing and the emulator quietly back on another family's names: a check
    // that has stopped checking. So every key is resolved here.
    const resolvesType = (key: string): boolean =>
      GATED_SPECS.some((spec) => {
        const [type, ...properties] = key.split("/");
        let schema: Schema | undefined = spec.components.schemas[type ?? ""];
        for (const property of properties) {
          schema = schema?.properties?.[property];
        }
        return schema !== undefined;
      });

    expect(DOMAIN_KEYS.length).toBeGreaterThan(0);
    for (const key of DOMAIN_KEYS) {
      expect(resolvesType(key), `${key} names no vendored type`).toBe(true);
    }
    // And the negative: a key nothing defines does NOT resolve, so the
    // assertion above can fail.
    expect(resolvesType("money/valeu")).toBe(false);

    const sources = VENDORED_SPECS.map((spec) => spec.source);
    expect(Object.keys(FAMILY_ISSUES).length).toBeGreaterThan(0);
    for (const source of Object.keys(FAMILY_ISSUES)) {
      expect(sources, `${source} names no vendored slice`).toContain(source);
    }
    // Every family that is NOT in the table answers the shape names, and the
    // gate hands each operation its own — so a slice added without a measured
    // vocabulary cannot silently inherit a measured one.
    expect(
      ALL_OPERATIONS.filter((operation) => operation.issues.domain !== null)
        .map((operation) => operation.id.split(" ")[1]?.split("/")[2])
        .every((family) => family === "billing"),
    ).toBe(true);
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
        cert_url: "https://api-m.sandbox.paypal.com/cert.pem",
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
      bodyViolations(
        root,
        { name: "x", tags: [], count: 9 },
        schemas,
        SHAPE_NAMED_ISSUES,
      ).map((d) => [d.field, d.issue]),
    ).toEqual([
      ["/name", "INVALID_STRING_LENGTH"],
      ["/tags", "INVALID_ARRAY_MIN_ITEMS"],
      ["/count", "INVALID_PARAMETER_VALUE"],
    ]);
    expect(
      bodyViolations(
        root,
        { name: "ok", tags: ["a", "b", "c"] },
        schemas,
        SHAPE_NAMED_ISSUES,
      ).map((d) => d.issue),
    ).toEqual(["INVALID_ARRAY_MAX_ITEMS"]);
  });

  it("follows a $ref through nesting, and indexes plain array members", () => {
    expect(
      bodyViolations(
        root,
        { name: "ok", nested: { tags: ["a"] } },
        schemas,
        SHAPE_NAMED_ISSUES,
      ).map((d) => d.field),
    ).toEqual(["/nested/name"]);
    expect(
      bodyViolations(
        root,
        { name: "ok", tags: [1] },
        schemas,
        SHAPE_NAMED_ISSUES,
      ).map((d) => [d.field, d.issue]),
    ).toEqual([["/tags/0", "INVALID_PARAMETER_SYNTAX"]]);
  });

  it("treats an explicit null as absent, the way PayPal's required check does", () => {
    expect(
      bodyViolations(root, { name: null }, schemas, SHAPE_NAMED_ISSUES).map(
        (d) => d.issue,
      ),
    ).toEqual(["MISSING_REQUIRED_PARAMETER"]);
  });

  it("calls a body of the wrong JSON type malformed, against the body", () => {
    // The pointer is `"/"`, measured: sandbox answers
    // `PATCH /v2/checkout/orders/{id}` with an object body
    // `{"field":"/","location":"body","issue":"MALFORMED_REQUEST_JSON"}`,
    // and Payouts v1 answers a `[]` body the same `"/"` (PR #259,
    // credentialed). Before #227 this tree had two answers for the one
    // condition and neither used that pointer: the walker said
    // `INVALID_PARAMETER_SYNTAX` with `field: ""` on the two patch routes
    // that were gated, and handlers/orders.ts said MALFORMED_REQUEST_JSON
    // with no field at all.
    for (const body of ["not an object", 7, null, [{ name: "ok" }]]) {
      expect(
        bodyViolations(root, body, schemas, SHAPE_NAMED_ISSUES),
        JSON.stringify(body),
      ).toEqual([
        {
          field: "/",
          location: "body",
          issue: "MALFORMED_REQUEST_JSON",
          description: "The request JSON is not well formed.",
        },
      ]);
    }
    // An object still walks: the wrong-type check is about the body's own
    // type, not about the fields in it.
    expect(
      bodyViolations(root, {}, schemas, SHAPE_NAMED_ISSUES).map((d) => d.issue),
    ).toEqual(["MISSING_REQUIRED_PARAMETER"]);
  });
});
