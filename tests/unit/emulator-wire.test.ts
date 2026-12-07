/**
 * The wire contracts — one per builder in lib/emulator/wire.ts.
 *
 * These are the shapes the emulator promises: every field PayPal's reference
 * documents for the object, and NO link to a route the emulator does not
 * serve. A handler built against a capture, refund, subscription or dispute
 * offline has to keep working against sandbox, so each test pins the
 * documented field set rather than a sample of it.
 *
 * The link rule is asserted globally at the bottom: every href any builder
 * emits must sit under the emulator's own base URL and name a path
 * handleEmulatorRequest actually routes.
 */
import { describe, expect, it, vi } from "vitest";
import {
  canPatchSubscription,
  canSubscriptionAction,
  SUBSCRIPTION_ACTION_ALLOWED_FROM,
  SUBSCRIPTION_PATCH_ALLOWED_FROM,
} from "@/lib/subscription-status";
import { SUBSCRIPTION_STATUSES, WEBHOOK_EVENTS } from "@/types";
import {
  BASE36_CHARS,
  authorizationIdFor,
  buildAuthorization,
  buildBillingCycles,
  buildCapture,
  buildDispute,
  buildDisputeEvidence,
  buildDisputeMessage,
  buildDisputeOffer,
  buildEventEnvelope,
  buildOrder,
  buildPlan,
  buildProduct,
  buildRefund,
  buildSale,
  buildSaleRefund,
  buildSubscriptionTransaction,
  buildSubscriptionTransactions,
  saleIdFor,
  saleRefundIdFor,
  subscriptionIdForSale,
  buildSubscription,
  buildTracker,
  buildWebhookEndpoint,
  captureIdFor,
  disputeStateFor,
  orderIdForAuthorization,
  orderIdForCapture,
  parseRefundId,
  payerIdFor,
  paypalFee,
  randomId,
  refundIdFor,
  sellerProtection,
  WEBHOOK_EVENT_DESCRIPTIONS,
  type Link,
} from "@/lib/emulator/wire";
import { at, key } from "../support/at";

const BASE = "http://localhost:2999/api/mock";
const NOW = "2026-06-01T10:00:00.000Z";

function links(resource: Record<string, unknown>): Link[] {
  return (resource.links ?? []) as Link[];
}

function rels(resource: Record<string, unknown>): string[] {
  return links(resource).map((l) => l.rel);
}

/** Every resource a builder can produce, for the cross-cutting link rule. */
const EVERY_RESOURCE: Array<[string, Record<string, unknown>]> = [];

function pin(
  name: string,
  resource: Record<string, unknown>,
): Record<string, unknown> {
  EVERY_RESOURCE.push([name, resource]);
  return resource;
}

// ─── Money and fees ──────────────────────────────────────────────────────────

describe("paypalFee", () => {
  it("is 2.9% + $0.30, and always leaves gross − fee = net", () => {
    expect(paypalFee(10)).toBe(0.59);
    expect(paypalFee(149.99)).toBe(4.65);

    const capture = buildCapture({
      captureId: "CAP-FEE001",
      orderId: "ORD-FEE001",
      status: "COMPLETED",
      amount: 149.99,
      currency: "USD",
      createTime: NOW,
    });
    const breakdown = capture.seller_receivable_breakdown as Record<
      string,
      { value: string }
    >;
    expect(
      Number(key(breakdown, "gross_amount").value) -
        Number(key(breakdown, "paypal_fee").value),
    ).toBeCloseTo(Number(key(breakdown, "net_amount").value), 2);
  });
});

// ─── Deterministic ids ───────────────────────────────────────────────────────

describe("id derivation", () => {
  it("maps an order to its capture and authorization, and back", () => {
    expect(captureIdFor("ORD-ABC123")).toBe("CAP-ABC123");
    expect(authorizationIdFor("ORD-ABC123")).toBe("AUTH-ABC123");
    expect(orderIdForCapture("CAP-ABC123")).toBe("ORD-ABC123");
    expect(orderIdForAuthorization("AUTH-ABC123")).toBe("ORD-ABC123");
  });

  it("numbers an authorization's later captures, each back to its order", () => {
    // The first keeps CAP-X, so a single capture is named as it always was.
    expect(captureIdFor("ORD-ABC123", 1)).toBe("CAP-ABC123");
    expect(captureIdFor("ORD-ABC123", 2)).toBe("CAP-ABC123-2");
    expect(captureIdFor("ORD-ABC123", 12)).toBe("CAP-ABC123-12");
    expect(orderIdForCapture("CAP-ABC123-2")).toBe("ORD-ABC123");
    expect(orderIdForCapture("CAP-ABC123-12")).toBe("ORD-ABC123");
    // Boundary: a sequence is a positive number, and nothing else follows it.
    expect(orderIdForCapture("CAP-ABC123-0")).toBeNull();
    expect(orderIdForCapture("CAP-ABC123-2-3")).toBeNull();
    expect(orderIdForCapture("CAP-ABC123-")).toBeNull();
  });

  it("refuses to read an order id as a capture or authorization id", () => {
    // The 404 an integration must see: there is no capture under an order id.
    expect(orderIdForCapture("ORD-ABC123")).toBeNull();
    expect(orderIdForAuthorization("ORD-ABC123")).toBeNull();
    expect(orderIdForCapture("8AB12345CD678901E")).toBeNull();
  });

  it("gives each refund its own reversible id, naming its capture", () => {
    const first = refundIdFor("CAP-ABC123", 0, 25.5);
    const second = refundIdFor("CAP-ABC123", 25.5, 30);
    expect(first).not.toBe(second);
    expect(parseRefundId(first)).toEqual({
      captureId: "CAP-ABC123",
      amount: 25.5,
      totalRefunded: 25.5,
    });
    expect(parseRefundId(second)).toEqual({
      captureId: "CAP-ABC123",
      amount: 4.5,
      totalRefunded: 30,
    });
    // An authorization's second capture: three numbers, not two.
    const later = refundIdFor("CAP-ABC123-2", 0, 10);
    expect(later).toBe("REF-ABC123-2-0-1000");
    expect(parseRefundId(later)).toEqual({
      captureId: "CAP-ABC123-2",
      amount: 10,
      totalRefunded: 10,
    });
    // Boundary: a first capture's window that starts at 2 cents is not a
    // second capture's.
    expect(parseRefundId("REF-ABC123-2-1000")).toEqual({
      captureId: "CAP-ABC123",
      amount: 9.98,
      totalRefunded: 10,
    });
    expect(parseRefundId("REF-NOPE")).toBeNull();
    // An empty window is not a refund.
    expect(parseRefundId("REF-ABC123-100-100")).toBeNull();
  });

  it("derives a stable 13-character payer id from the buyer's email", () => {
    const id = payerIdFor("buyer@example.com");
    expect(id).toMatch(/^[A-Z0-9]{13}$/);
    expect(payerIdFor("buyer@example.com")).toBe(id);
    expect(payerIdFor("other@example.com")).not.toBe(id);
  });
});

