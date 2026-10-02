/**
 * Payments v2 `POST /v2/payments/find-eligible-methods`, offline.
 *
 * Every refusal asserted here was measured on api-m.sandbox.paypal.com on
 * 2026-10-01 (#619, and again in PR #699's review), and so was the order
 * between the layers. Each is pinned with sandbox's own envelope, field name
 * and issue, because the route is ungated: the gate in lib/emulator/openapi
 * would answer each of them INVALID_REQUEST with a JSON pointer, which is the
 * wrong envelope on the field rules and the wrong field name on all of them.
 *
 * The answers go through `handleEmulatorRequest`, the router, so a test also
 * proves the route is dispatched and that the gate leaves it to its handler.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type * as AuthModule from "@/lib/emulator/auth";
import type * as HandlersModule from "@/lib/emulator/handlers";
import type { EmulatorResponse } from "@/lib/emulator/wire";

tempDataDir("find-eligible-methods", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

let handlers: typeof HandlersModule;
let token: string;

beforeAll(async () => {
  handlers = await import("@/lib/emulator/handlers");
  const auth: typeof AuthModule = await import("@/lib/emulator/auth");
  token = auth.issueToken().accessToken;
});

const PATH = ["v2", "payments", "find-eligible-methods"];

/** The body the v6 web SDK sample's server sends. */
const SAMPLE = {
  customer: { country_code: "US" },
  purchase_units: [{ amount: { currency_code: "USD", value: "100.00" } }],
};

function find(payload: unknown): Promise<EmulatorResponse> {
  return handlers.handleEmulatorRequest(
    "POST",
    PATH,
    // An array body reaches the router as it arrived (app/api/mock's
    // readBody hands a JSON array through), which is the malformed case.
    payload as Record<string, unknown>,
    new URLSearchParams(),
    { headers: new Headers({ authorization: `Bearer ${token}` }) },
  );
}

function body(res: EmulatorResponse): Record<string, unknown> {
  return (res.body ?? {}) as Record<string, unknown>;
}

function withPreferences(preferences: unknown): Record<string, unknown> {
  return { ...SAMPLE, preferences };
}

describe("find-eligible-methods answers", () => {
  it("names PayPal as the only eligible method, with the buyer's country", async () => {
    const res = await find(SAMPLE);
    expect(res.status).toBe(200);
    expect(body(res)).toEqual({
      eligible_methods: { paypal: { can_be_vaulted: true } },
      supplementary_data: { buyer_country_code: "US" },
    });
  });

  it("answers an empty body, and invents no buyer country it was not given", async () => {
    // Sandbox answers `{}` 200 too, with a country it works out from the
    // request; the emulator has nothing to work one out from.
    const res = await find({});
    expect(res.status).toBe(200);
    expect(body(res)).toEqual({
      eligible_methods: { paypal: { can_be_vaulted: true } },
    });
  });

  it.each([
    ["INCLUDE naming PayPal", "INCLUDE", ["PAYPAL", "VENMO"], true],
    ["INCLUDE leaving PayPal out", "INCLUDE", ["VENMO"], false],
    ["EXCLUDE naming PayPal", "EXCLUDE", ["PAYPAL"], false],
    ["EXCLUDE leaving PayPal in", "EXCLUDE", ["VENMO"], true],
  ])(
    "honours a payment-source constraint: %s",
    async (_name, constraint_type, payment_sources, eligible) => {
      const res = await find(
        withPreferences({
          payment_source_constraint: { constraint_type, payment_sources },
        }),
      );
      expect(res.status).toBe(200);
      expect(body(res).eligible_methods).toEqual(
        eligible ? { paypal: { can_be_vaulted: true } } : {},
      );
    },
  );

  it.each([
    ["a negative value, which PayPal's pattern accepts", "-5"],
    ["an empty value", ""],
    ["a number, read as its text", 100],
  ])("boundary, accepts %s", async (_name, value) => {
    const res = await find({
      purchase_units: [{ amount: { currency_code: "USD", value } }],
    });
    expect(res.status).toBe(200);
  });

  it("reads a null member as one the body left out", async () => {
    // Measured: a null country answers 200 like an absent one, and a null
    // value is answered as an absent value is.
    const res = await find({
      customer: { country_code: null },
      purchase_units: [{ amount: { currency_code: "USD", value: null } }],
    });
    expect(res.status).toBe(200);
    expect(body(res)).toEqual({
      eligible_methods: { paypal: { can_be_vaulted: true } },
    });
  });

  it.each([
    ["customer", { ...SAMPLE, customer: null }],
    ["purchase_units", { ...SAMPLE, purchase_units: null }],
    ["amount", { ...SAMPLE, purchase_units: [{ amount: null }] }],
    ["preferences", withPreferences(null)],
    ["payment_flow", withPreferences({ payment_flow: null })],
    [
      "include_account_details",
      withPreferences({ include_account_details: null }),
    ],
    ["include_vault_tokens", withPreferences({ include_vault_tokens: null })],
    [
      "payment_source_constraint",
      withPreferences({ payment_source_constraint: null }),
    ],
  ])(
    "reads a null %s as absent, where an object belongs",
    async (_name, payload) => {
      // Measured on each member: 200, as the body without it answers.
      const res = await find(payload);
      expect(res.status).toBe(200);
      expect(body(res).eligible_methods).toEqual({
        paypal: { can_be_vaulted: true },
      });
    },
  );

  it("boundary, accepts ten purchase units and refuses eleven", async () => {
    const unit = { amount: { currency_code: "USD", value: "1.00" } };
    expect(
      (await find({ purchase_units: Array.from({ length: 10 }, () => unit) }))
        .status,
    ).toBe(200);
    const eleven = await find({
      purchase_units: Array.from({ length: 11 }, () => unit),
    });
    expect(eleven.status).toBe(400);
    expect(body(eleven).details).toEqual([
      {
        field: "eligibility_purchase_unit_requests",
        issue: "INVALID_ARRAY_LENGTH",
      },
    ]);
  });
});

