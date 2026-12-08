/**
 * The webhook event engine: `buildResourcePayload`'s wire shapes and
 * `applyLifecycleTransition`'s writes.
 *
 * Two separate contracts, both previously untested:
 *
 *   1. SHAPE. A handler built against the emulator has to keep working
 *      against real PayPal, so the ids must sit where PayPal puts them —
 *      the CAPTURE id in `resource.id` with the order id in
 *      `supplementary_data.related_ids.order_id`, a subscription payment as
 *      a v1 sale carrying `billing_agreement_id`, a dispute keyed by
 *      `dispute_id` with the capture in
 *      `disputed_transactions[].seller_transaction_id`.
 *   2. STATE. Firing an event moves PayPal Emulator's own rows. The interesting cases
 *      are the ones that deliberately DON'T move: a refund event must not
 *      stomp a partial-refund total, and a failed subscription payment must
 *      not suspend on its own.
 *
 * Real SQLite in a temp dir, real sync-store, nothing mocked.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { WEBHOOK_EVENTS } from "@/types";
import type * as EventsModule from "@/lib/emulator/events";
import type * as SyncStoreModule from "@/lib/sync-store";
import type * as WireModule from "@/lib/emulator/wire";
import type { Order, Subscriber } from "@/types";
import { at } from "../support/at";
import { eventBus, PAYPAL_EMULATOR_TRANSFER } from "@/lib/event-bus";
import { extractEventRefs } from "@/lib/event-mapping";

tempDataDir("lifecycle", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});
let events: typeof EventsModule;
let store: typeof SyncStoreModule;
let wire: typeof WireModule;

beforeAll(async () => {
  events = await import("@/lib/emulator/events");
  store = await import("@/lib/sync-store");
  wire = await import("@/lib/emulator/wire");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function order(
  id: string,
  overrides: Partial<Order> = {},
): Promise<Order> {
  const row: Order = {
    kind: "order",
    id,
    status: "COMPLETED",
    amount: 50,
    currency: "USD",
    customer: "buyer@example.com",
    createdAt: new Date().toISOString(),
    intent: "CAPTURE",
    ...overrides,
  };
  await store.insertPayment(row, "emulator");
  return row;
}

async function subscriber(
  id: string,
  overrides: Partial<Subscriber> = {},
): Promise<Subscriber> {
  const row: Subscriber = {
    id,
    planId: "P-BASE",
    planName: "Base",
    email: "subscriber@example.com",
    status: "ACTIVE",
    nextBillingDate: "2026-04-01",
    price: { amount: 29, currency: "USD" },
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
  await store.upsertSubscriber(row);
  return row;
}

// ─── Deterministic ids ───────────────────────────────────────────────────────

describe("captureIdFor / authorizationIdFor", () => {
  it("derives CAP-/AUTH- ids from an emulator order id", () => {
    expect(wire.captureIdFor("ORD-ABC123")).toBe("CAP-ABC123");
    expect(wire.authorizationIdFor("ORD-ABC123")).toBe("AUTH-ABC123");
  });

  it("passes a non-emulator id through — synced transaction ids ARE capture ids", () => {
    expect(wire.captureIdFor("8AB12345CD678901E")).toBe("8AB12345CD678901E");
    expect(wire.authorizationIdFor("0VX99887766554433")).toBe(
      "0VX99887766554433",
    );
  });
});

// ─── buildResourcePayload ────────────────────────────────────────────────────

describe("buildResourcePayload — captures", () => {
  const resource = {
    id: "ORD-CAP001",
    type: "order" as const,
    amount: 100,
    currency: "USD",
    customer: "buyer@example.com",
  };

  it("puts the CAPTURE id in resource.id and the order id in supplementary_data", () => {
    const { resourceType, payload } = events.buildResourcePayload(
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      resource,
    );
    expect(resourceType).toBe("capture");
    expect(payload.id).toBe("CAP-CAP001");
    expect(payload.status).toBe("COMPLETED");
    expect(payload.amount).toEqual({ value: "100.00", currency_code: "USD" });
    // The order id is NOT resource.id — a handler has to read it from here.
    expect(payload.supplementary_data).toEqual({
      related_ids: { order_id: "ORD-CAP001" },
    });
  });

  it("names the authorization of an AUTHORIZE order's capture, and still files it under the order (#916)", () => {
    const { payload } = events.buildResourcePayload(
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      { ...resource, intent: "AUTHORIZE", captureId: "CAP-CAP001-2" },
    );
    expect(payload.supplementary_data).toEqual({
      related_ids: { order_id: "ORD-CAP001", authorization_id: "AUTH-CAP001" },
    });
    const links = payload.links as Array<{ rel: string; href: string }>;
    expect(links.find((link) => link.rel === "up")?.href).toMatch(
      /\/v2\/payments\/authorizations\/AUTH-CAP001$/,
    );
    // The `up` link no longer names the order; related_ids still does, and
    // that is what files the delivery under it.
    expect(
      extractEventRefs(
        JSON.stringify({ resource_type: "capture", resource: payload }),
      ).relatedOrderId,
    ).toBe("ORD-CAP001");

    // Boundary: a CAPTURE order's capture (or one whose intent is unknown)
    // names no authorization and links its order.
    const own = events.buildResourcePayload(WEBHOOK_EVENTS.CAPTURE_COMPLETED, {
      ...resource,
      intent: "CAPTURE",
    }).payload;
    expect(own.supplementary_data).toEqual({
      related_ids: { order_id: "ORD-CAP001" },
    });
    expect(
      (own.links as Array<{ rel: string; href: string }>).find(
        (link) => link.rel === "up",
      )?.href,
    ).toMatch(/\/v2\/checkout\/orders\/ORD-CAP001$/);
  });

  it("carries the fee breakdown on every settled capture, but not a pending one", () => {
    // PayPal's own callback samples: PAYMENT.CAPTURE.COMPLETED and
    // PAYMENT.CAPTURE.DECLINED both carry seller_receivable_breakdown; the
    // PENDING one does not, because nothing has settled yet.
    const completed = events.buildResourcePayload(
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      resource,
    ).payload;
    expect(completed.seller_receivable_breakdown).toEqual({
      gross_amount: { value: "100.00", currency_code: "USD" },
      // 2.9% + $0.30, the one fee model the emulator applies everywhere.
      paypal_fee: { value: "3.20", currency_code: "USD" },
      net_amount: { value: "96.80", currency_code: "USD" },
    });

    expect(
      events.buildResourcePayload(WEBHOOK_EVENTS.CAPTURE_DENIED, resource)
        .payload.seller_receivable_breakdown,
    ).toBeDefined();
    expect(
      events.buildResourcePayload(WEBHOOK_EVENTS.CAPTURE_PENDING, resource)
        .payload.seller_receivable_breakdown,
    ).toBeUndefined();
  });

  it("gives a just-captured payment the protection it has earned", () => {
    const { payload } = events.buildResourcePayload(
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      resource,
    );
    // Nothing has shipped at capture time, and PayPal's Item Not Received
    // cover needs proof of shipment or delivery — so the capture event
    // reports partial protection, and POST …/track is what upgrades it.
    expect(payload.seller_protection).toEqual({
      status: "PARTIALLY_ELIGIBLE",
      dispute_categories: ["UNAUTHORIZED_TRANSACTION"],
    });
  });

  it("reads DECLINED for both the v2 DECLINED and v1 DENIED event names", () => {
    for (const eventType of [
      WEBHOOK_EVENTS.CAPTURE_DENIED,
      WEBHOOK_EVENTS.CAPTURE_DECLINED,
    ]) {
      expect(
        events.buildResourcePayload(eventType, resource).payload.status,
      ).toBe("DECLINED");
    }
  });

  it("marks a PENDING capture with reason ECHECK", () => {
    const { payload } = events.buildResourcePayload(
      WEBHOOK_EVENTS.CAPTURE_PENDING,
      resource,
    );
    expect(payload.status).toBe("PENDING");
    expect(payload.status_details).toEqual({ reason: "ECHECK" });
  });

  it("sends a REFUND — not the capture — for PAYMENT.CAPTURE.REFUNDED", () => {
    // Real PayPal's PAYMENT.CAPTURE.REFUNDED resource is a refund
    // (resource_type "refund", status COMPLETED, its own id, a
    // seller_payable_breakdown with total_refunded_amount, links self→refunds
    // and up→captures). The emulator used to send the CAPTURE with status
    // REFUNDED, so a handler that de-duplicated on resource.id could not tell
    // two partial refunds apart. Pinned per PayPal's capture_refunded
    // callback sample in openapi/payments_payment_v2.json.
    const { resourceType, payload } = events.buildResourcePayload(
      WEBHOOK_EVENTS.CAPTURE_REFUNDED,
      { ...resource, refundAmount: 25.5, refundedTotal: 25.5 },
    );
    expect(resourceType).toBe("refund");
    expect(payload.status).toBe("COMPLETED");
    expect(payload.amount).toEqual({ value: "25.50", currency_code: "USD" });
    expect(payload.seller_payable_breakdown).toEqual({
      gross_amount: { value: "25.50", currency_code: "USD" },
      paypal_fee: { value: "0.00", currency_code: "USD" },
      net_amount: { value: "25.50", currency_code: "USD" },
      total_refunded_amount: { value: "25.50", currency_code: "USD" },
    });

    const rels = (payload.links as Array<{ rel: string; href: string }>).map(
      (l) => l.rel,
    );
    expect(rels).toEqual(["self", "up"]);
    // `up` is the capture the refund reversed — the only place the refund
    // names it, since PayPal's refund carries no supplementary_data.
    expect(
      at(payload.links as Array<{ rel: string; href: string }>, 1).href,
    ).toContain("/v2/payments/captures/CAP-CAP001");
  });

  it("reports a second partial refund with its own id and the running total", () => {
    const first = events.buildResourcePayload(WEBHOOK_EVENTS.CAPTURE_REFUNDED, {
      ...resource,
      refundAmount: 25.5,
      refundedTotal: 25.5,
    }).payload;
    const second = events.buildResourcePayload(
      WEBHOOK_EVENTS.CAPTURE_REFUNDED,
      { ...resource, refundAmount: 10, refundedTotal: 35.5 },
    ).payload;

    expect(second.id).not.toBe(first.id);
    expect(
      (second.seller_payable_breakdown as Record<string, unknown>)
        .total_refunded_amount,
    ).toEqual({ value: "35.50", currency_code: "USD" });
  });

  it("falls back to the capture amount when no refund amount is given", () => {
    const { payload } = events.buildResourcePayload(
      WEBHOOK_EVENTS.CAPTURE_REFUNDED,
      resource,
    );
    expect(payload.amount).toEqual({ value: "100.00", currency_code: "USD" });
  });

  it("honours an explicit capture id and drops supplementary_data when they agree", () => {
    const explicit = events.buildResourcePayload(
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      { ...resource, captureId: "CAP-EXPLICIT" },
    ).payload;
    expect(explicit.id).toBe("CAP-EXPLICIT");

    // A real synced capture id equals resource.id — there is no order to name.
    const synced = events.buildResourcePayload(
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      { ...resource, id: "8AB12345CD678901E" },
    ).payload;
    expect(synced.id).toBe("8AB12345CD678901E");
    expect(synced.supplementary_data).toBeUndefined();
  });

  it("mints a payload with sane defaults when no resource is supplied", () => {
    const { resourceType, payload } = events.buildResourcePayload(
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
    );
    expect(resourceType).toBe("capture");
    expect(payload.amount).toEqual({ value: "10.00", currency_code: "USD" });
    expect(String(payload.id)).toMatch(/^MOCK-CAP-/);
  });
});

describe("buildResourcePayload — authorizations", () => {
  const resource = {
    id: "ORD-AUTH01",
    type: "order" as const,
    amount: 250,
    currency: "USD",
  };

  it("names the AUTHORIZATION and carries the order id alongside it", () => {
    const { resourceType, payload } = events.buildResourcePayload(
      WEBHOOK_EVENTS.AUTHORIZATION_CREATED,
      resource,
    );
    expect(resourceType).toBe("authorization");
    expect(payload.id).toBe("AUTH-AUTH01");
    expect(payload.status).toBe("CREATED");
    expect(payload.amount).toEqual({ value: "250.00", currency_code: "USD" });
    expect(payload.supplementary_data).toEqual({
      related_ids: { order_id: "ORD-AUTH01" },
    });
    expect(Date.parse(String(payload.expiration_time))).toBeGreaterThan(
      Date.now(),
    );
  });

  it("reads VOIDED for the void event", () => {
    expect(
      events.buildResourcePayload(WEBHOOK_EVENTS.AUTHORIZATION_VOIDED, resource)
        .payload.status,
    ).toBe("VOIDED");
  });
});

describe("buildResourcePayload — sales", () => {
  it("gives a subscription payment its own sale id and a billing_agreement_id", () => {
    const { resourceType, payload } = events.buildResourcePayload(
      WEBHOOK_EVENTS.SALE_COMPLETED,
      {
        id: "I-SUB0001",
        type: "subscription",
        amount: 29,
        currency: "USD",
      },
    );
    expect(resourceType).toBe("sale");
    // A handler must look the subscription up via billing_agreement_id —
    // the sale's own id is NOT the subscription id. It carries the CYCLE it
    // paid for, so two renewals are two sales (they used to share one id,
    // and a handler de-duplicating on resource.id saw only the first).
    expect(payload.id).toBe("SALE-SUB0001-1");
    expect(
      events.buildResourcePayload(WEBHOOK_EVENTS.SALE_COMPLETED, {
        id: "I-SUB0001",
        type: "subscription",
        amount: 29,
        currency: "USD",
        saleSequence: 2,
      }).payload.id,
    ).toBe("SALE-SUB0001-2");
    expect(payload.billing_agreement_id).toBe("I-SUB0001");
    expect(payload.parent_payment).toBeUndefined();
    expect(payload.state).toBe("completed");
    // v1 money shape: `total` + `currency`, not value/currency_code.
    expect(payload.amount).toEqual({ total: "29.00", currency: "USD" });
  });

  it("names the parent payment for a one-off sale", () => {
    const { payload } = events.buildResourcePayload(
      WEBHOOK_EVENTS.SALE_COMPLETED,
      { id: "ORD-ONEOFF", type: "order", amount: 12, currency: "EUR" },
    );
    expect(payload.id).toBe("ORD-ONEOFF");
    expect(payload.parent_payment).toBe("ORD-ONEOFF");
    expect(payload.billing_agreement_id).toBeUndefined();
  });
});

describe("buildResourcePayload — refunded and reversed sales", () => {
  for (const eventType of [
    WEBHOOK_EVENTS.SALE_REFUNDED,
    WEBHOOK_EVENTS.SALE_REVERSED,
  ]) {
    it(`sends the v1 refund of the sale for ${eventType}`, () => {
      const { resourceType, payload } = events.buildResourcePayload(eventType, {
        id: "I-SUB0001",
        type: "subscription",
        amount: 29,
        currency: "USD",
        saleId: "SALE-SUB0001-2",
      });
      expect(resourceType).toBe("refund");
      // The ONLY id tying it to anything is the sale it reversed — exactly
      // like production, so a handler cannot read a subscription id PayPal
      // never sends.
      expect(payload.sale_id).toBe("SALE-SUB0001-2");
      expect(payload.billing_agreement_id).toBeUndefined();
      // A v1 refund, not the Payments v2 one: v1 money, no
      // total_refunded_amount, no seller_receivable_breakdown.
      expect(payload.amount).toEqual({ total: "29.00", currency: "USD" });
      expect(payload.state).toBe("completed");
      expect(payload.total_refunded_amount).toBeUndefined();
      expect(payload.id).toBe("REF-SUB0001-2-2900");
    });
  }

  it("carries a partial refund's own amount and running total", () => {
    const { payload } = events.buildResourcePayload(
      WEBHOOK_EVENTS.SALE_REFUNDED,
      {
        id: "I-SUB0001",
        type: "subscription",
        amount: 29,
        currency: "USD",
        saleId: "SALE-SUB0001-1",
        refundAmount: 9,
        refundedTotal: 9,
      },
    );
    expect(payload.amount).toEqual({ total: "9.00", currency: "USD" });
    // Two partial refunds of one sale get two ids, so a handler
    // de-duplicating on resource.id sees two events.
    expect(payload.id).toBe("REF-SUB0001-1-900");
  });

  it("is not versioned like the Payments v2 refund that shares its name", () => {
    // PAYMENT.CAPTURE.REFUNDED carries resource_version 2.0; these carry a v1
    // resource, which PayPal versions no more than it versions the sale.
    const v1 = events.buildWebhookEnvelope(WEBHOOK_EVENTS.SALE_REFUNDED, {
      id: "I-SUB0001",
      type: "subscription",
      amount: 29,
      currency: "USD",
      saleId: "SALE-SUB0001-1",
    });
    expect(v1.resource_type).toBe("refund");
    expect(v1.resource_version).toBeUndefined();
    expect(
      events.buildWebhookEnvelope(WEBHOOK_EVENTS.CAPTURE_REFUNDED, {
        id: "ORD-X",
        type: "order",
        amount: 10,
        currency: "USD",
      }).resource_version,
    ).toBe("2.0");
  });
});

describe("buildResourcePayload — subscriptions", () => {
  const resource = {
    id: "I-SUB0002",
    type: "subscription" as const,
    amount: 29,
    currency: "USD",
    customer: "subscriber@example.com",
    planId: "P-PRO",
  };

  it("derives the status from the event name, not the resource", () => {
    for (const [eventType, status] of [
      [WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED, "ACTIVE"],
      [WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED, "CANCELLED"],
      [WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED, "SUSPENDED"],
    ] as const) {
      const { resourceType, payload } = events.buildResourcePayload(
        eventType,
        // A contradictory resource status must not win.
        { ...resource, status: "PENDING" },
      );
      expect(resourceType).toBe("subscription");
      expect(payload.status).toBe(status);
    }
  });

  it("keeps the resource's own status for events that do not imply one", () => {
    expect(
      events.buildResourcePayload(WEBHOOK_EVENTS.SUBSCRIPTION_UPDATED, {
        ...resource,
        status: "APPROVAL_PENDING",
      }).payload.status,
    ).toBe("APPROVAL_PENDING");
  });

  it("carries the plan, the subscriber and a next billing time", () => {
    const { payload } = events.buildResourcePayload(
      WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      resource,
    );
    expect(payload.id).toBe("I-SUB0002");
    expect(payload.plan_id).toBe("P-PRO");
    expect(payload.subscriber).toMatchObject({
      email_address: "subscriber@example.com",
    });
    const billing = payload.billing_info as Record<string, unknown>;
    expect(billing.outstanding_balance).toEqual({
      currency_code: "USD",
      value: "0.00",
    });
    expect(Date.parse(String(billing.next_billing_time))).toBeGreaterThan(
      Date.now(),
    );
  });

  it("falls back to MOCK-PLAN when the resource names no plan", () => {
    expect(
      events.buildResourcePayload(WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED, {
        id: "I-NOPLAN",
        type: "subscription",
      }).payload.plan_id,
    ).toBe("MOCK-PLAN");
  });
});

describe("buildResourcePayload — disputes", () => {
  it("keys the dispute by dispute_id and names the disputed capture", () => {
    const { resourceType, payload } = events.buildResourcePayload(
      WEBHOOK_EVENTS.DISPUTE_CREATED,
      {
        id: "ORD-DSP001",
        type: "order",
        amount: 75.5,
        currency: "USD",
        customer: "buyer@example.com",
        disputeId: "PP-D-XYZ",
        disputeReason: "UNAUTHORISED",
        disputeStatus: "WAITING_FOR_SELLER_RESPONSE",
        disputeStage: "INQUIRY",
      },
    );
    expect(resourceType).toBe("dispute");
    // PayPal's dispute is keyed by dispute_id and has no `id` field at all.
    // The emulator used to add one so PayPal Emulator's feed could read a resource id;
    // the feed now reads dispute_id (lib/event-mapping.ts) like a real
    // integration must.
    expect(payload.id).toBeUndefined();
    expect(payload.dispute_id).toBe("PP-D-XYZ");
    expect(payload.dispute_state).toBe("REQUIRED_ACTION");
    expect(payload.dispute_channel).toBe("INTERNAL");
    expect(payload.reason).toBe("UNAUTHORISED");
    expect(payload.dispute_life_cycle_stage).toBe("INQUIRY");
    expect(payload.dispute_amount).toEqual({
      value: "75.50",
      currency_code: "USD",
    });
    expect(payload.disputed_transactions).toEqual([
      {
        seller_transaction_id: "CAP-DSP001",
        buyer: { email: "buyer@example.com" },
      },
    ]);
    // Not settled → no outcome key at all.
    expect(payload.dispute_outcome).toBeUndefined();
  });

  it("carries the outcome on a resolved dispute", () => {
    const { payload } = events.buildResourcePayload(
      WEBHOOK_EVENTS.DISPUTE_RESOLVED,
      {
        id: "ORD-DSP002",
        type: "order",
        disputeId: "PP-D-RES",
        disputeStatus: "RESOLVED",
        disputeStage: "CHARGEBACK",
        disputeOutcome: "RESOLVED_BUYER_FAVOUR",
      },
    );
    expect(payload.status).toBe("RESOLVED");
    expect(payload.dispute_outcome).toEqual({
      outcome_code: "RESOLVED_BUYER_FAVOUR",
    });
  });

  it("defaults reason, status and stage when the resource omits them", () => {
    const { payload } = events.buildResourcePayload(
      WEBHOOK_EVENTS.DISPUTE_CREATED,
      { id: "ORD-DSP003", type: "order" },
    );
    expect(payload.reason).toBe("MERCHANDISE_OR_SERVICE_NOT_RECEIVED");
    expect(payload.status).toBe("WAITING_FOR_SELLER_RESPONSE");
    expect(payload.dispute_life_cycle_stage).toBe("INQUIRY");
    expect(String(payload.dispute_id)).toMatch(/^PP-D-MOCK-/);
  });
});

describe("buildResourcePayload — order approved", () => {
  it("returns an APPROVED checkout order carrying the real intent", () => {
    const { resourceType, payload } = events.buildResourcePayload(
      WEBHOOK_EVENTS.ORDER_APPROVED,
      {
        id: "ORD-APR001",
        type: "order",
        intent: "AUTHORIZE",
        amount: 30,
        currency: "USD",
        customer: "buyer@example.com",
      },
    );
    expect(resourceType).toBe("checkout-order");
    expect(payload.id).toBe("ORD-APR001");
    expect(payload.status).toBe("APPROVED");
    expect(payload.intent).toBe("AUTHORIZE");
    const links = payload.links as Array<{ rel: string }>;
    // The next call is the one the order's INTENT allows: an AUTHORIZE order
    // is authorized, never captured directly (the emulator 422s that). An
    // APPROVED order is still patchable, so it carries the PATCH link too
    // (#43) — `update`, which is the rel sandbox answers with (issue #218).
    expect(links.map((l) => l.rel)).toEqual(["self", "update", "authorize"]);
  });

  it("defaults a from-scratch order to Orders v2's own CAPTURE intent", () => {
    expect(
      events.buildResourcePayload(WEBHOOK_EVENTS.ORDER_APPROVED, {
        id: "ORD-APR002",
        type: "order",
      }).payload.intent,
    ).toBe("CAPTURE");
  });
});

describe("buildResourcePayload — order completed", () => {
  const resource = {
    id: "ORD-CMP001",
    type: "order" as const,
    amount: 30,
    currency: "USD",
    customer: "buyer@example.com",
    captureId: "CAP-CMP001",
  };

  /** `purchase_units[0].payments.captures` of an order payload. */
  function capturesOf(
    payload: Record<string, unknown>,
  ): Array<Record<string, unknown>> {
    const units = payload.purchase_units as Array<{
      payments: { captures: Array<Record<string, unknown>> };
    }>;
    return at(units, 0).payments.captures;
  }

  it("returns the COMPLETED order, shaped like the Orders v2 capture response", () => {
    const { resourceType, payload } = events.buildResourcePayload(
      WEBHOOK_EVENTS.ORDER_COMPLETED,
      resource,
    );
    expect(resourceType).toBe("checkout-order");
    expect(payload.id).toBe("ORD-CMP001");
    expect(payload.status).toBe("COMPLETED");
    expect(payload.intent).toBe("CAPTURE");
    expect(payload.create_time).toBeDefined();
    expect(payload.update_time).toBeDefined();
    // A completed order offers no next call: `self` alone, as the capture
    // response's order-level links are.
    expect((payload.links as Array<{ rel: string }>).map((l) => l.rel)).toEqual(
      ["self"],
    );
    const captures = capturesOf(payload);
    expect(captures).toHaveLength(1);
    expect(at(captures, 0)).toMatchObject({
      id: "CAP-CMP001",
      status: "COMPLETED",
      amount: { currency_code: "USD", value: "30.00" },
    });
    // The Orders v2 nesting: the order around the capture is its parent, so
    // the capture repeats no supplementary_data.
    expect(at(captures, 0).supplementary_data).toBeUndefined();
  });

  it("carries the capture PAYMENT.CAPTURE.COMPLETED reports: same id, amount and final_capture", () => {
    for (const finalCapture of [undefined, true, false]) {
      const input = {
        ...resource,
        ...(finalCapture === undefined ? {} : { finalCapture }),
      };
      const captureEvent = events.buildResourcePayload(
        WEBHOOK_EVENTS.CAPTURE_COMPLETED,
        input,
      ).payload;
      const inner = at(
        capturesOf(
          events.buildResourcePayload(WEBHOOK_EVENTS.ORDER_COMPLETED, input)
            .payload,
        ),
        0,
      );
      for (const field of ["id", "status", "amount", "final_capture"]) {
        expect(inner[field], `${field}, ${String(finalCapture)}`).toEqual(
          captureEvent[field],
        );
      }
    }
  });

  it("boundary: a from-scratch simulation still delivers an order, not a capture", () => {
    const { resourceType, payload } = events.buildResourcePayload(
      WEBHOOK_EVENTS.ORDER_COMPLETED,
    );
    expect(resourceType).toBe("checkout-order");
    expect(payload.status).toBe("COMPLETED");
    expect(payload.intent).toBe("CAPTURE");
    expect(at(capturesOf(payload), 0).status).toBe("COMPLETED");
  });

  it("wraps it in the envelope CHECKOUT.ORDER.APPROVED gets: event 1.0, checkout-order, no resource_version", () => {
    const envelope = events.buildWebhookEnvelope(
      WEBHOOK_EVENTS.ORDER_COMPLETED,
      resource,
    );
    expect(envelope.event_type).toBe(WEBHOOK_EVENTS.ORDER_COMPLETED);
    expect(envelope.event_version).toBe("1.0");
    expect(envelope.resource_type).toBe("checkout-order");
    expect(envelope.resource.id).toBe("ORD-CMP001");
    // resourceVersionFor (lib/emulator/wire.ts) stamps no version on a
    // checkout-order, which nothing PayPal publishes versions; the sandbox
    // step in tests/contract/support/scenarios.ts measures it (#1267).
    const approved = events.buildWebhookEnvelope(
      WEBHOOK_EVENTS.ORDER_APPROVED,
      resource,
    );
    expect(envelope.resource_version).toBe(approved.resource_version);
    expect(envelope.resource_version).toBeUndefined();
  });
});

