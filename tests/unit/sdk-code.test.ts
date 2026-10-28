import { describe, expect, it } from "vitest";
import {
  generateSdkCode,
  matchOperation,
  type CodeRequest,
} from "@/lib/sdk-code";
import sdkModel from "@/lib/sdk-code/paypal-server-sdk.json";
import { CATALOG_INDEX } from "@/lib/explorer/catalog";
import { MASK } from "@/lib/redact";

/**
 * The SDK code generator (#362). The generated TypeScript was type-checked
 * against @paypal/paypal-server-sdk 2.5.0 and run with its HTTP layer
 * intercepted when the generator landed (see the pull request); what these
 * tests hold is the contract that made that possible: JSON keys become the
 * SDK's property names, enum strings become members, every header and query
 * parameter maps to an argument, and anything the SDK cannot say is refused
 * by name rather than dropped.
 */

const RECORDED_AUTH = { authorization: `Bearer ${MASK}` };

function generate(request: Partial<CodeRequest> & { path: string }) {
  return generateSdkCode({ method: "GET", headers: {}, ...request });
}

function code(request: Partial<CodeRequest> & { path: string }): string {
  const result = generate(request);
  if (!result.ok) throw new Error(`refused: ${result.reason}`);
  return result.code;
}

describe("generateSdkCode", () => {
  it("writes a capture with its id, idempotency key and Prefer header, and no credential", () => {
    const result = generate({
      method: "POST",
      path: "/v2/checkout/orders/ORD-CAPTURE-1/capture",
      headers: {
        ...RECORDED_AUTH,
        "content-type": "application/json",
        "paypal-request-id": "paypal-emulator-123",
        prefer: "return=representation",
      },
      body: "{}",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.call).toBe("OrdersController.captureOrder");
    expect(result.file).toBe("lib/capture-order.ts");
    expect(result.code).toContain(
      `await ordersController.captureOrder({
      id: "ORD-CAPTURE-1",
      paypalRequestId: "paypal-emulator-123",
      prefer: "return=representation",
      body: {},
    });`,
    );
    expect(result.code).toContain('import { paypal } from "./paypal";');
    expect(result.code).toContain("error instanceof ApiError");
    expect(result.code).not.toContain(MASK);
    expect(result.code).not.toMatch(/bearer/i);
  });

  it("renames JSON keys to the SDK's properties and writes enum values as members", () => {
    const text = code({
      method: "POST",
      path: "/v2/checkout/orders",
      body: JSON.stringify({
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "42.00" } }],
      }),
    });
    expect(text).toContain("CheckoutPaymentIntent,");
    expect(text).toContain("intent: CheckoutPaymentIntent.Capture,");
    expect(text).toContain("purchaseUnits: [");
    expect(text).toContain('currencyCode: "USD",');
    expect(text).not.toContain("purchase_units");
  });

  it("passes a PATCH value through untouched, keeping PayPal's own keys", () => {
    const text = code({
      method: "PATCH",
      path: "/v2/checkout/orders/ORD-1",
      body: JSON.stringify([
        {
          op: "replace",
          path: "/purchase_units/@reference_id=='default'/amount",
          value: { currency_code: "USD", value: "10.00" },
        },
      ]),
    });
    expect(text).toContain("op: PatchOp.Replace,");
    expect(text).toContain('"currency_code": "USD"');
  });

  it("converts query parameters to the scalar types the SDK declares", () => {
    const text = code({
      path: "/v1/billing/plans?product_id=PROD-1&page_size=10&total_required=true",
    });
    expect(text).toContain('productId: "PROD-1",');
    expect(text).toContain("pageSize: 10,");
    expect(text).toContain("totalRequired: true,");
  });

  it("calls a positional method with its id, and an all-optional one with an empty object", () => {
    expect(code({ path: "/v1/billing/plans/P-1" })).toContain(
      'subscriptionsController.getBillingPlan("P-1")',
    );
    expect(code({ path: "/v1/reporting/balances" })).toContain(
      "transactionSearchController.searchBalances({})",
    );
  });

  it("decodes an encoded path segment, which the SDK encodes again", () => {
    expect(code({ path: "/v2/checkout/orders/A%2FB" })).toContain('id: "A/B",');
  });

  it("ignores the headers the SDK sets itself", () => {
    expect(
      generate({
        path: "/v2/checkout/orders/ORD-1",
        headers: {
          Authorization: `Bearer ${MASK}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
      }).ok,
    ).toBe(true);
  });

  // Every row is a request the SDK cannot send as it stands: the answer has to
  // name why, so the page can show it above the cURL fallback.
  it.each<[string, Partial<CodeRequest> & { path: string }, string]>([
    [
      "an operation the SDK has no method for",
      { method: "POST", path: "/v2/invoicing/invoices", body: "{}" },
      "has no method for POST /v2/invoicing/invoices",
    ],
    [
      "the token exchange, which the SDK client performs itself",
      { method: "POST", path: "/v1/oauth2/token" },
      "access token",
    ],
    [
      "a body field the SDK model does not have",
      {
        method: "POST",
        path: "/v2/payments/captures/CAP-1/refund",
        body: JSON.stringify({ note: "late" }),
      },
      'no "note" field on RefundRequest',
    ],
    [
      "an enum value the SDK does not list",
      {
        method: "POST",
        path: "/v2/checkout/orders",
        body: JSON.stringify({ intent: "SALE", purchase_units: [] }),
      },
      'no CheckoutPaymentIntent member for "SALE"',
    ],
    [
      "an enum value that names an Object.prototype member",
      {
        method: "POST",
        path: "/v2/checkout/orders",
        body: JSON.stringify({ intent: "constructor", purchase_units: [] }),
      },
      'no CheckoutPaymentIntent member for "constructor"',
    ],
    [
      "a field the SDK model requires and the request leaves out",
      {
        method: "POST",
        path: "/v2/checkout/orders",
        body: JSON.stringify({ purchase_units: [] }),
      },
      'requires "intent"',
    ],
    [
      "a number where the SDK types a string",
      {
        method: "POST",
        path: "/v2/checkout/orders",
        body: JSON.stringify({
          intent: "CAPTURE",
          purchase_units: [{ amount: { currency_code: "USD", value: 10 } }],
        }),
      },
      "/purchase_units/0/amount/value in the body as a string",
    ],
    [
      "null where the SDK types a value",
      {
        method: "POST",
        path: "/v2/checkout/orders",
        body: JSON.stringify({ intent: "CAPTURE", purchase_units: null }),
      },
      "sends null",
    ],
    [
      "a header the SDK method does not take",
      {
        method: "POST",
        path: "/v2/checkout/orders/ORD-1/capture",
        headers: { "paypal-partner-attribution-id": "BN-1" },
      },
      "cannot send the paypal-partner-attribution-id header",
    ],
    [
      "a query parameter the SDK method does not take",
      { path: "/v2/checkout/orders/ORD-1?expand=all" },
      "has no expand query parameter",
    ],
    [
      "a query parameter sent twice",
      { path: "/v1/billing/plans?page=1&page=2" },
      "sends page more than once",
    ],
    [
      "a number query parameter that would be respelled",
      { path: "/v1/billing/plans?page_size=1e1" },
      "as a number",
    ],
    [
      "a boolean query parameter that is neither true nor false",
      { path: "/v1/billing/plans?total_required=yes" },
      "as true or false",
    ],
    [
      "a list query parameter the SDK serializes its own way",
      { path: "/v1/billing/subscriptions?customer_ids=C-1" },
      "as a list in its own format",
    ],
    [
      "a body PayPal Emulator redacted when it recorded it",
      {
        method: "POST",
        path: "/v3/vault/payment-tokens",
        body: JSON.stringify({ payment_source: { card: { number: MASK } } }),
      },
      "redacted",
    ],
    [
      "a body PayPal Emulator stored truncated",
      {
        method: "POST",
        path: "/v2/checkout/orders",
        body: '{"intent":"CAPTURE"… [truncated]',
      },
      "only the start",
    ],
    [
      "a body that is not JSON",
      { method: "POST", path: "/v2/checkout/orders", body: "{ oops" },
      "not valid JSON",
    ],
    [
      "a body on a method that sends none",
      { method: "POST", path: "/v1/billing/plans/P-1/activate", body: "{}" },
      "sends no body",
    ],
    [
      "no body on a method that requires one",
      { method: "POST", path: "/v2/checkout/orders" },
      "requires a body",
    ],
    [
      "a path segment that is not valid percent-encoding",
      { path: "/v2/checkout/orders/%E0%A4%A" },
      "not valid percent-encoding",
    ],
  ])("refuses %s, and says so", (_name, request, reason) => {
    const result = generate(request);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain(reason);
  });
});

describe("the vendored SDK model", () => {
  /**
   * The Explorer is one of the two callers: an SDK method whose path no
   * catalog operation has is code the Explorer can never offer, which is what
   * a path renamed on one side and not the other looks like. One method is
   * known to be absent: the SDK lists subscriptions, an operation PayPal's
   * Subscriptions document does not publish, so only a recorded call reaches
   * it.
   */
  it("routes every SDK method to itself, and to an Explorer operation but one", () => {
    const shape = (path: string) => path.replace(/\{[^}]+\}/g, "{}");
    const catalog = new Set(
      CATALOG_INDEX.operations.map((op) => `${op.method} ${shape(op.path)}`),
    );
    const unpublished: string[] = [];
    for (const operation of sdkModel.operations) {
      const key = `${operation.httpMethod} ${shape(operation.path)}`;
      if (!catalog.has(key)) unpublished.push(key);
      const concrete = operation.path.replace(/\{[^}]+\}/g, "X-1");
      expect(
        matchOperation(operation.httpMethod, concrete)?.operation.method,
      ).toBe(operation.method);
    }
    expect(unpublished).toEqual(["GET /v1/billing/subscriptions"]);
  });
});
