import { describe, expect, it } from "vitest";
import {
  AMOUNT_VALUE,
  conforms,
  currencyCode,
  matches,
  moneyValue,
  oneOf,
  required,
  requiredList,
  SHAPE_NAMED_ISSUES,
  SUBSCRIPTIONS_V1_ISSUES,
  validate,
  validateOrdersV2,
  type ValidationDetail,
} from "@/lib/emulator/validate";
import { MONEY_VALUE } from "@/lib/emulator/order-amount";

/**
 * The 400 envelope integrations branch on. Every assertion here is a claim
 * about what real PayPal sends: the `name`, the message, the per-field
 * `details[].issue`, and the information link.
 */

interface InvalidRequestBody {
  name: string;
  message: string;
  debug_id: string;
  details: ValidationDetail[];
  links: Array<{
    href: string;
    rel: string;
    method?: string;
    encType?: string;
  }>;
}

function bodyOf(details: Array<ValidationDetail | null>): InvalidRequestBody {
  const response = validate(details);
  expect(response?.status).toBe(400);
  return response!.body as InvalidRequestBody;
}

describe("validate", () => {
  it("passes a well-formed request through", () => {
    expect(validate([])).toBeNull();
    expect(
      validate([
        required("/intent", "CAPTURE", "…"),
        oneOf("/intent", "CAPTURE", ["CAPTURE", "AUTHORIZE"], "…"),
        requiredList("/purchase_units", [{}], "…"),
        matches("/amount/value", "25.00", AMOUNT_VALUE, "…"),
      ]),
    ).toBeNull();
  });

  it("emits PayPal's INVALID_REQUEST envelope", () => {
    const body = bodyOf([required("/intent", undefined, "The intent.")]);

    expect(body.name).toBe("INVALID_REQUEST");
    expect(body.message).toBe(
      "Request is not well-formed, syntactically incorrect, or violates schema.",
    );
    expect(body.debug_id).toMatch(/^mock-/);
    // Which decoration the link carries goes by API family, not by status:
    // `validate` speaks for the v1 families, which send `method` (issue #218,
    // run two), and Orders v2 has its own builder below.
    expect(body.links).toEqual([
      {
        href: "https://developer.paypal.com/api/rest/responses/#error-INVALID_REQUEST",
        rel: "information_link",
        method: "GET",
      },
    ]);
  });

  it("decorates Orders v2's own 400 with encType instead of the method", () => {
    // The one family PayPal answers differently — both credentialed runs
    // agree, and the shipment-tracking routes hang off an order too.
    const body = validateOrdersV2([
      required("/purchase_units", undefined, "The units."),
    ])!.body as InvalidRequestBody;
    expect(body.links).toEqual([
      {
        href: "https://developer.paypal.com/api/rest/responses/#error-INVALID_REQUEST",
        rel: "information_link",
        encType: "application/json",
      },
    ]);
  });

  it("reports a missing field as MISSING_REQUIRED_PARAMETER, with no value", () => {
    const body = bodyOf([required("/intent", undefined, "The intent.")]);

    expect(body.details).toEqual([
      {
        field: "/intent",
        location: "body",
        issue: "MISSING_REQUIRED_PARAMETER",
        description: "The intent.",
      },
    ]);
  });

  it("treats a blank string and an empty list as missing", () => {
    expect(required("/name", "   ", "…")?.issue).toBe(
      "MISSING_REQUIRED_PARAMETER",
    );
    expect(requiredList("/purchase_units", [], "…")?.issue).toBe(
      "MISSING_REQUIRED_PARAMETER",
    );
    expect(requiredList("/purchase_units", "not a list", "…")?.issue).toBe(
      "MISSING_REQUIRED_PARAMETER",
    );
    // A number, an object and `false` are all present values.
    expect(required("/sequence", 0, "…")).toBeNull();
    expect(required("/payment_preferences", {}, "…")).toBeNull();
    expect(required("/flag", false, "…")).toBeNull();
  });

  it("reports a value outside the allowed set as INVALID_PARAMETER_VALUE, echoing it", () => {
    const body = bodyOf([
      oneOf("/intent", "SETTLE", ["CAPTURE", "AUTHORIZE"], "Not an intent."),
    ]);

    expect(body.details).toEqual([
      {
        field: "/intent",
        value: "SETTLE",
        location: "body",
        issue: "INVALID_PARAMETER_VALUE",
        description: "Not an intent.",
      },
    ]);
  });

  it("reports a malformed value as INVALID_PARAMETER_SYNTAX", () => {
    // `matches` speaks for a FORMAT — a card number, an RFC-3339 instant, a
    // URL. A currency code and a money value are domains, and answer
    // INVALID_PARAMETER_VALUE from `currencyCode`/`moneyValue` below.
    expect(
      matches("/payment_source/card/number", "41111", /^\d{13,19}$/, "…"),
    ).toEqual({
      field: "/payment_source/card/number",
      value: "41111",
      location: "body",
      issue: "INVALID_PARAMETER_SYNTAX",
      description: "…",
    });
    // A number where PayPal requires a string is a syntax error too.
    expect(
      matches("start_time", 20260101, /^\d{4}-\d{2}-\d{2}/, "…")?.issue,
    ).toBe("INVALID_PARAMETER_SYNTAX");
    expect(
      matches("start_time", "2026-01-01", /^\d{4}-\d{2}-\d{2}/, "…"),
    ).toBeNull();
    expect(
      conforms(
        "/url",
        "javascript:alert(1)",
        (v) => v.startsWith("https:"),
        "…",
      )?.issue,
    ).toBe("INVALID_PARAMETER_SYNTAX");
  });

  it("leaves an absent value to `required`, so one gap reports once", () => {
    expect(oneOf("/intent", undefined, ["CAPTURE"], "…")).toBeNull();
    expect(matches("/amount/value", undefined, AMOUNT_VALUE, "…")).toBeNull();
    expect(conforms("/url", "", () => false, "…")).toBeNull();

    const body = bodyOf([
      required("/intent", undefined, "The intent."),
      oneOf("/intent", undefined, ["CAPTURE", "AUTHORIZE"], "Bad intent."),
    ]);
    expect(body.details).toHaveLength(1);
  });

  it("collects every failing rule, in the order they were declared", () => {
    const body = bodyOf([
      required("/intent", undefined, "The intent."),
      requiredList("/purchase_units", undefined, "The purchase units."),
      matches(
        "/purchase_units/@reference_id=='default'/amount/value",
        "ten dollars",
        AMOUNT_VALUE,
        "The amount.",
      ),
    ]);

    expect(body.details.map((d) => [d.field, d.issue])).toEqual([
      ["/intent", "MISSING_REQUIRED_PARAMETER"],
      ["/purchase_units", "MISSING_REQUIRED_PARAMETER"],
      [
        "/purchase_units/@reference_id=='default'/amount/value",
        "INVALID_PARAMETER_SYNTAX",
      ],
    ]);
  });

  it("mints a fresh debug id per response", () => {
    const first = bodyOf([required("/intent", undefined, "…")]);
    const second = bodyOf([required("/intent", undefined, "…")]);
    expect(first.debug_id).not.toBe(second.debug_id);
  });
});