describe("buildWebhookEnvelope", () => {
  it("wraps the payload in PayPal's envelope, matching resource_type", () => {
    const envelope = events.buildWebhookEnvelope(
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      { id: "ORD-ENV001", type: "order", amount: 10, currency: "USD" },
    );
    expect(envelope.event_type).toBe(WEBHOOK_EVENTS.CAPTURE_COMPLETED);
    expect(envelope.resource_type).toBe("capture");
    expect(envelope.event_version).toBe("1.0");
    // Payments v2 deliveries are versioned; PayPal's own capture, refund and
    // authorization callback samples all carry resource_version 2.0.
    expect(envelope.resource_version).toBe("2.0");
    expect(envelope.resource.id).toBe("CAP-ENV001");
    expect(envelope.summary).toContain(WEBHOOK_EVENTS.CAPTURE_COMPLETED);
    expect(at(envelope.links, 0).href).toContain(envelope.id);
  });

  it("carries the self and resend links PayPal sends, both emulator-served", () => {
    const envelope = events.buildWebhookEnvelope(
      WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      { id: "I-ENV002", type: "subscription" },
    );
    expect(envelope.links.map((l) => l.rel)).toEqual(["self", "resend"]);
    expect(at(envelope.links, 1).method).toBe("POST");
    for (const link of envelope.links) {
      // Inside the emulator, never api.sandbox.paypal.com.
      expect(link.href).toContain("/api/mock/v1/notifications/webhooks-events");
    }
    // A v1 resource: nothing documents a version for it, so none is invented.
    expect(envelope.resource_version).toBeUndefined();
  });

  it("mints a WH-MOCK- id: the send time in ms, then 5 lowercase base 36 characters", () => {
    const envelope = events.buildWebhookEnvelope(
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      { id: "ORD-ENV003", type: "order", amount: 10, currency: "USD" },
    );
    expect(envelope.id).toMatch(/^WH-MOCK-\d+-[0-9a-z]{5}$/);
  });
});