describe("randomId (#1484)", () => {
  it.each([0, 1, 12, 64])(
    "mints exactly %i characters from the uppercase id alphabet",
    (length) => {
      expect(randomId(length)).toMatch(new RegExp(`^[A-Z0-9]{${length}}$`));
    },
  );

  it("keeps the lowercase base 36 shape of req- and WH-MOCK- suffixes", () => {
    expect(randomId(64, BASE36_CHARS)).toMatch(/^[0-9a-z]{64}$/);
  });

  it("draws from the CSPRNG, never from Math.random", () => {
    const spy = vi.spyOn(Math, "random");
    try {
      randomId(32);
      randomId(32, BASE36_CHARS);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

// ─── Capture ─────────────────────────────────────────────────────────────────

describe("buildCapture", () => {
  const capture = pin(
    "capture",
    buildCapture({
      captureId: "CAP-CAP001",
      orderId: "ORD-CAP001",
      status: "COMPLETED",
      amount: 100,
      currency: "USD",
      createTime: NOW,
    }),
  );

  it("carries the documented field set", () => {
    expect(Object.keys(capture).sort()).toEqual([
      "amount",
      "create_time",
      "final_capture",
      "id",
      "links",
      "seller_protection",
      "seller_receivable_breakdown",
      "status",
      "supplementary_data",
      "update_time",
    ]);
    expect(capture.id).toBe("CAP-CAP001");
    expect(capture.amount).toEqual({ currency_code: "USD", value: "100.00" });
    expect(capture.supplementary_data).toEqual({
      related_ids: { order_id: "ORD-CAP001" },
    });
    expect(rels(capture)).toEqual(["self", "refund", "up"]);
  });

  it("offers the refund link on every capture but a declined one, as sandbox does (#771)", () => {
    const declined = pin(
      "capture-declined",
      buildCapture({
        captureId: "CAP-CAP002",
        orderId: "ORD-CAP002",
        status: "DECLINED",
        amount: 50,
        currency: "USD",
        createTime: NOW,
      }),
    );
    const refunded = pin(
      "capture-refunded",
      buildCapture({
        captureId: "CAP-CAP003",
        orderId: "ORD-CAP003",
        status: "REFUNDED",
        amount: 50,
        currency: "USD",
        createTime: NOW,
      }),
    );
    const pending = pin(
      "capture-pending",
      buildCapture({
        captureId: "CAP-CAP004",
        orderId: "ORD-CAP004",
        status: "PENDING",
        statusReason: "ECHECK",
        amount: 50,
        currency: "USD",
        createTime: NOW,
      }),
    );

    // Measured on sandbox 2026-10-29 (#771): a declined capture carries
    // self and up alone, and a fully refunded one keeps `refund` even though
    // a second refund is then 422 CAPTURE_FULLY_REFUNDED.
    expect(rels(declined)).toEqual(["self", "up"]);
    expect(rels(refunded)).toEqual(["self", "refund", "up"]);
    expect(at(links(refunded), 1)).toEqual({
      href: `${BASE}/v2/payments/captures/CAP-CAP003/refund`,
      rel: "refund",
      method: "POST",
    });
    // Still refundable, and no receivable until it settles.
    expect(rels(pending)).toEqual(["self", "refund", "up"]);
    expect(pending.seller_receivable_breakdown).toBeUndefined();
    expect(pending.status_details).toEqual({ reason: "ECHECK" });
    expect(declined.seller_receivable_breakdown).toBeDefined();
  });
});

// ─── Authorization ───────────────────────────────────────────────────────────

describe("buildAuthorization", () => {
  const authorization = pin(
    "authorization",
    buildAuthorization({
      authorizationId: "AUTH-AUT001",
      orderId: "ORD-AUT001",
      status: "CREATED",
      view: "api",
      amount: 250,
      currency: "USD",
      createTime: NOW,
    }),
  );

  it("carries the documented field set and a 29-day expiry", () => {
    expect(Object.keys(authorization).sort()).toEqual([
      "amount",
      "create_time",
      "expiration_time",
      "id",
      "links",
      "seller_protection",
      "status",
      "supplementary_data",
      "update_time",
    ]);
    expect(
      Date.parse(String(authorization.expiration_time)) - Date.parse(NOW),
    ).toBe(29 * 24 * 60 * 60 * 1000);
    expect(rels(authorization)).toEqual(["self", "capture", "void", "up"]);
  });

  /** An authorization of ORD-AUT002 in `status`, as `view` shapes it. */
  function closed(
    name: string,
    status: "CAPTURED" | "VOIDED" | "DENIED",
    view: "api" | "event",
  ): Record<string, unknown> {
    return pin(
      name,
      buildAuthorization({
        authorizationId: "AUTH-AUT002",
        orderId: "ORD-AUT002",
        status,
        view,
        amount: 10,
        currency: "USD",
        createTime: NOW,
      }),
    );
  }

  it("keeps capture and void on a CAPTURED or VOIDED read, as sandbox does (#917)", () => {
    // Measured on sandbox 2026-10-29: a read after a whole capture, after a
    // partial capture and a void, and after a void alone each carried self,
    // capture, void, reauthorize (not served, known drift) and up.
    for (const status of ["CAPTURED", "VOIDED"] as const) {
      const read = closed(
        `authorization-${status.toLowerCase()}`,
        status,
        "api",
      );
      expect(rels(read)).toEqual(["self", "capture", "void", "up"]);
      expect(at(links(read), 1)).toEqual({
        href: `${BASE}/v2/payments/authorizations/AUTH-AUT002/capture`,
        rel: "capture",
        method: "POST",
      });
    }
  });

  it("drops capture and void from a closed authorization's event, as PayPal's sample does", () => {
    // Boundary: the event surface keeps PAYMENT.AUTHORIZATION.VOIDED's
    // sample shape, and an open one offers both on either surface.
    expect(
      rels(closed("authorization-voided-event", "VOIDED", "event")),
    ).toEqual(["self", "up"]);
    expect(
      rels(closed("authorization-captured-event", "CAPTURED", "event")),
    ).toEqual(["self", "up"]);
    expect(rels(authorization)).toEqual(["self", "capture", "void", "up"]);
  });

  it("offers neither on a DENIED authorization, on either surface", () => {
    expect(rels(closed("authorization-denied", "DENIED", "api"))).toEqual([
      "self",
      "up",
    ]);
    expect(
      rels(closed("authorization-denied-event", "DENIED", "event")),
    ).toEqual(["self", "up"]);
  });
});

// ─── Refund ──────────────────────────────────────────────────────────────────

describe("buildRefund", () => {
  const refund = pin(
    "refund",
    buildRefund({
      refundId: refundIdFor("CAP-REF001", 0, 25.5),
      captureId: "CAP-REF001",
      amount: 25.5,
      currency: "USD",
      totalRefunded: 25.5,
      createTime: NOW,
    }),
  );

  it("carries the documented field set, including the refunded total", () => {
    expect(Object.keys(refund).sort()).toEqual([
      "amount",
      "create_time",
      "id",
      "links",
      "seller_payable_breakdown",
      "status",
      "update_time",
    ]);
    expect(refund.status).toBe("COMPLETED");
    expect(refund.seller_payable_breakdown).toEqual({
      gross_amount: { currency_code: "USD", value: "25.50" },
      paypal_fee: { currency_code: "USD", value: "0.00" },
      net_amount: { currency_code: "USD", value: "25.50" },
      total_refunded_amount: { currency_code: "USD", value: "25.50" },
    });
    // `up` is the only place a refund names the capture it reversed.
    expect(rels(refund)).toEqual(["self", "up"]);
    expect(at(links(refund), 1).href).toBe(
      `${BASE}/v2/payments/captures/CAP-REF001`,
    );
  });
});

// ─── Order ───────────────────────────────────────────────────────────────────

describe("buildOrder", () => {
  // The PATCH link's rel is `update`, not `edit`: sandbox answers `update`
  // (the first credentialed contract run, issue #218 C), while PayPal's own
  // `orders_create_simple` example says `edit`. The live answer wins — an
  // integration that follows links.find(rel === "update") offline has to find
  // it in sandbox too.
  it("offers approve, the update link, then the call the order's intent allows", () => {
    const created = pin(
      "order-created",
      buildOrder({
        id: "ORD-ORD001",
        status: "CREATED",
        intent: "CAPTURE",
        amount: 42.5,
        currency: "EUR",
        createTime: NOW,
      }),
    );
    expect(rels(created)).toEqual(["self", "approve", "update", "capture"]);
    expect(links(created)[2]).toEqual({
      href: `${BASE}/v2/checkout/orders/ORD-ORD001`,
      rel: "update",
      method: "PATCH",
    });
    // Every purchase unit names the account the money is going to, as
    // sandbox's do.
    expect(created.purchase_units).toEqual([
      {
        reference_id: "default",
        amount: { currency_code: "EUR", value: "42.50" },
        payee: {
          email_address: "merchant@business.example.com",
          merchant_id: "STUDMERCHANT2",
        },
      },
    ]);
    // A freshly created order has no update time: nothing has happened to it.
    expect(created.update_time).toBeUndefined();

    const authorizeIntent = pin(
      "order-authorize",
      buildOrder({
        id: "ORD-ORD002",
        status: "APPROVED",
        intent: "AUTHORIZE",
        amount: 10,
        currency: "USD",
        createTime: NOW,
      }),
    );
    // Still patchable after approval — PayPal patches CREATED or APPROVED.
    expect(rels(authorizeIntent)).toEqual(["self", "update", "authorize"]);

    const completed = pin(
      "order-completed",
      buildOrder({
        id: "ORD-ORD003",
        status: "COMPLETED",
        currency: "USD",
        payerEmail: "buyer@example.com",
        createTime: NOW,
        captures: [
          buildCapture({
            captureId: "CAP-ORD003",
            orderId: "ORD-ORD003",
            status: "COMPLETED",
            amount: 10,
            currency: "USD",
            createTime: NOW,
          }),
        ],
      }),
    );
    // A terminal order offers nothing but a re-read, like PayPal's own
    // capture response.
    expect(rels(completed)).toEqual(["self"]);
    expect(completed.payer).toEqual({ email_address: "buyer@example.com" });
    const unit = at(
      completed.purchase_units as Array<{
        amount?: unknown;
        payments?: { captures?: unknown[] };
      }>,
      0,
    );
    // The capture response restates no amount; the capture carries it.
    expect(unit.amount).toBeUndefined();
    expect(unit.payments?.captures).toHaveLength(1);
  });
});

// ─── Subscription ────────────────────────────────────────────────────────────

describe("buildSubscription", () => {
  const subscription = pin(
    "subscription",
    buildSubscription({
      id: "I-SUB001",
      planId: "P-PRO",
      status: "ACTIVE",
      email: "subscriber@example.com",
      price: { amount: 29, currency: "USD" },
      createTime: NOW,
      nextBillingTime: "2026-07-01T10:00:00.000Z",
    }),
  );

  it("carries the documented field set a poller reads", () => {
    expect(Object.keys(subscription).sort()).toEqual([
      "billing_info",
      "create_time",
      "id",
      "links",
      "plan_id",
      "plan_overridden",
      "quantity",
      "start_time",
      "status",
      "status_update_time",
      "subscriber",
      "update_time",
    ]);
    expect(subscription.subscriber).toMatchObject({
      email_address: "subscriber@example.com",
      payer_id: payerIdFor("subscriber@example.com"),
    });
    expect(subscription.billing_info).toMatchObject({
      outstanding_balance: { currency_code: "USD", value: "0.00" },
      failed_payments_count: 0,
      next_billing_time: "2026-07-01T10:00:00.000Z",
    });
  });

  it("defaults status_update_time and start_time rather than dropping them", () => {
    expect(subscription.status_update_time).toBe(NOW);
    expect(subscription.start_time).toBe(NOW);
    expect(
      buildSubscription({
        id: "I-SUB002",
        planId: "P-PRO",
        status: "ACTIVE",
        email: "a@example.com",
        price: { amount: 1, currency: "USD" },
        createTime: NOW,
        updateTime: "2026-06-02T10:00:00.000Z",
      }).status_update_time,
    ).toBe("2026-06-02T10:00:00.000Z");
  });

  it("offers exactly the lifecycle actions the status allows", () => {
    // Derived from the table the emulator's own guards and the Subscriptions
    // page read, not a second copy of it: if #5's policy changes, this moves
    // with it, and a link that offers a refused action fails here.
    //
    // The one exception is APPROVAL_PENDING, which offers the approve link and
    // NO action: PayPal refuses every lifecycle call until the buyer has
    // approved, so the link set says so (issue #218, run two).
    //
    // `edit` is not a lifecycle action, so it comes from the PATCH endpoint's
    // own table — plus APPROVAL_PENDING, the one status sandbox advertises it
    // on and still refuses (issue #220). A terminal subscription gets no
    // `edit`, because the PATCH would refuse it.
    for (const status of SUBSCRIPTION_STATUSES) {
      const pending = status === "APPROVAL_PENDING";
      const expected = [
        "self",
        ...(pending ? ["approve"] : []),
        ...(pending || canPatchSubscription(status) ? ["edit"] : []),
        ...(pending
          ? []
          : (["suspend", "activate", "cancel"] as const).filter((action) =>
              canSubscriptionAction(status, action),
            )),
      ];
      expect(
        rels(
          pin(
            `subscription-${status}`,
            buildSubscription({
              id: "I-SUB003",
              planId: "P-PRO",
              status,
              email: "a@example.com",
              price: { amount: 1, currency: "USD" },
              createTime: NOW,
            }),
          ),
        ),
        status,
      ).toEqual(expected);
    }

    // …and the tables themselves still say what PayPal's lifecycle and patch
    // guards say, so the derivations above cannot pass by agreeing with an
    // empty policy.
    expect(SUBSCRIPTION_ACTION_ALLOWED_FROM).toEqual({
      suspend: ["ACTIVE"],
      activate: ["SUSPENDED"],
      cancel: ["APPROVAL_PENDING", "APPROVED", "ACTIVE", "SUSPENDED"],
    });
    expect(SUBSCRIPTION_PATCH_ALLOWED_FROM).toEqual(["ACTIVE", "SUSPENDED"]);
  });

  it("passes an unrecognised status through verbatim", () => {
    const odd = buildSubscription({
      id: "I-SUB004",
      planId: "P-PRO",
      status: "SOMETHING_NEW",
      email: "a@example.com",
      price: { amount: 1, currency: "USD" },
      createTime: NOW,
    });
    expect(odd.status).toBe("SOMETHING_NEW");
    expect(rels(odd)).toEqual(["self"]);
  });

  it("boundary, no stated price: names no amount and no currency (#881)", () => {
    const unpriced = buildSubscription({
      id: "I-SUB005",
      planId: "P-UNSYNCED",
      status: "ACTIVE",
      email: "a@example.com",
      price: null,
      createTime: NOW,
      outstandingBalance: 0,
      overrides: { shippingAmount: 5 },
    });
    // Every money field needs a currency, and nothing named one.
    expect(unpriced.billing_info).toEqual({ failed_payments_count: 0 });
    expect(unpriced).not.toHaveProperty("shipping_amount");
    expect(JSON.stringify(unpriced)).not.toContain("currency_code");
  });
});

// ─── Plan, product, sale, webhook endpoint ───────────────────────────────────

describe("buildPlan / buildBillingCycles", () => {
  const planInput = {
    id: "P-PLAN001",
    productId: "PROD-1",
    name: "Pro",
    description: "Monthly",
    status: "ACTIVE",
    currency: "USD",
    billingCycles: buildBillingCycles({
      price: { amount: 29, currency: "USD" },
      interval: "MONTH",
      intervalCount: 1,
      trial: { price: 0, days: 7 },
    }),
    createTime: NOW,
  };

  it("carries the documented field set, trial cycle first", () => {
    const plan = pin("plan", buildPlan(planInput));
    expect(Object.keys(plan).sort()).toEqual([
      "billing_cycles",
      "create_time",
      "description",
      "id",
      "links",
      "name",
      "payment_preferences",
      "product_id",
      "quantity_supported",
      "status",
      "update_time",
      "usage_type",
    ]);
    const cycles = plan.billing_cycles as Array<Record<string, unknown>>;
    expect(cycles.map((c) => [c.tenure_type, c.sequence])).toEqual([
      ["TRIAL", 1],
      ["REGULAR", 2],
    ]);
    // A pricing scheme is a versioned resource of its own at PayPal, and an
    // integration watching `version` for a price change has to find it.
    expect(at(cycles, 1).pricing_scheme).toEqual({
      version: 1,
      fixed_price: { currency_code: "USD", value: "29.00" },
      create_time: NOW,
      update_time: NOW,
    });
    // PayPal defaults an unset setup fee to zero rather than omitting it,
    // and every plan it holds is prepaid and licensed per subscriber.
    expect(plan.payment_preferences).toEqual({
      service_type: "PREPAID",
      auto_bill_outstanding: true,
      setup_fee: { currency_code: "USD", value: "0.00" },
      setup_fee_failure_action: "CONTINUE",
      payment_failure_threshold: 3,
    });
    expect(plan.usage_type).toBe("LICENSED");
    expect(plan.quantity_supported).toBe(false);
  });

  it("offers self, edit, and PayPal's own POST-shaped self (deactivate)", () => {
    const plan = buildPlan(planInput);
    // The third link reuses `rel: "self"` for the deactivate POST — PayPal's
    // quirk, mirrored, so a client that matches on rel alone is wrong in the
    // same way offline and in sandbox. Every plan link carries `encType`.
    expect(links(plan)).toEqual([
      {
        href: `${BASE}/v1/billing/plans/P-PLAN001`,
        rel: "self",
        method: "GET",
        encType: "application/json",
      },
      {
        href: `${BASE}/v1/billing/plans/P-PLAN001`,
        rel: "edit",
        method: "PATCH",
        encType: "application/json",
      },
      {
        href: `${BASE}/v1/billing/plans/P-PLAN001/deactivate`,
        rel: "self",
        method: "POST",
        encType: "application/json",
      },
    ]);
  });

  it("decorates a LIST element with the version and the account's payee", () => {
    // PayPal sends these two on the list only — its own inconsistency, and
    // the reason the merchant phone has to survive redaction (issue #218).
    const listed = buildPlan({ ...planInput, listed: true });
    expect(listed.version).toBe(1);
    expect(listed.payee).toEqual({
      merchant_id: "STUDMERCHANT2",
      display_data: {
        business_email: "merchant@business.example.com",
        business_phone: { country_code: "44", national_number: "2079460958" },
      },
    });
  });

  it("boundary: a plan with no fixed price serves no pricing scheme and no setup fee, never 0 USD (#890)", () => {
    const plan = buildPlan({
      ...planInput,
      currency: null,
      billingCycles: buildBillingCycles({
        price: null,
        interval: "MONTH",
        intervalCount: 1,
      }),
    });
    const cycles = plan.billing_cycles as Array<Record<string, unknown>>;
    expect(cycles).toEqual([
      {
        tenure_type: "REGULAR",
        sequence: 1,
        total_cycles: 0,
        frequency: { interval_unit: "MONTH", interval_count: 1 },
      },
    ]);
    expect(plan.payment_preferences).not.toHaveProperty("setup_fee");
    expect(JSON.stringify(plan)).not.toContain('"USD"');
  });
});

describe("buildProduct", () => {
  it("carries the documented field set, and the edit link", () => {
    const product = pin(
      "product",
      buildProduct({
        id: "PROD-1",
        name: "Acme Pro",
        description: "A thing",
        type: "SERVICE",
        category: "SOFTWARE",
        createTime: NOW,
      }),
    );
    expect(Object.keys(product).sort()).toEqual([
      "category",
      "create_time",
      "description",
      "id",
      "links",
      "name",
      "type",
      "update_time",
    ]);
    expect(rels(product)).toEqual(["self", "edit"]);
  });
});

describe("buildSale", () => {
  it("uses v1's money shape and names the subscription it billed", () => {
    const sale = pin(
      "sale",
      buildSale({
        saleId: "SALE-1",
        amount: 29,
        currency: "USD",
        billingAgreementId: "I-SUB001",
        createTime: NOW,
      }),
    );
    expect(Object.keys(sale).sort()).toEqual([
      "amount",
      "billing_agreement_id",
      "create_time",
      "id",
      "payment_mode",
      "state",
      "update_time",
    ]);
    // v1 money: total + currency, NOT value + currency_code.
    expect(sale.amount).toEqual({ total: "29.00", currency: "USD" });
    // No links: PayPal's sale self link is the v1 Payments API, which this
    // emulator does not serve.
    expect(sale.links).toBeUndefined();
  });
});

describe("buildSaleRefund / saleIdFor", () => {
  it("derives a sale id per cycle, and resolves it back", () => {
    expect(saleIdFor("I-ABC123", 1)).toBe("SALE-ABC123-1");
    expect(saleIdFor("I-ABC123", 4)).toBe("SALE-ABC123-4");
    expect(subscriptionIdForSale("SALE-ABC123-4")).toBe("I-ABC123");
    expect(subscriptionIdForSale("CAP-ABC123")).toBeNull();
  });

  it("uses v1's money shape and names only the sale it reversed", () => {
    const refund = pin(
      "sale-refund",
      buildSaleRefund({
        refundId: saleRefundIdFor("SALE-ABC123-2", 29),
        saleId: "SALE-ABC123-2",
        amount: 29,
        currency: "USD",
        reason: "Refunded by the merchant",
        createTime: NOW,
      }),
    );
    expect(Object.keys(refund).sort()).toEqual([
      "amount",
      "create_time",
      "id",
      "reason",
      "sale_id",
      "state",
      "update_time",
    ]);
    expect(refund.id).toBe("REF-ABC123-2-2900");
    expect(refund.amount).toEqual({ total: "29.00", currency: "USD" });
    // No links: the v1 Payments API this resource belongs to is not served.
    expect(refund.links).toBeUndefined();
  });
});

describe("buildSubscriptionTransaction / buildSubscriptionTransactions", () => {
  it("carries the documented fields, fee and net included", () => {
    const transaction = buildSubscriptionTransaction({
      saleId: "SALE-ABC123-1",
      status: "COMPLETED",
      amount: 29,
      currency: "USD",
      payerEmail: "subscriber@example.com",
      time: NOW,
    });
    expect(Object.keys(transaction).sort()).toEqual([
      "amount_with_breakdown",
      "id",
      "payer_email",
      "payer_name",
      "status",
      "time",
    ]);
    // The same fee function the captures use — a subscription's fee and an
    // order's cannot disagree.
    expect(transaction.amount_with_breakdown).toEqual({
      gross_amount: { currency_code: "USD", value: "29.00" },
      fee_amount: { currency_code: "USD", value: paypalFee(29).toFixed(2) },
      net_amount: {
        currency_code: "USD",
        value: (29 - paypalFee(29)).toFixed(2),
      },
    });
  });

  it("pages the list and links back to the query that produced it", () => {
    const list = pin(
      "subscription-transactions",
      buildSubscriptionTransactions({
        subscriptionId: "I-ABC123",
        transactions: [{ id: "SALE-ABC123-1" }],
        startTime: "2026-01-01T00:00:00Z",
        endTime: "2026-12-31T23:59:59Z",
      }),
    );
    expect(list.total_items).toBe(1);
    expect(list.total_pages).toBe(1);
    expect(rels(list)).toEqual(["self"]);
    // An empty history is zero pages, like PayPal's own response.
    expect(
      buildSubscriptionTransactions({
        subscriptionId: "I-ABC123",
        transactions: [],
        startTime: "2026-01-01T00:00:00Z",
        endTime: "2026-12-31T23:59:59Z",
      }).total_pages,
    ).toBe(0);
  });
});

describe("buildWebhookEndpoint", () => {
  const input = {
    id: "WH-MOCK-EP-1",
    url: "https://app.example.com/hooks",
    events: ["PAYMENT.CAPTURE.COMPLETED"],
  };
  const href = `${BASE}/v1/notifications/webhooks/WH-MOCK-EP-1`;

  it("carries the documented field set — no create_time, and three links", () => {
    // PayPal reports no `create_time` for an endpoint. PayPal Emulator stores its own
    // for the Webhooks page, which is exactly why it must not be on the wire.
    const endpoint = pin("webhook-endpoint", buildWebhookEndpoint(input));
    expect(endpoint).toEqual({
      id: "WH-MOCK-EP-1",
      url: "https://app.example.com/hooks",
      event_types: [
        {
          name: "PAYMENT.CAPTURE.COMPLETED",
          // PayPal's own sentence, confirmed against sandbox.
          description: "A payment capture completes.",
        },
      ],
      links: [
        { href, rel: "self", method: "GET" },
        { href, rel: "update", method: "PATCH" },
        { href, rel: "delete", method: "DELETE" },
      ],
    });
  });

  it("adds each event's status on a READ — the list and the single GET", () => {
    // PayPal decorates `event_types[]` with `status` on both reads, and on
    // neither the create nor the PATCH (issue #218) — mirrored, quirk and all.
    expect(buildWebhookEndpoint({ ...input, read: true }).event_types).toEqual([
      {
        name: "PAYMENT.CAPTURE.COMPLETED",
        description: "A payment capture completes.",
        status: "ENABLED",
      },
    ]);
  });

  it("leaves an event PayPal publishes no description for undescribed", () => {
    // `*` is a subscription to everything, not an event name, and
    // CHECKOUT.PAYMENT-APPROVAL.REVERSED is the one name in WEBHOOK_EVENTS
    // whose published text is guidance rather than a trigger sentence.
    // PayPal Emulator does not write PayPal's prose for it.
    const types = buildWebhookEndpoint({
      ...input,
      events: ["*", WEBHOOK_EVENTS.PAYMENT_APPROVAL_REVERSED],
    }).event_types;
    expect(types).toEqual([
      { name: "*" },
      { name: WEBHOOK_EVENTS.PAYMENT_APPROVAL_REVERSED },
    ]);
  });

  it("describes every event type PayPal Emulator knows, or says why not", () => {
    // The map is PayPal's wording, not PayPal Emulator's, so a name added to
    // WEBHOOK_EVENTS must come with a decision: the published sentence, or a
    // documented absence. This is the gate that forces one.
    const undescribed = Object.values(WEBHOOK_EVENTS).filter(
      (name) => WEBHOOK_EVENT_DESCRIPTIONS[name] === undefined,
    );
    expect(undescribed).toEqual([WEBHOOK_EVENTS.PAYMENT_APPROVAL_REVERSED]);
  });
});

// ─── Dispute ─────────────────────────────────────────────────────────────────

describe("buildDispute", () => {
  const dispute = pin(
    "dispute",
    buildDispute({
      id: "PP-D-001",
      transactionId: "CAP-DSP001",
      reason: "UNAUTHORISED",
      status: "WAITING_FOR_SELLER_RESPONSE",
      lifeCycleStage: "INQUIRY",
      amount: 75.5,
      currency: "USD",
      customer: "buyer@example.com",
      createTime: NOW,
    }),
  );

  it("carries the documented field set, keyed by dispute_id", () => {
    expect(Object.keys(dispute).sort()).toEqual([
      "create_time",
      "dispute_amount",
      "dispute_channel",
      "dispute_id",
      "dispute_life_cycle_stage",
      "dispute_state",
      "disputed_transactions",
      "links",
      "reason",
      // The clock PayPal puts on whichever party owes the next move.
      "seller_response_due_date",
      "status",
      "update_time",
    ]);
    expect(dispute.id).toBeUndefined();
    expect(dispute.disputed_transactions).toEqual([
      {
        seller_transaction_id: "CAP-DSP001",
        buyer: { email: "buyer@example.com" },
      },
    ]);
    // Ten days from the last update, per PayPal's response window.
    expect(
      Date.parse(String(dispute.seller_response_due_date)) - Date.parse(NOW),
    ).toBe(10 * 24 * 60 * 60 * 1000);
    expect(dispute.buyer_response_due_date).toBeUndefined();
  });

  it("derives dispute_state from the status", () => {
    expect(disputeStateFor("WAITING_FOR_SELLER_RESPONSE")).toBe(
      "REQUIRED_ACTION",
    );
    expect(disputeStateFor("WAITING_FOR_BUYER_RESPONSE")).toBe(
      "REQUIRED_OTHER_PARTY_ACTION",
    );
    expect(disputeStateFor("UNDER_REVIEW")).toBe("UNDER_PAYPAL_REVIEW");
    expect(disputeStateFor("RESOLVED")).toBe("RESOLVED");
    expect(dispute.dispute_state).toBe("REQUIRED_ACTION");
  });

  it("offers exactly the actions the stage and status allow", () => {
    // An inquiry awaiting the merchant: every response is open to them.
    expect(rels(dispute)).toEqual([
      "self",
      "accept-claim",
      "provide-evidence",
      "send-message",
      "make-offer",
      "escalate",
    ]);

    // Once the merchant has answered, the ball is the buyer's: no evidence
    // link, because PayPal only accepts evidence while it is the
    // merchant's turn.
    const waitingOnBuyer = pin(
      "dispute-waiting-buyer",
      buildDispute({
        id: "PP-D-003",
        transactionId: "CAP-DSP003",
        reason: "OTHER",
        status: "WAITING_FOR_BUYER_RESPONSE",
        lifeCycleStage: "INQUIRY",
        amount: 5,
        currency: "USD",
        customer: "buyer@example.com",
        createTime: NOW,
      }),
    );
    expect(rels(waitingOnBuyer)).toEqual([
      "self",
      "accept-claim",
      "send-message",
      "make-offer",
      "escalate",
    ]);
    expect(waitingOnBuyer.buyer_response_due_date).toBe(
      new Date(Date.parse(NOW) + 10 * 24 * 60 * 60 * 1000).toISOString(),
    );

    // An escalated claim: messages and offers are inquiry-only, so a
    // CHARGEBACK offers evidence and concession alone.
    const claim = pin(
      "dispute-chargeback",
      buildDispute({
        id: "PP-D-004",
        transactionId: "CAP-DSP004",
        reason: "OTHER",
        status: "WAITING_FOR_SELLER_RESPONSE",
        lifeCycleStage: "CHARGEBACK",
        amount: 5,
        currency: "USD",
        customer: "buyer@example.com",
        createTime: NOW,
      }),
    );
    expect(rels(claim)).toEqual(["self", "accept-claim", "provide-evidence"]);

    // An outstanding offer swaps make-offer for the buyer's accept-offer.
    const offered = pin(
      "dispute-offered",
      buildDispute({
        id: "PP-D-005",
        transactionId: "CAP-DSP005",
        reason: "OTHER",
        status: "WAITING_FOR_BUYER_RESPONSE",
        lifeCycleStage: "INQUIRY",
        amount: 5,
        currency: "USD",
        customer: "buyer@example.com",
        createTime: NOW,
        offerPending: true,
      }),
    );
    expect(rels(offered)).toEqual([
      "self",
      "accept-claim",
      "send-message",
      "escalate",
      "accept-offer",
    ]);
  });

  it("carries the history it has, and nothing it hasn't", () => {
    expect(dispute.messages).toBeUndefined();
    expect(dispute.evidences).toBeUndefined();
    expect(dispute.offer).toBeUndefined();

    const answered = pin(
      "dispute-answered",
      buildDispute({
        id: "PP-D-006",
        transactionId: "CAP-DSP006",
        reason: "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
        status: "WAITING_FOR_BUYER_RESPONSE",
        lifeCycleStage: "INQUIRY",
        amount: 40,
        currency: "USD",
        customer: "buyer@example.com",
        createTime: NOW,
        messages: [
          buildDisputeMessage({
            postedBy: "SELLER",
            content: "Shipped on Monday.",
            timePosted: NOW,
            documents: [{ name: "note.pdf", size: 1024 }],
          }),
        ],
        evidences: [
          buildDisputeEvidence({
            evidenceType: "PROOF_OF_FULFILLMENT",
            source: "SUBMITTED_BY_SELLER",
            date: NOW,
            lifeCycleStage: "INQUIRY",
            notes: "Tracking attached",
            trackingInfo: [
              { carrierName: "FEDEX", trackingNumber: "443844607820" },
            ],
            documents: [{ name: "label.pdf", size: 2048 }],
          }),
        ],
        offer: buildDisputeOffer({
          buyerRequestedAmount: 40,
          currency: "USD",
          sellerOfferedAmount: 25,
          offerType: "REFUND",
          history: [
            {
              offerTime: NOW,
              actor: "SELLER",
              eventType: "PROPOSED",
              offerType: "REFUND",
              amount: 25,
              currency: "USD",
              notes: "Partial refund offered",
              lifeCycleStage: "INQUIRY",
            },
          ],
        }),
      }),
    );

    expect(answered.messages).toEqual([
      {
        posted_by: "SELLER",
        time_posted: NOW,
        content: "Shipped on Monday.",
        documents: [{ name: "note.pdf", size: "1024" }],
      },
    ]);
    expect(answered.evidences).toEqual([
      {
        evidence_type: "PROOF_OF_FULFILLMENT",
        evidence_info: {
          tracking_info: [
            { carrier_name: "FEDEX", tracking_number: "443844607820" },
          ],
        },
        documents: [{ name: "label.pdf", size: "2048" }],
        notes: "Tracking attached",
        source: "SUBMITTED_BY_SELLER",
        date: NOW,
        dispute_life_cycle_stage: "INQUIRY",
      },
    ]);
    expect(answered.offer).toEqual({
      buyer_requested_amount: { currency_code: "USD", value: "40.00" },
      seller_offered_amount: { currency_code: "USD", value: "25.00" },
      offer_type: "REFUND",
      history: [
        {
          offer_time: NOW,
          actor: "SELLER",
          event_type: "PROPOSED",
          offer_type: "REFUND",
          offer_amount: { currency_code: "USD", value: "25.00" },
          notes: "Partial refund offered",
          dispute_life_cycle_stage: "INQUIRY",
        },
      ],
    });
  });

  it("adds the outcome only once the dispute is settled", () => {
    expect(dispute.dispute_outcome).toBeUndefined();
    const settled = pin(
      "dispute-resolved",
      buildDispute({
        id: "PP-D-002",
        transactionId: "CAP-DSP002",
        reason: "OTHER",
        status: "RESOLVED",
        lifeCycleStage: "CHARGEBACK",
        outcome: "RESOLVED_BUYER_FAVOUR",
        refundedAmount: 5,
        amount: 5,
        currency: "USD",
        customer: "buyer@example.com",
        createTime: NOW,
      }),
    );
    expect(settled.dispute_outcome).toEqual({
      outcome_code: "RESOLVED_BUYER_FAVOUR",
      amount_refunded: { currency_code: "USD", value: "5.00" },
    });
    // Resolution is terminal: a re-read is the only thing left to do.
    expect(rels(settled)).toEqual(["self"]);
  });
});

// ─── Event envelope ──────────────────────────────────────────────────────────

describe("buildEventEnvelope", () => {
  it("carries PayPal's envelope fields and both delivery links", () => {
    const envelope = buildEventEnvelope({
      eventId: "WH-MOCK-1",
      eventType: "PAYMENT.CAPTURE.COMPLETED",
      resourceType: "capture",
      resource: { id: "CAP-1" },
      createTime: NOW,
      summary: "PAYMENT.CAPTURE.COMPLETED: mock event from PayPal Emulator",
    });
    expect(Object.keys(envelope).sort()).toEqual([
      "create_time",
      "event_type",
      "event_version",
      "id",
      "links",
      "resource",
      "resource_type",
      "resource_version",
      "summary",
    ]);
    expect(envelope.event_version).toBe("1.0");
    expect(envelope.resource_version).toBe("2.0");
    expect(envelope.links).toEqual([
      {
        href: `${BASE}/v1/notifications/webhooks-events/WH-MOCK-1`,
        rel: "self",
        method: "GET",
      },
      {
        href: `${BASE}/v1/notifications/webhooks-events/WH-MOCK-1/resend`,
        rel: "resend",
        method: "POST",
      },
    ]);
    EVERY_RESOURCE.push([
      "envelope",
      envelope as unknown as Record<string, unknown>,
    ]);
  });

  it("omits resource_version for the v1 resources nothing documents one for", () => {
    for (const resourceType of ["subscription", "sale", "dispute"]) {
      expect(
        buildEventEnvelope({
          eventId: "WH-MOCK-2",
          eventType: "BILLING.SUBSCRIPTION.ACTIVATED",
          resourceType,
          resource: {},
          createTime: NOW,
          summary: "x",
        }).resource_version,
      ).toBeUndefined();
    }
  });
});

// ─── Shipment tracker ────────────────────────────────────────────────────────

describe("buildTracker", () => {
  it("carries the fields sandbox sends and links to the order and itself", () => {
    const tracker = pin(
      "tracker",
      buildTracker({
        id: "CAP-TRK001-443844607820",
        orderId: "ORD-TRK001",
        status: "SHIPPED",
        items: [{ name: "T-Shirt", sku: "sku02", quantity: "1" }],
        notifyPayer: false,
      }),
    );
    // No timestamps, though the document's `tracker` inherits them, and a
    // `notify_payer` it names only on the request: sandbox's tracker (#693).
    expect(Object.keys(tracker).sort()).toEqual([
      "id",
      "items",
      "links",
      "notify_payer",
      "status",
    ]);
    expect(tracker.notify_payer).toBe(false);
    // `up` to the order, `edit` to the tracker's own PATCH — PayPal's pair.
    expect(rels(tracker)).toEqual(["up", "edit"]);
    expect(links(tracker)[1]).toEqual({
      href: `${BASE}/v2/checkout/orders/ORD-TRK001/trackers/CAP-TRK001-443844607820`,
      rel: "edit",
      method: "PATCH",
    });
  });
});

// ─── Seller protection ───────────────────────────────────────────────────────

describe("sellerProtection", () => {
  it("covers Item Not Received only once the shipment is tracked", () => {
    // PayPal's Seller Protection needs proof of shipment or delivery for an
    // Item Not Received claim; an Unauthorized Transaction claim is covered
    // by a partially-eligible payment too.
    expect(sellerProtection(false)).toEqual({
      status: "PARTIALLY_ELIGIBLE",
      dispute_categories: ["UNAUTHORIZED_TRANSACTION"],
    });
    expect(sellerProtection(true)).toEqual({
      status: "ELIGIBLE",
      dispute_categories: ["ITEM_NOT_RECEIVED", "UNAUTHORIZED_TRANSACTION"],
    });

    const untracked = buildCapture({
      captureId: "CAP-SP001",
      orderId: "ORD-SP001",
      status: "COMPLETED",
      amount: 10,
      currency: "USD",
      createTime: NOW,
    });
    const shipped = buildCapture({
      captureId: "CAP-SP002",
      orderId: "ORD-SP002",
      status: "COMPLETED",
      amount: 10,
      currency: "USD",
      hasShipment: true,
      createTime: NOW,
    });
    expect(untracked.seller_protection).toEqual(sellerProtection(false));
    expect(shipped.seller_protection).toEqual(sellerProtection(true));
  });
});

describe("buildCapture views", () => {
  const input = {
    captureId: "CAP-VIEW01",
    orderId: "ORD-VIEW01",
    status: "COMPLETED" as const,
    amount: 10,
    currency: "USD",
    payee: { email_address: "merchant@business.example.com" },
    createTime: NOW,
  };

  it("names the order and the payee on its own, and neither inside the order", () => {
    const alone = buildCapture({ ...input, view: "payments" });
    expect(alone.supplementary_data).toEqual({
      related_ids: { order_id: "ORD-VIEW01" },
    });
    expect(alone.payee).toEqual(input.payee);

    const nested = buildCapture({ ...input, view: "order" });
    expect(nested).not.toHaveProperty("supplementary_data");
    expect(nested).not.toHaveProperty("payee");
    // The `up` link to the order stays: sandbox's nested capture has it.
    expect(rels(nested)).toContain("up");
  });

  it("links an authorization's capture up to its authorization in every view (#916)", () => {
    // Measured on sandbox 2026-10-29: the 201, the capture read and the
    // capture inside the order's read each link `up` to the authorization,
    // and the read's related_ids names it beside the order.
    const authorizationUp = {
      href: `${BASE}/v2/payments/authorizations/AUTH-VIEW01`,
      rel: "up",
      method: "GET",
    };
    for (const view of ["payments", "order", "authorization"] as const) {
      const capture = pin(
        `authorization-capture-${view}`,
        buildCapture({ ...input, authorizationId: "AUTH-VIEW01", view }),
      );
      expect(rels(capture)).toEqual(["self", "refund", "up"]);
      expect(at(links(capture), 2)).toEqual(authorizationUp);
    }

    const alone = buildCapture({
      ...input,
      authorizationId: "AUTH-VIEW01",
      view: "payments",
    });
    expect(alone.supplementary_data).toEqual({
      related_ids: { order_id: "ORD-VIEW01", authorization_id: "AUTH-VIEW01" },
    });
    // The 201 still carries no supplementary_data (CaptureView).
    expect(
      buildCapture({
        ...input,
        authorizationId: "AUTH-VIEW01",
        view: "authorization",
      }),
    ).not.toHaveProperty("supplementary_data");
  });

  it("keeps a CAPTURE order's capture linking its order", () => {
    // Boundary: no authorization id is the order's own capture.
    const capture = buildCapture({ ...input, view: "payments" });
    expect(at(links(capture), 2)).toEqual({
      href: `${BASE}/v2/checkout/orders/ORD-VIEW01`,
      rel: "up",
      method: "GET",
    });
  });

  it("names no authorization when the capture names no order", () => {
    // Boundary: a synced capture whose id is the order's own names neither,
    // so an authorization id cannot invent an `up` link or related_ids.
    const synced = buildCapture({
      ...input,
      captureId: "8AB12345CD678901E",
      orderId: "8AB12345CD678901E",
      authorizationId: "8AB12345CD678901E",
      view: "payments",
    });
    expect(rels(synced)).toEqual(["self", "refund"]);
    expect(synced).not.toHaveProperty("supplementary_data");
  });
});

// ─── The link rule ───────────────────────────────────────────────────────────

/**
 * Every route handleEmulatorRequest serves, as a pattern. A link to anything
 * else is the drift this module exists to remove — an integration that
 * follows PayPal's HATEOAS offline must never be sent somewhere that 404s.
 */
const SERVED = [
  /^\/approve\?token=[^/]+$/,
  /^\/v2\/checkout\/orders\/[^/]+$/,
  /^\/v2\/checkout\/orders\/[^/]+\/(capture|authorize)$/,
  /^\/v2\/payments\/captures\/[^/]+$/,
  /^\/v2\/payments\/captures\/[^/]+\/refund$/,
  /^\/v2\/payments\/authorizations\/[^/]+$/,
  /^\/v2\/payments\/authorizations\/[^/]+\/(capture|void)$/,
  /^\/v2\/payments\/refunds\/[^/]+$/,
  /^\/v1\/billing\/subscriptions\/[^/]+$/,
  /^\/v1\/billing\/subscriptions\/[^/]+\/(suspend|activate|cancel)$/,
  /^\/v1\/billing\/subscriptions\/[^/]+\/transactions\?start_time=[^&]+&end_time=[^&]+$/,
  /^\/v1\/billing\/plans\/[^/]+$/,
  /^\/v1\/billing\/plans\/[^/]+\/(activate|deactivate)$/,
  /^\/v1\/catalogs\/products\/[^/]+$/,
  /^\/v1\/notifications\/webhooks\/[^/]+$/,
  /^\/v1\/customer\/disputes\/[^/]+$/,
  /^\/v1\/customer\/disputes\/[^/]+\/(accept-claim|provide-evidence|send-message|make-offer|accept-offer|escalate)$/,
  /^\/v2\/checkout\/orders\/[^/]+\/trackers\/[^/]+$/,
  /^\/v1\/notifications\/webhooks-events\/[^/]+$/,
  /^\/v1\/notifications\/webhooks-events\/[^/]+\/resend$/,
];

describe("every emitted link", () => {
  it("stays inside the emulator and names a route it serves", () => {
    expect(EVERY_RESOURCE.length).toBeGreaterThan(15);
    for (const [name, resource] of EVERY_RESOURCE) {
      for (const link of links(resource)) {
        expect(link.href.startsWith(`${BASE}/`), `${name} → ${link.href}`).toBe(
          true,
        );
        const path = link.href.slice(BASE.length);
        expect(
          SERVED.some((pattern) => pattern.test(path)),
          `${name} → ${path} is not a route the emulator serves`,
        ).toBe(true);
      }
    }
  });
});
