/**
 * Payment and customer timelines look their deliveries up by id (#841).
 *
 * They used to pick them out of the newest 200 stored deliveries, so once a
 * profile held more than 200 an older payment's or customer's webhooks
 * vanished from its timeline while still sitting in `webhook_events`, and the
 * developer read the gap as "PayPal never sent it". The boundaries here are
 * the ones that bug lived on: more than 200 newer deliveries about other
 * resources, a subscription sale that names its subscription only through
 * `related_subscription_id`, seeded sample rows after a sandbox sync, which
 * must neither appear nor take a real delivery's place, and the lookup's own
 * bound, past which a customer timeline has to count what it cut rather than
 * reintroduce the silent gap.
 *
 * Sandbox mode on a real SQLite file: a stored credential profile with the
 * data source set to `real` reads `sandbox.<id>.db`, which is where
 * deliveries accumulate.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { MOCK_EVENT_ID_PREFIX } from "@/lib/sample-ids";
import type { ReceivedEvent } from "@/lib/webhook-store";
import type { Order, Subscriber } from "@/types";

tempDataDir("timeline-webhook-lookup", {
  environment: null,
  credentials: true,
  noForwardUrl: true,
});

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// Deferred so tempDataDir() has pointed PAYPAL_EMULATOR_DATA_DIR at the throwaway
// directory before these modules first read it.
const {
  getCustomer,
  getCustomerTimeline,
  getPaymentWithTimeline,
  listPaymentsWithTimelinePage,
} = await import("@/lib/paypal");
const { addEvents, getEventSummariesForResources } =
  await import("@/lib/webhook-store");
const { replacePayments, setSyncMeta, upsertSubscribers } =
  await import("@/lib/sync-store");
const { setDataSource } = await import("@/lib/state-store");
const { isOffline } = await import("@/lib/env");
const { simulatedBillingDays } = await import("@/lib/emulator/sales");

/**
 * One stored delivery. The ids a lookup matches on are read out of the body
 * at insert time (lib/event-mapping), so the body carries them where PayPal
 * puts them rather than the columns being written by hand.
 */
function delivery(
  id: string,
  type: string,
  receivedAt: string,
  resource: Record<string, unknown>,
): ReceivedEvent {
  return {
    id,
    type,
    receivedAt,
    headers: { "paypal-transmission-id": id },
    rawBody: JSON.stringify({ id: `EVT-${id}`, event_type: type, resource }),
    forwarded: true,
    attempts: [
      {
        timestamp: receivedAt,
        targetUrl: "http://127.0.0.1:4000/webhooks",
        status: 200,
        latencyMs: 30,
      },
    ],
    verification: "verified",
    origin: "tunnel",
  };
}

function ids(result: { events: readonly { id: string }[] }): string[] {
  return result.events.map((row) => row.id);
}

beforeAll(async () => {
  await setDataSource("real");
  // The precondition every case relies on: this is PayPal's sandbox, not the
  // emulator, so sample deliveries are hidden once a sync has happened.
  expect(await isOffline()).toBe(false);
});