// ─── applyLifecycleTransition ────────────────────────────────────────────────

describe("applyLifecycleTransition — captures", () => {
  it("moves a capture's order to COMPLETED", async () => {
    await order("ORD-TR-COMP", { status: "APPROVED" });
    await events.applyLifecycleTransition(WEBHOOK_EVENTS.CAPTURE_COMPLETED, {
      id: "ORD-TR-COMP",
      type: "order",
    });
    expect((await store.getOrderById("ORD-TR-COMP"))?.status).toBe("COMPLETED");
  });

  it("moves a denied or declined capture's order to DECLINED", async () => {
    for (const [id, eventType] of [
      ["ORD-TR-DENY", WEBHOOK_EVENTS.CAPTURE_DENIED],
      ["ORD-TR-DECL", WEBHOOK_EVENTS.CAPTURE_DECLINED],
    ] as const) {
      await order(id, { status: "APPROVED" });
      await events.applyLifecycleTransition(eventType, { id, type: "order" });
      expect((await store.getOrderById(id))?.status).toBe("DECLINED");
    }
  });

  it("parks a pending capture's order at PENDING_SETTLEMENT", async () => {
    await order("ORD-TR-PEND", { status: "APPROVED" });
    await events.applyLifecycleTransition(WEBHOOK_EVENTS.CAPTURE_PENDING, {
      id: "ORD-TR-PEND",
      type: "order",
    });
    expect((await store.getOrderById("ORD-TR-PEND"))?.status).toBe(
      "PENDING_SETTLEMENT",
    );
  });

  it("flips COMPLETED → REFUNDED on a refund event", async () => {
    await order("ORD-TR-REF", { status: "COMPLETED" });
    await events.applyLifecycleTransition(WEBHOOK_EVENTS.CAPTURE_REFUNDED, {
      id: "ORD-TR-REF",
      type: "order",
    });
    expect((await store.getOrderById("ORD-TR-REF"))?.status).toBe("REFUNDED");
  });

  it("never stomps a PARTIALLY_REFUNDED row's running total", async () => {
    await order("ORD-TR-PART", { status: "COMPLETED", amount: 40 });
    await store.setPaymentRefund("ORD-TR-PART", 10, "PARTIALLY_REFUNDED");

    await events.applyLifecycleTransition(WEBHOOK_EVENTS.CAPTURE_REFUNDED, {
      id: "ORD-TR-PART",
      type: "order",
    });

    // The refund handler already wrote the precise state — the event must
    // not overwrite it with a blanket REFUNDED.
    expect(await store.getOrderById("ORD-TR-PART")).toMatchObject({
      status: "PARTIALLY_REFUNDED",
      refundedAmount: 10,
    });
  });

  it("ignores an event whose order does not exist", async () => {
    await events.applyLifecycleTransition(WEBHOOK_EVENTS.CAPTURE_COMPLETED, {
      id: "ORD-TR-GHOST",
      type: "order",
    });
    expect(await store.getOrderById("ORD-TR-GHOST")).toBeNull();
  });

  it("does nothing at all without a resource id", async () => {
    await events.applyLifecycleTransition(WEBHOOK_EVENTS.CAPTURE_COMPLETED);
    await events.applyLifecycleTransition(WEBHOOK_EVENTS.CAPTURE_COMPLETED, {
      id: "",
      type: "order",
    });
    // Nothing to assert but the absence of a throw: the transition is
    // best-effort and must never break delivery.
    expect(true).toBe(true);
  });
});

