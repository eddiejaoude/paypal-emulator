/**
 * The read endpoints the emulator's own links point at.
 *
 * Every capture, authorization, refund, plan, product and webhook envelope
 * the emulator emits carries HATEOAS links. Before #15 several of them 404ed,
 * which is worse than emitting none: an integration that follows PayPal's own
 * links could not be built offline. These are the routes that make the links
 * real — plus the dispute list's documented filters, which used to be ignored.
 *
 * Driven through `handleEmulatorRequest` exactly as an HTTP client reaches it,
 * against a real SQLite file in a temp dir with the real stores underneath.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type * as AuthModule from "@/lib/emulator/auth";
import type * as DisputeStoreModule from "@/lib/dispute-store";
import type * as HandlersModule from "@/lib/emulator/handlers";
import type * as SyncStoreModule from "@/lib/sync-store";
import type * as WebhookStoreModule from "@/lib/webhook-store";
import type { EmulatorResponse } from "@/lib/emulator/wire";
import { FORWARD_BLOCK_REASONS } from "@/lib/webhook-policy";
import type { Dispute, Order } from "@/types";

tempDataDir("reads", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});
let handlers: typeof HandlersModule;
let store: typeof SyncStoreModule;
let disputes: typeof DisputeStoreModule;
let webhooks: typeof WebhookStoreModule;
let token: string;

beforeAll(async () => {
  handlers = await import("@/lib/emulator/handlers");
  store = await import("@/lib/sync-store");
  disputes = await import("@/lib/dispute-store");
  webhooks = await import("@/lib/webhook-store");
  const auth: typeof AuthModule = await import("@/lib/emulator/auth");
  token = auth.issueToken().accessToken;
});

function call(
  method: string,
  segments: string[],
  payload: Record<string, unknown> = {},
  query = new URLSearchParams(),
): Promise<EmulatorResponse> {
  return handlers.handleEmulatorRequest(method, segments, payload, query, {
    headers: new Headers({ authorization: `Bearer ${token}` }),
  });
}

function body(res: EmulatorResponse): Record<string, unknown> {
  return (res.body ?? {}) as Record<string, unknown>;
}

function links(res: EmulatorResponse): Array<{ rel: string; href: string }> {
  return (body(res).links ?? []) as Array<{ rel: string; href: string }>;
}

/** A stored order in whatever state the case needs. */
async function order(id: string, overrides: Partial<Order> = {}) {
  const row: Order = {
    kind: "order",
    id,
    status: "COMPLETED",
    amount: 40,
    currency: "USD",
    customer: "buyer@example.com",
    createdAt: "2026-05-01T09:00:00.000Z",
    intent: "CAPTURE",
    ...overrides,
  };
  await store.insertPayment(row, "emulator");
  return row;
}