describe("getEventSummariesForResources", () => {
  beforeAll(async () => {
    await addEvents([
      delivery(
        "WH-ONE-RESOURCE",
        "CHECKOUT.ORDER.APPROVED",
        "2026-04-01T10:00:00.000Z",
        {
          id: "ORD-ONE",
        },
      ),
      delivery(
        "WH-ONE-RELATED",
        "PAYMENT.CAPTURE.COMPLETED",
        "2026-04-01T10:05:00.000Z",
        {
          id: "CAP-ONE",
          supplementary_data: { related_ids: { order_id: "ORD-ONE" } },
        },
      ),
      delivery(
        "WH-SUB-SALE",
        "PAYMENT.SALE.COMPLETED",
        "2026-04-02T10:00:00.000Z",
        {
          id: "SALE-SUB",
          billing_agreement_id: "I-SUB",
        },
      ),
      delivery(
        "WH-MANY-A",
        "CHECKOUT.ORDER.APPROVED",
        "2026-04-03T10:00:00.000Z",
        {
          id: "ORD-MANY-A",
        },
      ),
      delivery(
        "WH-MANY-B",
        "CHECKOUT.ORDER.APPROVED",
        "2026-04-03T11:00:00.000Z",
        {
          id: "ORD-MANY-B",
        },
      ),
      delivery(
        "WH-MANY-C",
        "BILLING.SUBSCRIPTION.ACTIVATED",
        "2026-04-03T12:00:00.000Z",
        {
          id: "I-MANY-C",
        },
      ),
      delivery(
        "WH-UNNAMED",
        "CHECKOUT.ORDER.APPROVED",
        "2026-04-03T13:00:00.000Z",
        {
          id: "ORD-NOT-ASKED-FOR",
        },
      ),
      // A real delivery and a NEWER sample naming the same order: the pair
      // that shows where the sample exclusion sits relative to the LIMIT.
      delivery(
        "WH-REAL-OLDER",
        "CHECKOUT.ORDER.APPROVED",
        "2026-04-04T10:00:00.000Z",
        {
          id: "ORD-SAMPLED",
        },
      ),
      delivery(
        `${MOCK_EVENT_ID_PREFIX}841`,
        "CHECKOUT.ORDER.APPROVED",
        "2026-04-04T11:00:00.000Z",
        {
          id: "ORD-SAMPLED",
        },
      ),
    ]);
  });

  it("empty id list: answers nothing rather than every delivery", async () => {
    expect(
      await getEventSummariesForResources([], {
        limit: 10,
        excludeMockSeeds: false,
      }),
    ).toEqual({ events: [], total: 0 });
  });

  it("one id: finds the delivery about it and the capture that names it as its order, newest first", async () => {
    const rows = await getEventSummariesForResources(["ORD-ONE"], {
      limit: 10,
      excludeMockSeeds: false,
    });

    expect(ids(rows)).toEqual(["WH-ONE-RELATED", "WH-ONE-RESOURCE"]);
  });

  it("one id: finds a sale that names its subscription only in related_subscription_id", async () => {
    const rows = await getEventSummariesForResources(["I-SUB"], {
      limit: 10,
      excludeMockSeeds: false,
    });

    expect(ids(rows)).toEqual(["WH-SUB-SALE"]);
    expect(rows.events[0]?.resourceId).toBe("SALE-SUB");
  });

  it("many ids: returns every delivery naming any of them and none naming another id", async () => {
    const rows = await getEventSummariesForResources(
      ["ORD-MANY-A", "ORD-MANY-B", "I-MANY-C", "ORD-NEVER-DELIVERED"],
      { limit: 10, excludeMockSeeds: false },
    );

    expect(ids(rows)).toEqual(["WH-MANY-C", "WH-MANY-B", "WH-MANY-A"]);
    expect(rows.total).toBe(3);
  });

  it("limit: caps the rows at the newest ones and still counts every match", async () => {
    const rows = await getEventSummariesForResources(
      ["ORD-MANY-A", "ORD-MANY-B", "I-MANY-C"],
      { limit: 2, excludeMockSeeds: false },
    );

    expect(ids(rows)).toEqual(["WH-MANY-C", "WH-MANY-B"]);
    expect(rows.total).toBe(3);
  });

  it("limit: exactly as many matches as the limit counts no more than there are", async () => {
    const rows = await getEventSummariesForResources(
      ["ORD-MANY-A", "ORD-MANY-B", "I-MANY-C"],
      { limit: 3, excludeMockSeeds: false },
    );

    expect(ids(rows)).toEqual(["WH-MANY-C", "WH-MANY-B", "WH-MANY-A"]);
    expect(rows.total).toBe(3);
  });

  it("sample exclusion: a newer sample row never takes a real row's slot under the limit", async () => {
    const rows = await getEventSummariesForResources(["ORD-SAMPLED"], {
      limit: 1,
      excludeMockSeeds: true,
    });

    expect(ids(rows)).toEqual(["WH-REAL-OLDER"]);
    // Counted under the same exclusion: the sample is not a match it hid.
    expect(rows.total).toBe(1);
  });

  it("sample exclusion off: the sample rows stay, as they do on the emulator", async () => {
    const rows = await getEventSummariesForResources(["ORD-SAMPLED"], {
      limit: 10,
      excludeMockSeeds: false,
    });

    expect(ids(rows)).toEqual([`${MOCK_EVENT_ID_PREFIX}841`, "WH-REAL-OLDER"]);
  });
});

