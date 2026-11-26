/**
 * A delivery PayPal Emulator REFUSED to forward must never be presented as pending,
 * delivered, or as a handler failure — anywhere.
 *
 * The Webhooks page learned the BLOCKED state first; two other consumers kept
 * collapsing it. The customer timeline treated anything that wasn't
 * DELIVERED/FAILED as "Pending" with a neutral dot, and the sidebar activity
 * feed dropped it into the amber pending pile. Both said "still on its way"
 * about an event that had been rejected and will never be sent.
 *
 * Runs against a real SQLite file so the assertion covers the whole path:
 * stored row → toWebhookEvent → the presentation each consumer builds.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type { Customer, StoredPayment } from "@/types";
import type { ReceivedEvent } from "@/lib/webhook-store";

tempDataDir("blocked", { environment: "offline", credentials: false });
const ORDER_ID = "ORD-BLOCKED-1";
// "Now", because the activity feed shows only the six most recent items and
// the sample dataset it falls back to is dated relative to today.
const RECEIVED_AT = new Date().toISOString();
const EMAIL = "blocked.buyer@example.com";
/** A delivery id with every character a query value has to escape. */
const RESERVED_ID = "WH-TUNNEL/LINK 2?&#=";
const RESERVED_HREF =
  "/dashboard/webhooks?event=WH-TUNNEL%2FLINK%202%3F%26%23%3D";

const payment: StoredPayment = {
  source: "emulator",
  kind: "order",
  intent: "CAPTURE",
  id: ORDER_ID,
  status: "COMPLETED",
  amount: 42,
  currency: "USD",
  customer: EMAIL,
  createdAt: "2026-08-01T09:00:00.000Z",
};

const customer: Customer = {
  email: EMAIL,
  payments: [payment],
  subscriptions: [],
  spend: [{ currency: "USD", total: 42, completed: 1 }],
  firstSeen: "2026-08-01T09:00:00.000Z",
  totals: {
    payments: 1,
    completedPayments: 1,
    subscriptions: 0,
    activeSubscriptions: 0,
  },
};

/** A forged delivery for this customer's order: stored, never forwarded. */
function blockedDelivery(id: string): ReceivedEvent {
  return {
    id,
    type: "PAYMENT.CAPTURE.COMPLETED",
    receivedAt: RECEIVED_AT,
    headers: { "paypal-transmission-id": id },
    rawBody: JSON.stringify({
      id: `${id}-EVT`,
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource_type: "capture",
      resource: { id: ORDER_ID, status: "COMPLETED" },
    }),
    forwarded: false,
    attempts: [],
    verification: "failed",
    origin: "tunnel",
    forwardBlockReason: "signature-failed",
    processed: false,
  };
}

beforeAll(async () => {
  const { addEvent } = await import("@/lib/webhook-store");
  await addEvent(blockedDelivery("WH-TUNNEL-BLOCKED-1"));
  await addEvent(blockedDelivery(RESERVED_ID));
});

describe("a blocked delivery in the customer timeline", () => {
  it("is shown as blocked by PayPal Emulator, not as pending or delivered", async () => {
    const { getCustomerTimeline } = await import("@/lib/paypal");
    const { events: timeline } = await getCustomerTimeline(customer);

    const entry = timeline.find((e) => e.id === "webhook-WH-TUNNEL-BLOCKED-1");
    expect(entry).toBeDefined();
    expect(entry?.detail).toMatch(/blocked by paypal emulator/i);
    expect(entry?.detail).not.toMatch(/pending/i);
    expect(entry?.detail).not.toMatch(/delivered/i);
    // A distinct warning treatment, not the neutral "nothing happened" dot.
    expect(entry?.color).toBe("orange");
  });
});

describe("a blocked delivery in the activity feed", () => {
  it("gets the warning status and says it was blocked", async () => {
    const { getActivityItems } = await import("@/lib/activity");
    const items = await getActivityItems();

    const item = items.find((i) => i.id === "webhook-WH-TUNNEL-BLOCKED-1");
    expect(item).toBeDefined();
    // "pending" is the feed's still-on-its-way state — a refusal must not
    // borrow it, and it must not read as a handler failure either.
    expect(item?.status).toBe("blocked");
    expect(item?.kind).toBe("webhook");
    expect(item?.sub).toMatch(/blocked/i);
    expect(item?.title).toMatch(/refused to forward/i);
  });
});

describe("a delivery's entries link to it in the Webhooks drawer (#1261)", () => {
  it("happy path: the customer timeline links the delivery to ?event=<its id>", async () => {
    const { getCustomerTimeline } = await import("@/lib/paypal");
    const { events: timeline } = await getCustomerTimeline(customer);

    expect(
      timeline.find((e) => e.id === "webhook-WH-TUNNEL-BLOCKED-1")?.href,
    ).toBe("/dashboard/webhooks?event=WH-TUNNEL-BLOCKED-1");
  });

  it("boundary: an id with reserved characters is encoded in the customer timeline's link", async () => {
    const { getCustomerTimeline } = await import("@/lib/paypal");
    const { events: timeline } = await getCustomerTimeline(customer);
    const href = timeline.find((e) => e.id === `webhook-${RESERVED_ID}`)?.href;

    expect(href).toBe(RESERVED_HREF);
    // And the drawer reads back exactly the id it was given.
    expect(
      new URL(href ?? "", "http://localhost").searchParams.get("event"),
    ).toBe(RESERVED_ID);
  });

  it("happy path: the activity feed links the delivery to ?event=<its id>", async () => {
    const { getActivityItems } = await import("@/lib/activity");
    const items = await getActivityItems();

    expect(
      items.find((i) => i.id === "webhook-WH-TUNNEL-BLOCKED-1")?.href,
    ).toBe("/dashboard/webhooks?event=WH-TUNNEL-BLOCKED-1");
  });

  it("boundary: an id with reserved characters is encoded in the activity feed's link", async () => {
    const { getActivityItems } = await import("@/lib/activity");
    const items = await getActivityItems();

    expect(items.find((i) => i.id === `webhook-${RESERVED_ID}`)?.href).toBe(
      RESERVED_HREF,
    );
  });
});

describe("the underlying event", () => {
  it("maps to BLOCKED with its reason intact", async () => {
    const { listWebhookEvents } = await import("@/lib/paypal");
    const events = await listWebhookEvents();
    const event = events.find((e) => e.id === "WH-TUNNEL-BLOCKED-1");

    expect(event?.status).toBe("BLOCKED");
    expect(event?.blockReason).toBe("signature-failed");
    expect(event?.verification).toBe("failed");
    expect(event?.origin).toBe("tunnel");
    // Tracked, and explicitly not applied — not the "unknown" third state.
    expect(event?.processed).toBe(false);
  });
});