async function dispute(overrides: Partial<Dispute> = {}) {
  const row: Dispute = {
    id: `PP-D-${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
    transactionId: "CAP-READ01",
    orderId: "ORD-READ01",
    reason: "OTHER",
    status: "WAITING_FOR_SELLER_RESPONSE",
    lifeCycleStage: "INQUIRY",
    amount: 10,
    currency: "USD",
    customer: "buyer@example.com",
    createdAt: "2026-05-01T09:00:00.000Z",
    updatedAt: "2026-05-01T09:00:00.000Z",
    ...overrides,
  };
  await disputes.insertDispute(row);
  return row;
}

// ─── Payments v2 reads ───────────────────────────────────────────────────────

describe("GET /v2/payments/captures/{id}", () => {
  it("returns the capture the capture response linked to", async () => {
    await order("ORD-RDCAP1");
    const res = await call("GET", ["v2", "payments", "captures", "CAP-RDCAP1"]);
    expect(res.status).toBe(200);
    expect(body(res).id).toBe("CAP-RDCAP1");
    expect(body(res).status).toBe("COMPLETED");
    expect(body(res).supplementary_data).toEqual({
      related_ids: { order_id: "ORD-RDCAP1" },
    });
  });

  it("404s a bare order id and an order that was never captured", async () => {
    await order("ORD-RDCAP2", { status: "APPROVED" });
    expect(
      (await call("GET", ["v2", "payments", "captures", "ORD-RDCAP2"])).status,
    ).toBe(404);
    expect(
      (await call("GET", ["v2", "payments", "captures", "CAP-RDCAP2"])).status,
    ).toBe(404);
    const ghost = await call("GET", [
      "v2",
      "payments",
      "captures",
      "CAP-GHOST1",
    ]);
    expect(ghost.status).toBe(404);
    // Sandbox's Payments v2 404 link carries neither `method` nor `encType`
    // on any of the family's routes (#732, credentialed), where Orders v2's
    // and every v1 family's carry `method`.
    expect(links(ghost)).toStrictEqual([
      { href: expect.any(String), rel: "information_link" },
    ]);
  });
});

describe("GET /v2/payments/authorizations/{id}", () => {
  it("returns the authorization, closed or open", async () => {
    await order("ORD-RDAUT1", { status: "AUTHORIZED", intent: "AUTHORIZE" });
    const open = await call("GET", [
      "v2",
      "payments",
      "authorizations",
      "AUTH-RDAUT1",
    ]);
    expect(open.status).toBe(200);
    expect(body(open).status).toBe("CREATED");
    expect(links(open).map((l) => l.rel)).toEqual([
      "self",
      "capture",
      "void",
      "up",
    ]);

    await order("ORD-RDAUT2", { status: "VOIDED", intent: "AUTHORIZE" });
    const voided = await call("GET", [
      "v2",
      "payments",
      "authorizations",
      "AUTH-RDAUT2",
    ]);
    expect(body(voided).status).toBe("VOIDED");
    // Closed, and still offering both calls, as sandbox's read does (#917).
    expect(links(voided).map((l) => l.rel)).toEqual([
      "self",
      "capture",
      "void",
      "up",
    ]);
  });

  it("404s an order with no authorization behind it", async () => {
    await order("ORD-RDAUT3", { status: "COMPLETED", intent: "CAPTURE" });
    expect(
      (await call("GET", ["v2", "payments", "authorizations", "AUTH-RDAUT3"]))
        .status,
    ).toBe(404);
    expect(
      (await call("GET", ["v2", "payments", "authorizations", "ORD-RDAUT3"]))
        .status,
    ).toBe(404);
  });
});

describe("GET /v2/payments/refunds/{id}", () => {
  it("answers for a refund the capture's running total reached", async () => {
    await order("ORD-RDREF1", {
      amount: 40,
      status: "PARTIALLY_REFUNDED",
      refundedAmount: 25,
    });

    const res = await call("GET", [
      "v2",
      "payments",
      "refunds",
      "REF-RDREF1-0-2500",
    ]);
    expect(res.status).toBe(200);
    expect(body(res).status).toBe("COMPLETED");
    expect(body(res).amount).toEqual({ currency_code: "USD", value: "25.00" });
    expect(links(res).map((l) => l.rel)).toEqual(["self", "up"]);
  });

  it("404s a window the capture never reached, and a malformed id", async () => {
    await order("ORD-RDREF2", { amount: 40, status: "COMPLETED" });
    expect(
      (await call("GET", ["v2", "payments", "refunds", "REF-RDREF2-0-1000"]))
        .status,
    ).toBe(404);
    expect(
      (await call("GET", ["v2", "payments", "refunds", "REF-NONSENSE"])).status,
    ).toBe(404);
  });
});

// ─── Plan and product reads ──────────────────────────────────────────────────

describe("GET /v1/billing/plans/{id} and /v1/catalogs/products/{id}", () => {
  it("answer the self links the create responses carried", async () => {
    const product = await call("POST", ["v1", "catalogs", "products"], {
      type: "SERVICE",
      id: "PROD-READ-ONE",
      name: "Read me",
    });
    const productId = String(body(product).id);

    const plan = await call("POST", ["v1", "billing", "plans"], {
      id: "P-OFFLINE-READ-ONE",
      product_id: productId,
      name: "Readable",
      payment_preferences: {},
      billing_cycles: [
        {
          sequence: 1,
          tenure_type: "REGULAR",
          frequency: { interval_unit: "MONTH", interval_count: 1 },
          pricing_scheme: {
            fixed_price: { value: "9.00", currency_code: "USD" },
          },
        },
      ],
    });
    const planId = String(body(plan).id);

    const readPlan = await call("GET", ["v1", "billing", "plans", planId]);
    expect(readPlan.status).toBe(200);
    expect(body(readPlan).id).toBe(planId);
    expect(body(readPlan).status).toBe("ACTIVE");

    const readProduct = await call("GET", [
      "v1",
      "catalogs",
      "products",
      productId,
    ]);
    expect(readProduct.status).toBe(200);
    expect(body(readProduct).name).toBe("Read me");

    // The list route still answers, and did not swallow the by-id read.
    expect((await call("GET", ["v1", "billing", "plans"])).status).toBe(200);
  });

  it("404 ids they never issued", async () => {
    expect(
      (await call("GET", ["v1", "billing", "plans", "P-GHOST"])).status,
    ).toBe(404);
    const product = await call("GET", [
      "v1",
      "catalogs",
      "products",
      "PROD-GHOST",
    ]);
    expect(product.status).toBe(404);
    expect(links(product)).toMatchObject([
      { rel: "information_link", method: "GET" },
    ]);
  });
});

// ─── Dispute list filters ────────────────────────────────────────────────────

describe("GET /v1/customer/disputes", () => {
  it("filters by dispute_state, transaction and update window", async () => {
    const open = await dispute({
      transactionId: "CAP-FILTER1",
      updatedAt: "2026-05-10T09:00:00.000Z",
    });
    const resolved = await dispute({
      transactionId: "CAP-FILTER2",
      status: "RESOLVED",
      lifeCycleStage: "CHARGEBACK",
      outcome: "RESOLVED_SELLER_FAVOUR",
      updatedAt: "2026-05-20T09:00:00.000Z",
    });

    const ids = async (query: Record<string, string>) => {
      const res = await call(
        "GET",
        ["v1", "customer", "disputes"],
        {},
        new URLSearchParams(query),
      );
      expect(res.status).toBe(200);
      return (body(res).items as Array<{ dispute_id: string }>).map(
        (d) => d.dispute_id,
      );
    };

    // dispute_state is the state PayPal derives from the status.
    expect(await ids({ dispute_state: "RESOLVED" })).toEqual([resolved.id]);
    expect(await ids({ dispute_state: "REQUIRED_ACTION" })).toEqual([open.id]);
    expect(await ids({ disputed_transaction_id: "CAP-FILTER1" })).toEqual([
      open.id,
    ]);
    expect(
      await ids({ update_time_after: "2026-05-15T00:00:00.000Z" }),
    ).toEqual([resolved.id]);
    expect(
      await ids({ update_time_before: "2026-05-15T00:00:00.000Z" }),
    ).toEqual([open.id]);
    // An unfiltered list carries both, plus the list's own self link.
    expect((await ids({})).length).toBe(2);
    expect(await ids({ page_size: "1" })).toHaveLength(1);
  });
});

// ─── Webhook event reads ─────────────────────────────────────────────────────

describe("GET /v1/notifications/webhooks-events/{id}", () => {
  it("returns the delivery exactly as it was signed, and 202s a resend", async () => {
    // Fire an event through the emulator's own path: no PAYPAL_EMULATOR_FORWARD_URL,
    // so it is recorded rather than delivered.
    const events = await import("@/lib/emulator/events");
    const envelope = events.buildWebhookEnvelope("PAYMENT.CAPTURE.COMPLETED", {
      id: "ORD-RDEVT1",
      type: "order",
      amount: 12,
      currency: "USD",
    });
    const rawBody = JSON.stringify(envelope);
    await webhooks.addEvent({
      id: envelope.id,
      type: envelope.event_type,
      receivedAt: envelope.create_time,
      headers: events.buildWebhookHeaders(
        envelope.id,
        envelope.create_time,
        rawBody,
      ),
      rawBody,
      forwarded: false,
      attempts: [],
      verification: "paypal-emulator-signed",
      origin: "local",
      processed: true,
    });

    const res = await call("GET", [
      "v1",
      "notifications",
      "webhooks-events",
      envelope.id,
    ]);
    expect(res.status).toBe(200);
    expect(body(res)).toEqual(envelope);

    // Resend is accepted (202) even with nowhere to deliver — the delivery is
    // asynchronous and best-effort, exactly like the emitted webhooks.
    const resend = await call("POST", [
      "v1",
      "notifications",
      "webhooks-events",
      envelope.id,
      "resend",
    ]);
    expect(resend.status).toBe(202);
    expect(resend.body).toBeNull();
  });

  it("404s an event it never recorded", async () => {
    expect(
      (
        await call("GET", [
          "v1",
          "notifications",
          "webhooks-events",
          "WH-MOCK-GHOST",
        ])
      ).status,
    ).toBe(404);
    expect(
      (
        await call("POST", [
          "v1",
          "notifications",
          "webhooks-events",
          "WH-MOCK-GHOST",
          "resend",
        ])
      ).status,
    ).toBe(404);
  });

  it("answers a JSON error for a delivery whose stored body is not JSON", async () => {
    // What the ingest route stores for a malformed delivery: the bytes
    // verbatim, so they stay inspectable. Reading one back used to throw out
    // of the emulator route as Next's HTML error page (#180).
    await webhooks.addEvent({
      id: "WH-MOCK-MALFORMED",
      type: "UNKNOWN",
      receivedAt: "2026-05-01T09:00:00.000Z",
      headers: { "paypal-transmission-id": "WH-MOCK-MALFORMED" },
      rawBody: "not json",
      forwarded: false,
      attempts: [],
      verification: "unverified",
      origin: "tunnel",
      processed: false,
    });

    const res = await call("GET", [
      "v1",
      "notifications",
      "webhooks-events",
      "WH-MOCK-MALFORMED",
    ]);
    // A server fault, PayPal-shaped: the request was fine, the stored
    // resource cannot be serialised as an envelope.
    expect(res.status).toBe(500);
    expect(body(res).name).toBe("INTERNAL_SERVER_ERROR");
    expect(body(res).debug_id).toMatch(/^mock-/);
    // Says which row, so the malformed body can be found in PayPal Emulator's feed.
    expect(String(body(res).message)).toContain("WH-MOCK-MALFORMED");
    expect(String(body(res).message)).toContain("not JSON");
  });

  /**
   * A stored delivery in the shape the case needs. The body is a real
   * envelope, so a 200 from the GET is an envelope and a resend that went
   * through would have something to sign.
   */
  async function storedDelivery(
    id: string,
    facts: Pick<
      WebhookStoreModule.ReceivedEvent,
      "verification" | "origin" | "faultCase"
    >,
  ) {
    const rawBody = JSON.stringify({
      id,
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource: { id: "CAP-FAULT", amount: { value: "125.00" } },
    });
    await webhooks.addEvent({
      id,
      type: "PAYMENT.CAPTURE.COMPLETED",
      receivedAt: "2026-05-01T09:00:00.000Z",
      headers: { "paypal-transmission-id": id },
      rawBody,
      forwarded: false,
      attempts: [],
      processed: false,
      ...facts,
    });
    return rawBody;
  }

  // Both forged tests are events PayPal never sent, whatever their bytes.
  it.each([
    ["tampered body", "WH-MOCK-TAMPERED", "tampered-body"],
    ["invalid signature", "WH-MOCK-BADSIG", "invalid-signature"],
  ] as const)(
    "404s the %s test, which PayPal never sent",
    async (label, id, faultCase) => {
      await storedDelivery(id, {
        verification: "failed",
        origin: "local",
        faultCase,
      });
      const res = await call("GET", [
        "v1",
        "notifications",
        "webhooks-events",
        id,
      ]);
      expect(res.status).toBe(404);
      expect(String(body(res).message)).toContain(`${label} test`);
    },
  );

  it("still serves a stale timestamp test, which is validly signed", async () => {
    const rawBody = await storedDelivery("WH-MOCK-STALE", {
      verification: "paypal-emulator-signed",
      origin: "local",
      faultCase: "stale-timestamp",
    });
    const res = await call("GET", [
      "v1",
      "notifications",
      "webhooks-events",
      "WH-MOCK-STALE",
    ]);
    expect(res.status).toBe(200);
    expect(body(res)).toEqual(JSON.parse(rawBody));
  });

  // The resend signs the stored body again, validly, so it must refuse what
  // the drawer's Retry forward refuses, with the same reason. These are two of
  // the four refusals forwardBlockReason can return, enough to show the
  // handler refuses with the policy's reason; the branches themselves are
  // pinned in webhook-policy.test.ts.
  it.each([
    [
      "an invalid signature test",
      "WH-MOCK-RS-BADSIG",
      {
        verification: "failed",
        origin: "local",
        faultCase: "invalid-signature",
      },
      "signature-failed",
    ],
    [
      "an unverified delivery off the tunnel",
      "WH-MOCK-RS-UNVERIFIED",
      { verification: "unverified", origin: "tunnel", faultCase: null },
      "unverified-tunnel",
    ],
  ] as const)("refuses to resend %s", async (_name, id, facts, reason) => {
    await storedDelivery(id, facts);
    const res = await call("POST", [
      "v1",
      "notifications",
      "webhooks-events",
      id,
      "resend",
    ]);
    expect(res.status).toBe(403);
    expect(body(res).name).toBe("PAYPAL_EMULATOR_FORWARD_BLOCKED");
    expect(body(res).message).toBe(FORWARD_BLOCK_REASONS[reason]);
  });

  it("resends a stale timestamp test, which is validly signed", async () => {
    await storedDelivery("WH-MOCK-RS-STALE", {
      verification: "paypal-emulator-signed",
      origin: "local",
      faultCase: "stale-timestamp",
    });
    const res = await call("POST", [
      "v1",
      "notifications",
      "webhooks-events",
      "WH-MOCK-RS-STALE",
      "resend",
    ]);
    expect(res.status).toBe(202);
  });
});
