import { describe, expect, it } from "vitest";
import {
  AMOUNT_VALUE,
  conforms,
  CURRENCY_CODE,
  matches,
  oneOf,
  required,
  requiredList,
  validate,
  validateOrdersV2,
  type ValidationDetail,
} from "@/lib/emulator/validate";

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
    expect(matches("/amount/value", "12.345", AMOUNT_VALUE, "…")).toEqual({
      field: "/amount/value",
      value: "12.345",
      location: "body",
      issue: "INVALID_PARAMETER_SYNTAX",
      description: "…",
    });
    // A number where PayPal requires a string is a syntax error too.
    expect(matches("/amount/value", 25, AMOUNT_VALUE, "…")?.issue).toBe(
      "INVALID_PARAMETER_SYNTAX",
    );
    expect(
      matches("/amount/currency_code", "usd", CURRENCY_CODE, "…")?.issue,
    ).toBe("INVALID_PARAMETER_SYNTAX");
    expect(
      matches("/amount/currency_code", "EURO", CURRENCY_CODE, "…")?.issue,
    ).toBe("INVALID_PARAMETER_SYNTAX");
    expect(
      matches("/amount/currency_code", "EUR", CURRENCY_CODE, "…"),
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