describe("timelines with more than 200 newer deliveries stored", () => {
  const EMAIL = "older.buyer@example.com";
  const ORDER_ID = "ORD-OLDER";
  const SUBSCRIPTION_ID = "I-OLDER";
  /** More than the 200-row window the timelines used to read from. */
  const NEWER_OTHER_DELIVERIES = 201;
  const SAMPLE_TYPE = "PAYMENT.CAPTURE.DENIED";

  beforeAll(async () => {
    const order: Order = {
      kind: "order",
      id: ORDER_ID,
      status: "COMPLETED",
      intent: "CAPTURE",
      amount: 40,
      currency: "USD",
      customer: EMAIL,
      createdAt: "2026-01-01T09:00:00.000Z",
    };
    await replacePayments([order], "proxy", ["proxy"]);
    const subscriber: Subscriber = {
      id: SUBSCRIPTION_ID,
      planId: "P-OLDER",
      planName: "Older plan",
      email: EMAIL,
      status: "ACTIVE",
      nextBillingDate: "2026-03-01T00:00:00.000Z",
      price: { amount: 9, currency: "USD" },
      createdAt: "2026-01-01T09:30:00.000Z",
    };
    await upsertSubscribers([subscriber]);

    await addEvents([
      delivery(
        "WH-OLDER-APPROVED",
        "CHECKOUT.ORDER.APPROVED",
        "2026-01-01T09:02:00.000Z",
        {
          id: ORDER_ID,
        },
      ),
      delivery(
        "WH-OLDER-CAPTURED",
        "PAYMENT.CAPTURE.COMPLETED",
        "2026-01-01T09:05:00.000Z",
        {
          id: "CAP-OLDER",
          supplementary_data: { related_ids: { order_id: ORDER_ID } },
        },
      ),
      delivery(
        "WH-OLDER-SALE",
        "PAYMENT.SALE.COMPLETED",
        "2026-02-01T09:00:00.000Z",
        {
          id: "SALE-OLDER",
          billing_agreement_id: SUBSCRIPTION_ID,
        },
      ),
      // Every one of these is newer than the customer's own deliveries, so
      // the newest-200 window held none of the customer's.
      ...Array.from({ length: NEWER_OTHER_DELIVERIES }, (_, i) =>
        delivery(
          `WH-OTHER-${i}`,
          "CHECKOUT.ORDER.APPROVED",
          new Date(Date.UTC(2026, 5, 1, 0, i)).toISOString(),
          { id: `ORD-OTHER-${i}` },
        ),
      ),
      // Seeded samples naming this customer's order and subscription, newest
      // of all: after a sandbox sync they must not reach either timeline.
      delivery(
        `${MOCK_EVENT_ID_PREFIX}841-ORDER`,
        SAMPLE_TYPE,
        "2026-07-01T00:00:00.000Z",
        {
          id: ORDER_ID,
        },
      ),
      delivery(
        `${MOCK_EVENT_ID_PREFIX}841-SALE`,
        "PAYMENT.SALE.COMPLETED",
        "2026-07-01T00:01:00.000Z",
        {
          id: "SALE-SAMPLE",
          billing_agreement_id: SUBSCRIPTION_ID,
        },
      ),
    ]);
    await setSyncMeta("transactions", 1);
  });

  async function webhookDetails(): Promise<string[]> {
    const payment = await getPaymentWithTimeline(ORDER_ID);
    if (!payment) throw new Error(`nothing stored under ${ORDER_ID}`);
    return payment.timeline
      .filter((entry) => entry.type === "webhook")
      .map((entry) => entry.detail ?? "");
  }

  async function customerWebhookIds(): Promise<string[]> {
    const customer = await getCustomer(EMAIL);
    if (!customer) throw new Error(`no customer stored under ${EMAIL}`);
    const timeline = await getCustomerTimeline(customer);
    return timeline.events
      .filter((entry) => entry.kind === "webhook")
      .map((entry) => entry.id);
  }

  it("happy path: a payment with two deliveries shows both on its timeline, oldest first", async () => {
    expect(await webhookDetails()).toEqual([
      "CHECKOUT.ORDER.APPROVED → DELIVERED (30ms)",
      "PAYMENT.CAPTURE.COMPLETED → DELIVERED (30ms)",
    ]);
  });

  it("happy path: each webhook entry links to its own delivery, on the payment page and in its list row (#1261)", async () => {
    const payment = await getPaymentWithTimeline(ORDER_ID);
    const page = await listPaymentsWithTimelinePage(1, 10, { q: ORDER_ID });
    const expected = [
      "/dashboard/webhooks?event=WH-OLDER-APPROVED",
      "/dashboard/webhooks?event=WH-OLDER-CAPTURED",
    ];

    for (const timeline of [payment?.timeline, page.payments[0]?.timeline]) {
      expect(
        timeline?.filter((e) => e.type === "webhook").map((e) => e.href),
      ).toEqual(expected);
    }
  });

  it("boundary: no entry other than a webhook delivery is a link", async () => {
    const payment = await getPaymentWithTimeline(ORDER_ID);
    const others = payment?.timeline.filter((e) => e.type !== "webhook") ?? [];

    // Order created and the capture, at least: an empty list proves nothing.
    expect(others.length).toBeGreaterThan(0);
    expect(others.filter((e) => e.href !== undefined)).toEqual([]);
  });

  it("boundary: 201 newer deliveries for other resources do not push the payment's out of its list row timeline either", async () => {
    const page = await listPaymentsWithTimelinePage(1, 10, { q: ORDER_ID });

    expect(page.payments).toHaveLength(1);
    expect(
      page.payments[0]?.timeline.filter((entry) => entry.type === "webhook"),
    ).toHaveLength(2);
  });

  it("boundary: 201 newer deliveries for other resources do not push the customer's out of its timeline", async () => {
    expect(await customerWebhookIds()).toEqual(
      expect.arrayContaining([
        "webhook-WH-OLDER-APPROVED",
        "webhook-WH-OLDER-CAPTURED",
      ]),
    );
  });

  it("boundary: a sale naming the subscription only through related_subscription_id is on the customer timeline", async () => {
    expect(await customerWebhookIds()).toContain("webhook-WH-OLDER-SALE");
  });

  it("boundary: after a sandbox sync no sample delivery reaches either timeline", async () => {
    expect(
      (await webhookDetails()).filter((detail) => detail.includes(SAMPLE_TYPE)),
    ).toEqual([]);
    expect(
      (await customerWebhookIds()).filter((id) =>
        id.startsWith(`webhook-${MOCK_EVENT_ID_PREFIX}`),
      ),
    ).toEqual([]);
    // Exactly the customer's three real deliveries, so no sample took a
    // place one of them should have had.
    expect((await customerWebhookIds()).sort()).toEqual([
      "webhook-WH-OLDER-APPROVED",
      "webhook-WH-OLDER-CAPTURED",
      "webhook-WH-OLDER-SALE",
    ]);
  });

  it("boundary: well under the delivery bound the customer timeline reads every delivery it counts", async () => {
    const customer = await getCustomer(EMAIL);
    if (!customer) throw new Error(`no customer stored under ${EMAIL}`);

    expect((await getCustomerTimeline(customer)).deliveries).toEqual({
      read: 3,
      total: 3,
    });
  });
});