describe("find-eligible-methods refuses a malformed structure", () => {
  it.each([
    ["an array body", [], ""],
    ["a customer that is not an object", { customer: "x" }, "customer"],
    [
      "purchase units that are not an array",
      { purchase_units: "x" },
      "purchase_units",
    ],
    [
      "a purchase unit that is not an object",
      { purchase_units: ["x"] },
      "purchase_units",
    ],
    [
      "a purchase unit that is null",
      { purchase_units: [null] },
      "purchase_units",
    ],
    [
      "an amount that is not an object",
      { purchase_units: [{ amount: "x" }] },
      "purchase_units.amount",
    ],
    [
      "a country that is a structure",
      { customer: { country_code: {} } },
      "customer.country_code",
    ],
    [
      "a country that is an array",
      { customer: { country_code: [] } },
      "customer.country_code",
    ],
    [
      "a currency that is a structure",
      { purchase_units: [{ amount: { currency_code: {}, value: "1.00" } }] },
      "purchase_units.amount.currency_code",
    ],
    [
      "a value that is a structure",
      { purchase_units: [{ amount: { currency_code: "USD", value: {} } }] },
      "purchase_units.amount.value",
    ],
    [
      "a value that is an array",
      { purchase_units: [{ amount: { currency_code: "USD", value: [] } }] },
      "purchase_units.amount.value",
    ],
    [
      "a structure in the second unit, under the same field name",
      {
        purchase_units: [
          { amount: { currency_code: "USD", value: "1.00" } },
          { amount: { currency_code: "USD", value: {} } },
        ],
      },
      "purchase_units.amount.value",
    ],
    ["preferences that are not an object", withPreferences("x"), "preferences"],
    [
      "a payment flow outside its enum",
      withPreferences({ payment_flow: "BOGUS" }),
      "preferences.payment_flow",
    ],
    [
      "a flag that is not a boolean",
      withPreferences({ include_account_details: "yes" }),
      "preferences.include_account_details",
    ],
    [
      "a constraint type that is a structure",
      withPreferences({
        payment_source_constraint: {
          constraint_type: {},
          payment_sources: ["PAYPAL"],
        },
      }),
      "preferences.payment_source_constraint.constraint_type",
    ],
    [
      "a payment source that is a structure",
      withPreferences({
        payment_source_constraint: {
          constraint_type: "INCLUDE",
          payment_sources: ["PAYPAL", []],
        },
      }),
      "preferences.payment_source_constraint.payment_sources",
    ],
  ])("400 MALFORMED_REQUEST_JSON for %s", async (_name, payload, field) => {
    const res = await find(payload);
    expect(res.status).toBe(400);
    expect(body(res).name).toBe("INVALID_REQUEST");
    expect(body(res).details).toEqual([
      expect.objectContaining({
        field,
        location: "body",
        issue: "MALFORMED_REQUEST_JSON",
      }),
    ]);
  });

  it.each([
    [
      "currency first",
      { currency_code: {}, value: {} },
      "purchase_units.amount.currency_code",
    ],
    [
      "value first",
      { value: {}, currency_code: {} },
      "purchase_units.amount.value",
    ],
  ])(
    "reports the amount member the body writes first: %s",
    async (_name, amount, field) => {
      const res = await find({ purchase_units: [{ amount }] });
      expect(body(res).details).toEqual([
        expect.objectContaining({ field, issue: "MALFORMED_REQUEST_JSON" }),
      ]);
    },
  );
});