describe("applyLifecycleTransition — subscriptions", () => {
  it("activates a known subscriber, keeping its creation date", async () => {
    await subscriber("I-TR-ACT", {
      status: "APPROVAL_PENDING",
      nextBillingDate: "—",
    });
    await events.applyLifecycleTransition(
      WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      { id: "I-TR-ACT", type: "subscription" },
    );

    const row = await store.getSubscriberById("I-TR-ACT");
    expect(row?.status).toBe("ACTIVE");
    expect(row?.createdAt).toBe("2026-01-01T00:00:00.000Z");
    expect(Date.parse(`${row?.nextBillingDate}T00:00:00Z`)).toBeGreaterThan(
      Date.now(),
    );
  });

  it("creates a subscriber from the event when none is on file", async () => {
    await events.applyLifecycleTransition(
      WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      {
        id: "I-TR-NEW",
        type: "subscription",
        planId: "P-FROM-EVENT",
        planName: "From Event",
        customer: "fresh@example.com",
        amount: 49,
        currency: "GBP",
      },
    );
    expect(await store.getSubscriberById("I-TR-NEW")).toMatchObject({
      status: "ACTIVE",
      planId: "P-FROM-EVENT",
      planName: "From Event",
      email: "fresh@example.com",
      price: { amount: 49, currency: "GBP" },
    });
  });

  it("boundary, an activation stating no price creates the subscriber with none (#881)", async () => {
    await events.applyLifecycleTransition(
      WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      { id: "I-TR-NOPRICE", type: "subscription", planId: "P-TIERED" },
    );
    expect(await store.getSubscriberById("I-TR-NOPRICE")).toMatchObject({
      status: "ACTIVE",
      price: null,
    });
  });

  it("boundary, a subscription event built from a row with no price states none", () => {
    const { payload } = events.buildResourcePayload(
      WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      { id: "I-TR-NOPRICE", type: "subscription", planId: "P-TIERED" },
    );
    // Not the 10 USD stand-in an event with no resource at all is given.
    expect(payload.billing_info).not.toHaveProperty("last_payment");
    expect(JSON.stringify(payload)).not.toContain("currency_code");
  });

  it("applies a plan change only when the event names a plan", async () => {
    await subscriber("I-TR-UPD");
    await events.applyLifecycleTransition(WEBHOOK_EVENTS.SUBSCRIPTION_UPDATED, {
      id: "I-TR-UPD",
      type: "subscription",
      planId: "P-UPGRADED",
      planName: "Upgraded",
      amount: 99,
      currency: "EUR",
    });
    expect(await store.getSubscriberById("I-TR-UPD")).toMatchObject({
      planId: "P-UPGRADED",
      planName: "Upgraded",
      price: { amount: 99, currency: "EUR" },
    });

    // No plan on the event → nothing changes.
    await events.applyLifecycleTransition(WEBHOOK_EVENTS.SUBSCRIPTION_UPDATED, {
      id: "I-TR-UPD",
      type: "subscription",
    });
    expect((await store.getSubscriberById("I-TR-UPD"))?.planId).toBe(
      "P-UPGRADED",
    );
  });

  it("falls back to the plan id as the plan name", async () => {
    await subscriber("I-TR-UPD2");
    await events.applyLifecycleTransition(WEBHOOK_EVENTS.SUBSCRIPTION_UPDATED, {
      id: "I-TR-UPD2",
      type: "subscription",
      planId: "P-NAMELESS",
    });
    // The event names a new plan and no price: the old plan's price would
    // describe a plan the subscriber has left, and none is invented (#881).
    expect(await store.getSubscriberById("I-TR-UPD2")).toMatchObject({
      planName: "P-NAMELESS",
      price: null,
    });
  });

  it("cancels and suspends", async () => {
    for (const [id, eventType, expected] of [
      ["I-TR-CAN", WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED, "CANCELLED"],
      ["I-TR-SUS", WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED, "SUSPENDED"],
    ] as const) {
      await subscriber(id);
      await events.applyLifecycleTransition(eventType, {
        id,
        type: "subscription",
      });
      expect((await store.getSubscriberById(id))?.status).toBe(expected);
    }
  });

  it("does NOT suspend on a failed payment — PayPal retries first", async () => {
    await subscriber("I-TR-FAIL");
    await events.applyLifecycleTransition(
      WEBHOOK_EVENTS.SUBSCRIPTION_PAYMENT_FAILED,
      { id: "I-TR-FAIL", type: "subscription" },
    );
    // The deliberate rule: a failure alone leaves the subscription ACTIVE.
    expect((await store.getSubscriberById("I-TR-FAIL"))?.status).toBe("ACTIVE");
  });

  it("applies the status a failed-payment event carries, when it carries one", async () => {
    await subscriber("I-TR-FAIL2");
    await events.applyLifecycleTransition(
      WEBHOOK_EVENTS.SUBSCRIPTION_PAYMENT_FAILED,
      { id: "I-TR-FAIL2", type: "subscription", status: "SUSPENDED" },
    );
    expect((await store.getSubscriberById("I-TR-FAIL2"))?.status).toBe(
      "SUSPENDED",
    );
  });

  it("ignores a status a subscription can never hold", async () => {
    await subscriber("I-TR-FAIL3");
    await events.applyLifecycleTransition(
      WEBHOOK_EVENTS.SUBSCRIPTION_PAYMENT_FAILED,
      { id: "I-TR-FAIL3", type: "subscription", status: "COMPLETED" },
    );
    expect((await store.getSubscriberById("I-TR-FAIL3"))?.status).toBe(
      "ACTIVE",
    );
  });

  it("reactivates on a subscription sale, but not on a one-off sale", async () => {
    await subscriber("I-TR-SALE", { status: "SUSPENDED" });
    await events.applyLifecycleTransition(WEBHOOK_EVENTS.SALE_COMPLETED, {
      id: "I-TR-SALE",
      type: "subscription",
    });
    expect((await store.getSubscriberById("I-TR-SALE"))?.status).toBe("ACTIVE");

    // A one-off sale names an order, so no subscriber may be touched.
    await subscriber("I-TR-SALE2", { status: "SUSPENDED" });
    await events.applyLifecycleTransition(WEBHOOK_EVENTS.SALE_COMPLETED, {
      id: "I-TR-SALE2",
      type: "order",
    });
    expect((await store.getSubscriberById("I-TR-SALE2"))?.status).toBe(
      "SUSPENDED",
    );
  });

  it("leaves an untracked event type alone", async () => {
    await order("ORD-TR-UNKNOWN", { status: "COMPLETED" });
    await events.applyLifecycleTransition("PAYMENT.PAYOUTSBATCH.SUCCESS", {
      id: "ORD-TR-UNKNOWN",
      type: "order",
    });
    expect((await store.getOrderById("ORD-TR-UNKNOWN"))?.status).toBe(
      "COMPLETED",
    );
  });
});