/**
 * The DOMAIN rules, whose whole reason for existing is that a currency code
 * and a money value are wrong in one way as far as the caller is concerned,
 * however they are wrong — and that the vocabulary for saying so belongs to
 * the API FAMILY.
 *
 * Subscriptions v1 answers INVALID_PARAMETER_VALUE for all of it (measured on
 * `POST /v1/billing/subscriptions/{id}/capture`, #228). Orders v2 answers the
 * shape (measured by the contract suite, #219's runs: `currency_code: "US"`
 * is INVALID_STRING_LENGTH), so on that family these rules keep
 * INVALID_PARAMETER_SYNTAX — the shape they check.
 *
 * The matrix is the point either way. `""` and `"   "` are what
 * `required` + `matches` let through between them — one calling a present
 * blank absent, the other skipping it — which is how a code that is not a
 * code reached the store and came back a 422 CURRENCY_MISMATCH before #224.
 */
describe("currencyCode and moneyValue", () => {
  it("reports an absent or null field as MISSING_REQUIRED_PARAMETER", () => {
    for (const vocabulary of [SUBSCRIPTIONS_V1_ISSUES, SHAPE_NAMED_ISSUES]) {
      for (const absent of [undefined, null]) {
        expect(
          currencyCode("/amount/currency_code", absent, "…", vocabulary),
        ).toEqual({
          field: "/amount/currency_code",
          location: "body",
          issue: "MISSING_REQUIRED_PARAMETER",
          description: "…",
        });
        expect(
          moneyValue("/amount/value", absent, AMOUNT_VALUE, "…", vocabulary)
            ?.issue,
        ).toBe("MISSING_REQUIRED_PARAMETER");
      }
    }
    // No `value` key on a missing field: there is nothing to echo.
    expect(
      "value" in
        (currencyCode(
          "/amount/currency_code",
          undefined,
          "…",
          SUBSCRIPTIONS_V1_ISSUES,
        ) ?? {}),
    ).toBe(false);
  });

  // Every way of not being an ISO-4217 code, including the two an SDK
  // produces by accident (a number, an unstringified object).
  const NOT_A_CODE: unknown[] = [
    "",
    "   ",
    "usd",
    "USDD",
    "US",
    "US1",
    840,
    true,
    { code: "USD" },
    ["USD"],
  ];

  it("names every present non-member with the family's own name", () => {
    for (const [vocabulary, issue] of [
      [SUBSCRIPTIONS_V1_ISSUES, "INVALID_PARAMETER_VALUE"],
      [SHAPE_NAMED_ISSUES, "INVALID_PARAMETER_SYNTAX"],
    ] as const) {
      for (const value of NOT_A_CODE) {
        expect(
          currencyCode("/amount/currency_code", value, "…", vocabulary),
          `${issue}: ${JSON.stringify(value ?? null)}`,
        ).toEqual({
          field: "/amount/currency_code",
          value: String(value),
          location: "body",
          issue,
          description: "…",
        });
      }
      expect(
        currencyCode("/amount/currency_code", "USD", "…", vocabulary),
      ).toBeNull();
    }
  });

  it("names a money value the same way, against the caller's pattern", () => {
    for (const [vocabulary, issue] of [
      [SUBSCRIPTIONS_V1_ISSUES, "INVALID_PARAMETER_VALUE"],
      [SHAPE_NAMED_ISSUES, "INVALID_PARAMETER_SYNTAX"],
    ] as const) {
      for (const value of ["", "   ", "-29.00", "29.000", "ten", 29, true]) {
        expect(
          moneyValue("/amount/value", value, AMOUNT_VALUE, "…", vocabulary)
            ?.issue,
          `${issue}: ${String(value)}`,
        ).toBe(issue);
      }
      expect(
        moneyValue("/amount/value", "29.00", AMOUNT_VALUE, "…", vocabulary),
      ).toBeNull();
      // The pattern stays the caller's: Orders v2's breakdown components take
      // a negative value at 400 and refuse it at 422 instead, and the domain
      // rule does not overrule that.
      expect(
        moneyValue("/amount/value", "-29.00", MONEY_VALUE, "…", vocabulary),
      ).toBeNull();
    }
  });

  it("reports one detail per field, so a blank never reports twice", () => {
    // The bug this shape prevents: `required` counts `""` as absent, so
    // pairing it with a domain rule would answer one blank code with both
    // MISSING_REQUIRED_PARAMETER and the value refusal. The domain rule owns
    // presence, so there is only ever one.
    const body = bodyOf([
      currencyCode(
        "/amount/currency_code",
        "",
        "The code.",
        SUBSCRIPTIONS_V1_ISSUES,
      ),
      moneyValue(
        "/amount/value",
        "",
        AMOUNT_VALUE,
        "The value.",
        SUBSCRIPTIONS_V1_ISSUES,
      ),
    ]);
    expect(body.details.map((d) => [d.field, d.issue])).toEqual([
      ["/amount/currency_code", "INVALID_PARAMETER_VALUE"],
      ["/amount/value", "INVALID_PARAMETER_VALUE"],
    ]);
  });
});