describe("find-eligible-methods refuses a payment-source constraint value", () => {
  it.each([
    [
      "a constraint type outside its enum",
      { constraint_type: "BOGUS", payment_sources: ["PAYPAL"] },
      "preferences/constraint_type",
    ],
    [
      "a payment source in the wrong case",
      { constraint_type: "INCLUDE", payment_sources: ["PAYPAL", "paypal"] },
      "preferences/payment_sources/1",
    ],
    [
      "a null payment source",
      { constraint_type: "INCLUDE", payment_sources: [null] },
      "preferences/payment_sources/0",
    ],
  ])("400 INVALID_PARAMETER_VALUE for %s", async (_name, constraint, field) => {
    const res = await find(
      withPreferences({ payment_source_constraint: constraint }),
    );
    expect(res.status).toBe(400);
    expect(body(res).name).toBe("INVALID_REQUEST");
    expect(body(res).details).toEqual([
      expect.objectContaining({ field, issue: "INVALID_PARAMETER_VALUE" }),
    ]);
  });
});

describe("find-eligible-methods refuses a field rule", () => {
  it("answers sandbox's VALIDATION_ERROR envelope, every rule at once", async () => {
    const res = await find({
      customer: { country_code: "USA" },
      purchase_units: [],
    });
    expect(res.status).toBe(400);
    expect(body(res)).toEqual({
      name: "VALIDATION_ERROR",
      details: [
        { field: "customer.country_code", issue: "INVALID_STRING_LENGTH" },
        { field: "customer.country_code", issue: "INVALID_PARAMETER_SYNTAX" },
        {
          field: "eligibility_purchase_unit_requests",
          issue: "INVALID_ARRAY_LENGTH",
        },
      ],
      message: "Invalid request. See details.",
      information_link:
        "https://developer.paypal.com/docs/api/payments/#errors",
      debug_id: expect.stringMatching(/^mock-/),
    });
  });

  it.each([
    [
      "a lower-case country",
      { customer: { country_code: "us" } },
      [{ field: "customer.country_code", issue: "INVALID_PARAMETER_SYNTAX" }],
    ],
    [
      "a numeric country",
      { customer: { country_code: 12 } },
      [{ field: "customer.country_code", issue: "INVALID_PARAMETER_SYNTAX" }],
    ],
    [
      "no purchase units",
      { purchase_units: [] },
      [
        {
          field: "eligibility_purchase_unit_requests",
          issue: "INVALID_ARRAY_LENGTH",
        },
      ],
    ],
    [
      "a missing currency, once for two units",
      { purchase_units: [{ amount: {} }, { amount: { value: "1.00" } }] },
      [{ field: "currency_code", issue: "MISSING_REQUIRED_PARAMETER" }],
    ],
    [
      "a currency that is null, read as missing",
      { purchase_units: [{ amount: { currency_code: null, value: "1.00" } }] },
      [{ field: "currency_code", issue: "MISSING_REQUIRED_PARAMETER" }],
    ],
    [
      "a two-letter currency",
      { purchase_units: [{ amount: { currency_code: "US", value: "1.00" } }] },
      [{ field: "currency_code", issue: "INVALID_STRING_LENGTH" }],
    ],
    [
      "a boolean currency, read as its text",
      { purchase_units: [{ amount: { currency_code: true, value: "1.00" } }] },
      [{ field: "currency_code", issue: "INVALID_STRING_LENGTH" }],
    ],
    [
      "a value that is not a number",
      { purchase_units: [{ amount: { currency_code: "USD", value: "abc" } }] },
      [{ field: "value", issue: "INVALID_PARAMETER_SYNTAX" }],
    ],
    [
      "a boolean value, read as its text",
      { purchase_units: [{ amount: { currency_code: "USD", value: true } }] },
      [{ field: "value", issue: "INVALID_PARAMETER_SYNTAX" }],
    ],
    [
      "a constraint with no payment sources",
      withPreferences({
        payment_source_constraint: { constraint_type: "INCLUDE" },
      }),
      [{ field: "payment_sources", issue: "MISSING_REQUIRED_PARAMETER" }],
    ],
    [
      "a constraint with an empty payment-source list",
      withPreferences({
        payment_source_constraint: {
          constraint_type: "INCLUDE",
          payment_sources: [],
        },
      }),
      [{ field: "payment_sources", issue: "INVALID_ARRAY_LENGTH" }],
    ],
    [
      "a constraint with no type",
      withPreferences({
        payment_source_constraint: { payment_sources: ["PAYPAL"] },
      }),
      [{ field: "constraint_type", issue: "MISSING_REQUIRED_PARAMETER" }],
    ],
    [
      "a constraint whose type is null, read as missing",
      withPreferences({
        payment_source_constraint: {
          constraint_type: null,
          payment_sources: ["PAYPAL"],
        },
      }),
      [{ field: "constraint_type", issue: "MISSING_REQUIRED_PARAMETER" }],
    ],
    [
      "a constraint whose payment sources are null, read as missing",
      withPreferences({
        payment_source_constraint: {
          constraint_type: "INCLUDE",
          payment_sources: null,
        },
      }),
      [{ field: "payment_sources", issue: "MISSING_REQUIRED_PARAMETER" }],
    ],
  ])("400 VALIDATION_ERROR for %s", async (_name, payload, details) => {
    const res = await find(payload);
    expect(res.status).toBe(400);
    expect(body(res).name).toBe("VALIDATION_ERROR");
    expect(body(res).details).toEqual(details);
  });

  it("answers a boolean country with both country issues", async () => {
    // "true" is four characters and not a code. Sandbox's order between the
    // two issues differs from its order for "USA", so only the set is pinned.
    const res = await find({ customer: { country_code: true } });
    expect(body(res).name).toBe("VALIDATION_ERROR");
    expect(body(res).details).toHaveLength(2);
    expect(body(res).details).toEqual(
      expect.arrayContaining([
        { field: "customer.country_code", issue: "INVALID_STRING_LENGTH" },
        { field: "customer.country_code", issue: "INVALID_PARAMETER_SYNTAX" },
      ]),
    );
  });
});