// ─── emitWebhook without a forward target ────────────────────────────────────

describe("emitWebhook with no PAYPAL_EMULATOR_FORWARD_URL", () => {
  it("records the delivery in PayPal Emulator's feed and reports no outcome", async () => {
    const { countEvents, getEvents } = await import("@/lib/webhook-store");
    const before = await countEvents();

    const outcome = await events.emitWebhook(WEBHOOK_EVENTS.CAPTURE_COMPLETED, {
      id: "ORD-EMIT01",
      type: "order",
      amount: 10,
      currency: "USD",
    });
    // Nothing was forwarded, so there is no delivery outcome …
    expect(outcome).toBeNull();

    // … but the feed is the record of what happened.
    expect(await countEvents()).toBe(before + 1);
    const recorded = (await getEvents(5)).find(
      (e) => e.type === WEBHOOK_EVENTS.CAPTURE_COMPLETED,
    );
    expect(recorded).toMatchObject({
      forwarded: false,
      verification: "paypal-emulator-signed",
      origin: "local",
      processed: true,
    });
  });

  it.each([
    [202, "ok"],
    [500, "failed"],
  ] as const)(
    "emits an outbound %s transfer from the forward result",
    async (status, outcome) => {
      process.env.PAYPAL_EMULATOR_FORWARD_URL = "http://localhost:3100/webhook";
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(null, { status })),
      );
      const transfers: unknown[] = [];
      const onTransfer = (event: unknown) => transfers.push(event);
      eventBus.on(PAYPAL_EMULATOR_TRANSFER, onTransfer);

      try {
        const envelope = events.buildWebhookEnvelope(
          WEBHOOK_EVENTS.CAPTURE_COMPLETED,
          {
            id: `ORD-TRANSFER-${status}`,
            type: "order",
            amount: 10,
            currency: "USD",
          },
        );
        await events.deliverWebhookToApp(
          process.env.PAYPAL_EMULATOR_FORWARD_URL,
          envelope,
        );

        expect(transfers).toContainEqual({
          kind: "webhook",
          direction: "outbound",
          outcome,
        });
      } finally {
        eventBus.off(PAYPAL_EMULATOR_TRANSFER, onTransfer);
        delete process.env.PAYPAL_EMULATOR_FORWARD_URL;
      }
    },
  );
});