describe("a customer past the timeline's delivery bound", () => {
  const EMAIL = "busy.subscriber@example.com";
  const SUBSCRIPTION_ID = "I-BUSY";
  /** One past TIMELINE_DELIVERY_LIMIT in lib/paypal.ts. */
  const SALES = 501;

  beforeAll(async () => {
    const subscriber: Subscriber = {
      id: SUBSCRIPTION_ID,
      planId: "P-BUSY",
      planName: "Busy plan",
      email: EMAIL,
      status: "ACTIVE",
      nextBillingDate: "2026-09-01T00:00:00.000Z",
      price: { amount: 5, currency: "USD" },
      createdAt: "2025-01-01T00:00:00.000Z",
    };
    await upsertSubscribers([subscriber]);
    await addEvents(
      Array.from({ length: SALES }, (_, i) =>
        delivery(
          `WH-BUSY-SALE-${String(i).padStart(3, "0")}`,
          "PAYMENT.SALE.COMPLETED",
          new Date(Date.UTC(2025, 0, 2, 0, i)).toISOString(),
          { id: `SALE-BUSY-${i}`, billing_agreement_id: SUBSCRIPTION_ID },
        ),
      ),
    );
  });

  it("boundary: one delivery past the bound is cut from the oldest end and counted, so the page can say so", async () => {
    const customer = await getCustomer(EMAIL);
    if (!customer) throw new Error(`no customer stored under ${EMAIL}`);

    const timeline = await getCustomerTimeline(customer);
    const shown = timeline.events
      .filter((entry) => entry.kind === "webhook")
      .map((entry) => entry.id);

    expect(timeline.deliveries).toEqual({ read: 500, total: SALES });
    expect(shown).toHaveLength(500);
    expect(shown).toContain("webhook-WH-BUSY-SALE-500");
    expect(shown).not.toContain("webhook-WH-BUSY-SALE-000");
  });
});