describe("find-eligible-methods refuses a business rule", () => {
  it.each([
    ["a lower-case code", "usd"],
    ["a code with a digit", "US1"],
    ["a three-digit number, read as its text", 123],
  ])("422 INVALID_CURRENCY_CODE for %s", async (_name, currency_code) => {
    const res = await find({
      purchase_units: [{ amount: { currency_code, value: "1.00" } }],
    });
    expect(res.status).toBe(422);
    expect(body(res).name).toBe("UNPROCESSABLE_ENTITY");
    expect(body(res).details).toEqual([
      expect.objectContaining({
        field: "/purchase_units/0/amount/currency_code",
        location: "body",
        issue: "INVALID_CURRENCY_CODE",
      }),
    ]);
  });

  it("names the first unit whose currency is refused, by its index", async () => {
    const unit = (currency_code: string) => ({
      amount: { currency_code, value: "1.00" },
    });
    const second = await find({ purchase_units: [unit("USD"), unit("usd")] });
    expect(body(second).details).toEqual([
      expect.objectContaining({
        field: "/purchase_units/1/amount/currency_code",
      }),
    ]);
    const both = await find({ purchase_units: [unit("usd"), unit("eur")] });
    expect(body(both).details).toEqual([
      expect.objectContaining({
        field: "/purchase_units/0/amount/currency_code",
      }),
    ]);
  });

  it("refuses C2 as a country PayPal does not accept here, after its pattern passes", async () => {
    const res = await find({ customer: { country_code: "C2" } });
    expect(res.status).toBe(422);
    expect(body(res).details).toEqual([
      expect.objectContaining({
        field: "customer/country_code",
        issue: "INVALID_COUNTRY_CODE",
      }),
    ]);
  });
});