// ─── fireWebhooks: one change, several events, in order ──────────────────────

describe("fireWebhooks", () => {
  it("delivers PAYMENT.CAPTURE.COMPLETED to the forward target before CHECKOUT.ORDER.COMPLETED, even when the first is held", async () => {
    process.env.PAYPAL_EMULATOR_FORWARD_URL = "http://localhost:3100/webhook";
    const seen: string[] = [];
    // The capture's delivery hangs until the test lets it answer, so a
    // second event fired alongside it, rather than after it, overtakes it.
    const held = Promise.withResolvers<void>();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        const { event_type: type } = JSON.parse(String(init?.body)) as {
          event_type: string;
        };
        seen.push(`start ${type}`);
        if (type === WEBHOOK_EVENTS.CAPTURE_COMPLETED) await held.promise;
        seen.push(`end ${type}`);
        return new Response(null, { status: 200 });
      }),
    );

    try {
      events.fireWebhooks(
        events.orderCompletedWebhooks({
          id: "ORD-CHAIN01",
          type: "order",
          amount: 10,
          currency: "USD",
        }),
      );
      // Fire-and-forget: nothing has been delivered when the call returns.
      expect(seen).toEqual([]);
      await vi.waitFor(() =>
        expect(seen).toEqual([`start ${WEBHOOK_EVENTS.CAPTURE_COMPLETED}`]),
      );

      // A whole delivery started after the held one runs to its end, which
      // is the time a racing order event would have needed to overtake it.
      await events.emitWebhook(WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED, {
        id: "I-CHAIN-CONTROL",
        type: "subscription",
      });
      expect(seen).toEqual([
        `start ${WEBHOOK_EVENTS.CAPTURE_COMPLETED}`,
        `start ${WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED}`,
        `end ${WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED}`,
      ]);

      held.resolve();
      await vi.waitFor(() => expect(seen).toHaveLength(6));
      expect(seen.slice(3)).toEqual([
        `end ${WEBHOOK_EVENTS.CAPTURE_COMPLETED}`,
        `start ${WEBHOOK_EVENTS.ORDER_COMPLETED}`,
        `end ${WEBHOOK_EVENTS.ORDER_COMPLETED}`,
      ]);
    } finally {
      held.resolve();
      delete process.env.PAYPAL_EMULATOR_FORWARD_URL;
    }
  });

  it("boundary: a step that throws is logged by ids, and the next step still fires", async () => {
    const { getEventsForResources } = await import("@/lib/webhook-store");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const broken = {
      id: "ORD-CHAIN-BROKEN",
      type: "order" as const,
      get amount(): number {
        throw new Error("unreadable amount");
      },
    };

    try {
      events.fireWebhooks([
        { eventType: WEBHOOK_EVENTS.CAPTURE_COMPLETED, resource: broken },
        {
          eventType: WEBHOOK_EVENTS.ORDER_COMPLETED,
          resource: { id: "ORD-CHAIN-NEXT", type: "order" },
        },
      ]);

      await vi.waitFor(() =>
        expect(warn).toHaveBeenCalledWith(
          "[paypal-emulator] emulated webhook could not be fired",
          {
            eventType: WEBHOOK_EVENTS.CAPTURE_COMPLETED,
            resourceId: "ORD-CHAIN-BROKEN",
          },
          expect.any(Error),
        ),
      );
      // PayPal's events are independent notifications: the one that could
      // not be built does not suppress the next.
      await vi.waitFor(async () =>
        expect(await getEventsForResources(["ORD-CHAIN-NEXT"], 5)).toHaveLength(
          1,
        ),
      );
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});
