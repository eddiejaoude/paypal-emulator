/**
 * The Orders v2 body mapper (lib/order-mapping.ts).
 *
 * Its hardest caller is the recording proxy, which hands it the log copy of
 * whatever PayPal answered on its way back to the developer's app: it may be
 * truncated, it may be an error object, it may be the placeholder the proxy
 * writes for bytes that were never text. None of those may throw, and none of
 * them may become a payment row, because a row PayPal Emulator cannot reconcile is
 * worse than no row at all.
 *
 * No database and no network: the module reads no environment and writes
 * nothing, so the wire body in and the row out are the whole contract.
 */
import { describe, expect, it } from "vitest";
import { orderFromResponseBody } from "@/lib/order-mapping";
import { SAMPLE_TRANSACTIONS } from "@/lib/sample-ids";
import { customerLabelFor } from "@/types";

const ORDER_ID = SAMPLE_TRANSACTIONS.referencedOrder;

/** A body that carries the money where a GET by id reports it. */
function fullRepresentation(amount: unknown) {
  return JSON.stringify({
    id: ORDER_ID,
    status: "COMPLETED",
    intent: "CAPTURE",
    purchase_units: [{ amount }],
  });
}

describe("orderFromResponseBody", () => {
  it.each([
    // A stored log body is truncated at a byte budget, so the proxy regularly
    // hands this mapper half an object.
    ["a truncated body that is no longer JSON", `{"id":"${ORDER_ID}","stat`],
    ["an empty body", ""],
    [
      "a PayPal error object",
      JSON.stringify({
        name: "UNPROCESSABLE_ENTITY",
        message: "The requested action could not be performed.",
        debug_id: "b8d3b0a1c4e2f",
        details: [{ issue: "ORDER_ALREADY_CAPTURED" }],
      }),
    ],
    [
      "the placeholder standing in for bytes that were never text",
      "<binary application/pdf, 8213 bytes>",
    ],
    ["a JSON array", "[]"],
    ["a JSON null", "null"],
    [
      "an order with no id to key a row on",
      JSON.stringify({
        status: "COMPLETED",
        purchase_units: [{ amount: { value: "10.00", currency_code: "USD" } }],
      }),
    ],
    [
      "a minimal create, whose answer carries no money",
      JSON.stringify({
        id: ORDER_ID,
        status: "CREATED",
        links: [
          {
            href: `https://api-m.sandbox.paypal.com/v2/checkout/orders/${ORDER_ID}`,
            rel: "self",
          },
        ],
      }),
    ],
    [
      "an order whose purchase_units is not an array",
      JSON.stringify({ id: ORDER_ID, status: "COMPLETED", purchase_units: "" }),
    ],
    [
      "an amount with a currency but no value",
      fullRepresentation({ currency_code: "USD" }),
    ],
    [
      "an amount with a value but no currency",
      fullRepresentation({ value: "10.00" }),
    ],
    [
      "an amount whose value is not a number at all",
      fullRepresentation({ value: "ten dollars", currency_code: "USD" }),
    ],
  ])("writes no row for %s", (_case, body) => {
    expect(orderFromResponseBody(body)).toBeNull();
  });

  it.each([
    [
      "the currency code arrives as a number",
      { value: "10.00", currency_code: 840 },
    ],
    ["the value arrives as a number", { value: 10, currency_code: "USD" }],
  ])("writes no row when %s", (_case, amount) => {
    // A row stored with a currency of 840 renders as `RangeError: Invalid
    // currency code` out of Intl.NumberFormat on every page that lists it,
    // so the body has to be refused here rather than formatted downstream.
    expect(orderFromResponseBody(fullRepresentation(amount))).toBeNull();
  });

  it("reads the amount a capture response reports under payments.captures", () => {
    const row = orderFromResponseBody(
      JSON.stringify({
        id: ORDER_ID,
        status: "COMPLETED",
        intent: "CAPTURE",
        create_time: "2026-03-04T10:15:00Z",
        payer: {
          email_address: "buyer@example.com",
          name: { given_name: "Ada", surname: "Lovelace" },
        },
        purchase_units: [
          {
            payments: {
              captures: [{ amount: { value: "42.50", currency_code: "GBP" } }],
            },
          },
        ],
      }),
    );

    expect(row).toEqual({
      kind: "order",
      id: ORDER_ID,
      status: "COMPLETED",
      amount: 42.5,
      currency: "GBP",
      customer: "buyer@example.com",
      customerName: "Ada Lovelace",
      createdAt: "2026-03-04T10:15:00Z",
      intent: "CAPTURE",
    });
  });

  it.each([
    [
      "the fee PayPal reported, signed as Transaction Search signs it",
      "GBP",
      -1.73,
    ],
    [
      "no fee when it is in another currency than the payment",
      "EUR",
      undefined,
    ],
  ] as const)(
    "reads %s from a capture's receivable breakdown (#334)",
    (_case, feeCurrency, fee) => {
      const row = orderFromResponseBody(
        JSON.stringify({
          id: ORDER_ID,
          status: "COMPLETED",
          purchase_units: [
            {
              payments: {
                captures: [
                  {
                    amount: { value: "42.50", currency_code: "GBP" },
                    seller_receivable_breakdown: {
                      paypal_fee: { value: "1.73", currency_code: feeCurrency },
                    },
                  },
                ],
              },
            },
          ],
        }),
      );

      expect(row?.fee).toBe(fee);
    },
  );

  it("reads the amount an authorize response reports under payments.authorizations", () => {
    const row = orderFromResponseBody(
      JSON.stringify({
        id: ORDER_ID,
        status: "COMPLETED",
        intent: "AUTHORIZE",
        create_time: "2026-03-04T10:15:00Z",
        purchase_units: [
          {
            payments: {
              authorizations: [
                { amount: { value: "99.99", currency_code: "EUR" } },
              ],
            },
          },
        ],
      }),
    );

    expect(row?.amount).toBe(99.99);
    expect(row?.currency).toBe("EUR");
    expect(row?.intent).toBe("AUTHORIZE");
  });

  it("prefers the purchase unit's own total over the amount a capture moved", () => {
    // A partial capture reports both. The order's total is the order's total.
    const row = orderFromResponseBody(
      JSON.stringify({
        id: ORDER_ID,
        status: "COMPLETED",
        purchase_units: [
          {
            amount: { value: "100.00", currency_code: "USD" },
            payments: {
              captures: [{ amount: { value: "40.00", currency_code: "USD" } }],
            },
          },
        ],
      }),
    );

    expect(row?.amount).toBe(100);
  });

  it("stores a created-but-unapproved order as pending", () => {
    // A create asked for the full representation does carry the money, so
    // unlike the minimal answer above it is a row, and CREATED is the wire
    // word for what PayPal Emulator's payments model calls PENDING.
    const row = orderFromResponseBody(
      JSON.stringify({
        id: ORDER_ID,
        status: "CREATED",
        intent: "CAPTURE",
        purchase_units: [{ amount: { value: "5.00", currency_code: "USD" } }],
      }),
    );

    expect(row?.status).toBe("PENDING");
    expect(row?.amount).toBe(5);
  });

  it.each([
    ["APPROVED", "APPROVED"],
    ["VOIDED", "VOIDED"],
    ["PAYER_ACTION_REQUIRED", "PENDING"],
    ["SAVED", "PENDING"],
  ])("maps the wire status %s to %s", (wire, stored) => {
    const row = orderFromResponseBody(
      JSON.stringify({
        id: ORDER_ID,
        status: wire,
        purchase_units: [{ amount: { value: "5.00", currency_code: "USD" } }],
      }),
    );

    expect(row?.status).toBe(stored);
  });

  it("leaves the customer empty rather than inventing one from a missing payer", () => {
    const row = orderFromResponseBody(
      fullRepresentation({ value: "10.00", currency_code: "USD" }),
    );

    expect(row?.customer).toBe("");
    expect(row?.customerName).toBeUndefined();
  });

  it("ignores payer fields that are not text", () => {
    // Same reason as the currency: the wire types promise strings, a proxied
    // body promises nothing, and the Customers page groups people by this.
    const row = orderFromResponseBody(
      JSON.stringify({
        id: ORDER_ID,
        status: "COMPLETED",
        purchase_units: [{ amount: { value: "10.00", currency_code: "USD" } }],
        payer: { email_address: 42, name: { given_name: 7, surname: null } },
      }),
    );

    expect(row?.customer).toBe("");
    expect(row?.customerName).toBeUndefined();
  });

  it("keeps a half-named payer's name without a stray space", () => {
    const row = orderFromResponseBody(
      JSON.stringify({
        id: ORDER_ID,
        status: "COMPLETED",
        purchase_units: [{ amount: { value: "10.00", currency_code: "USD" } }],
        payer: { name: { surname: "Lovelace" } },
      }),
    );

    expect(row?.customerName).toBe("Lovelace");
  });

  it("dates an order PayPal reported without a create_time", () => {
    const row = orderFromResponseBody(
      fullRepresentation({ value: "10.00", currency_code: "USD" }),
    );

    expect(Number.isFinite(Date.parse(row?.createdAt ?? ""))).toBe(true);
  });
});