describe("a subscription sale dated another day than its delivery (#1182)", () => {
  const EMAIL = "advanced.subscriber@example.com";
  const SUBSCRIPTION_ID = "I-ADVANCED";

  beforeAll(async () => {
    const subscriber: Subscriber = {
      id: SUBSCRIPTION_ID,
      planId: "P-ADVANCED",
      planName: "Advanced plan",
      email: EMAIL,
      status: "ACTIVE",
      nextBillingDate: "2027-03-01",
      price: { amount: 10, currency: "USD" },
      createdAt: "2026-05-01T00:00:00.000Z",
    };
    await upsertSubscribers([subscriber]);
    await addEvents([
      // Billed for a later cycle than the day it was delivered: what Advance
      // to date… writes.
      delivery(
        "WH-ADV-FUTURE",
        "PAYMENT.SALE.COMPLETED",
        "2026-05-02T10:00:00.000Z",
        {
          id: "SALE-ADV-FUTURE",
          billing_agreement_id: SUBSCRIPTION_ID,
          create_time: "2027-02-01T00:00:00.000Z",
        },
      ),
      // Billed and delivered the same day: nothing extra to say.
      delivery(
        "WH-ADV-SAMEDAY",
        "PAYMENT.SALE.COMPLETED",
        "2026-05-02T11:00:00.000Z",
        {
          id: "SALE-ADV-SAMEDAY",
          billing_agreement_id: SUBSCRIPTION_ID,
          create_time: "2026-05-02T09:00:00.000Z",
        },
      ),
      // A body with no create_time is dated by its delivery, as the ledger
      // reads it.
      delivery(
        "WH-ADV-UNDATED",
        "PAYMENT.SALE.COMPLETED",
        "2026-05-02T12:00:00.000Z",
        { id: "SALE-ADV-UNDATED", billing_agreement_id: SUBSCRIPTION_ID },
      ),
      // One undated sale delivered twice, on different days: the ledger
      // keeps the first delivery, so its date is the first one's.
      delivery(
        "WH-ADV-REDO-FIRST",
        "PAYMENT.SALE.COMPLETED",
        "2026-05-03T12:00:00.000Z",
        { id: "SALE-ADV-REDO", billing_agreement_id: SUBSCRIPTION_ID },
      ),
      delivery(
        "WH-ADV-REDO-AGAIN",
        "PAYMENT.SALE.COMPLETED",
        "2026-05-04T12:00:00.000Z",
        { id: "SALE-ADV-REDO", billing_agreement_id: SUBSCRIPTION_ID },
      ),
    ]);
  });

  async function webhookDetails(): Promise<Record<string, string>> {
    const customer = await getCustomer(EMAIL);
    if (!customer) throw new Error(`no customer stored under ${EMAIL}`);
    const timeline = await getCustomerTimeline(customer);
    return Object.fromEntries(
      timeline.events
        .filter((entry) => entry.kind === "webhook")
        .map((entry) => [entry.id, entry.detail ?? ""]),
    );
  }

  it("happy path: the sale entry names the day it billed", async () => {
    expect((await webhookDetails())["webhook-WH-ADV-FUTURE"]).toBe(
      "Delivered · 30ms · Billed 2027-02-01",
    );
  });

  it("boundary: a sale billed the day it was delivered, or with no date of its own, says nothing more", async () => {
    const details = await webhookDetails();
    expect(details["webhook-WH-ADV-SAMEDAY"]).toBe("Delivered · 30ms");
    expect(details["webhook-WH-ADV-UNDATED"]).toBe("Delivered · 30ms");
  });

  it("boundary: a redelivered sale is dated by its first delivery, as GET …/transactions dates it", async () => {
    const details = await webhookDetails();
    expect(details["webhook-WH-ADV-REDO-FIRST"]).toBe("Delivered · 30ms");
    expect(details["webhook-WH-ADV-REDO-AGAIN"]).toBe(
      "Delivered · 30ms · Billed 2026-05-03",
    );
  });

  it("boundary: against real PayPal no row reads as simulated, even with a sale dated after today", async () => {
    expect(await simulatedBillingDays([SUBSCRIPTION_ID], "2026-05-02")).toEqual(
      new Map(),
    );
  });
});