describe("find-eligible-methods refuses one layer at a time", () => {
  it("refuses the structure before the fields, as sandbox does", async () => {
    // A bad country beside a malformed purchase-unit list: the deserializer
    // answers, and the validator never runs. This exact body was measured.
    const res = await find({
      customer: { country_code: "USA" },
      purchase_units: "x",
    });
    expect(body(res).name).toBe("INVALID_REQUEST");
    expect(body(res).details).toEqual([
      expect.objectContaining({
        field: "purchase_units",
        issue: "MALFORMED_REQUEST_JSON",
      }),
    ]);
  });

  it("refuses a field rule before a business rule, as sandbox does", async () => {
    const res = await find({
      purchase_units: [{ amount: { currency_code: "usd", value: "abc" } }],
    });
    expect(res.status).toBe(400);
    expect(body(res).details).toEqual([
      { field: "value", issue: "INVALID_PARAMETER_SYNTAX" },
    ]);
  });

  it("refuses the currency before the country, as sandbox does", async () => {
    const res = await find({
      customer: { country_code: "C2" },
      purchase_units: [{ amount: { currency_code: "usd", value: "1.00" } }],
    });
    expect(res.status).toBe(422);
    expect(body(res).details).toEqual([
      expect.objectContaining({ issue: "INVALID_CURRENCY_CODE" }),
    ]);
  });

  it.each([
    [
      "a three-letter country answers the field rule",
      { customer: { country_code: "USA" } },
      "VALIDATION_ERROR",
    ],
    [
      "a lower-case currency answers the currency",
      {
        purchase_units: [{ amount: { currency_code: "usd", value: "1.00" } }],
      },
      "UNPROCESSABLE_ENTITY",
    ],
    [
      "C2 answers the country",
      { customer: { country_code: "C2" } },
      "UNPROCESSABLE_ENTITY",
    ],
  ])(
    "refuses an unknown constraint value last, as sandbox does: %s",
    async (_name, payload, name) => {
      // Each body was measured with an unknown constraint type and again
      // with an unknown payment source: the other refusal answered both.
      for (const constraint of [
        { constraint_type: "BOGUS", payment_sources: ["PAYPAL"] },
        { constraint_type: "INCLUDE", payment_sources: ["BOGUS"] },
      ]) {
        const res = await find({
          ...SAMPLE,
          ...payload,
          preferences: { payment_source_constraint: constraint },
        });
        expect(body(res).name).toBe(name);
      }
    },
  );

  it("refuses a structure in the constraint first, ahead of the 422s", async () => {
    for (const constraint of [
      { constraint_type: [], payment_sources: ["PAYPAL"] },
      { constraint_type: "INCLUDE", payment_sources: [{}] },
    ]) {
      const res = await find({
        customer: { country_code: "C2" },
        purchase_units: [{ amount: { currency_code: "usd", value: "1.00" } }],
        preferences: { payment_source_constraint: constraint },
      });
      expect(res.status).toBe(400);
      expect(body(res).details).toEqual([
        expect.objectContaining({ issue: "MALFORMED_REQUEST_JSON" }),
      ]);
    }
  });
});