/**
 * What the Payments list and a payment's own page show for the customer of a
 * mapped row (#552). An order seen before a payer approved it names nobody,
 * and the label must still be a word rather than an empty string.
 */
describe("customerLabelFor", () => {
  /** A completed order whose answer carried `payer`, verbatim. */
  function rowWithPayer(payer: unknown) {
    const row = orderFromResponseBody(
      JSON.stringify({
        id: ORDER_ID,
        status: "COMPLETED",
        purchase_units: [{ amount: { value: "10.00", currency_code: "USD" } }],
        ...(payer === undefined ? {} : { payer }),
      }),
    );
    if (!row) throw new Error("the fixture order did not map to a row");
    return row;
  }

  it.each([
    [
      "a payer with a name and an email",
      {
        email_address: "buyer@example.com",
        name: { given_name: "Ada", surname: "Lovelace" },
      },
      "Ada Lovelace",
    ],
    [
      "a payer with only an email",
      { email_address: "buyer@example.com" },
      "buyer@example.com",
    ],
    ["a payer with only a name", { name: { surname: "Lovelace" } }, "Lovelace"],
    ["no payer at all (before approval)", undefined, "unknown"],
    ["an empty payer object", {}, "unknown"],
    [
      "payer fields that are not text",
      { email_address: 42, name: { given_name: 7, surname: null } },
      "unknown",
    ],
  ])("shows %s as %j", (_case, payer, expected) => {
    expect(customerLabelFor(rowWithPayer(payer))).toBe(expected);
  });

  it("treats an empty stored name as no name", () => {
    const row = { ...rowWithPayer(undefined), customerName: "" };

    expect(customerLabelFor(row)).toBe("unknown");
    expect(customerLabelFor({ ...row, customer: "buyer@example.com" })).toBe(
      "buyer@example.com",
    );
  });
});
