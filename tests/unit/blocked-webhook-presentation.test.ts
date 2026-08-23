/**
 * A delivery Studio REFUSED to forward must never be presented as pending,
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
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { relative } from "node:path";
import { tmpdir } from "node:os";
import type { Customer, PaymentRecord } from "@/types";

const dir = mkdtempSync(`${tmpdir()}/studio-blocked-`);
process.env.STUDIO_DATA_DIR = relative(process.cwd(), dir);
process.env.PAYPAL_ENVIRONMENT = "offline";
delete process.env.PAYPAL_CLIENT_ID;
delete process.env.PAYPAL_CLIENT_SECRET;

const ORDER_ID = "ORD-BLOCKED-1";
// "Now", because the activity feed shows only the six most recent items and
// the sample dataset it falls back to is dated relative to today.
const RECEIVED_AT = new Date().toISOString();
const EMAIL = "blocked.buyer@example.com";

const payment: PaymentRecord = {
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
  spend: [{ currency: "USD", total: 42 }],
  firstSeen: "2026-08-01T09:00:00.000Z",
};

beforeAll(async () => {
  const { addEvent } = await import("@/lib/webhook-store");
  // A forged delivery for this customer's order: stored, never forwarded.
  await addEvent({
    id: "WH-TUNNEL-BLOCKED-1",
    type: "PAYMENT.CAPTURE.COMPLETED",
    receivedAt: RECEIVED_AT,
    headers: { "paypal-transmission-id": "WH-TUNNEL-BLOCKED-1" },
    rawBody: JSON.stringify({
      id: "WH-EVT-BLOCKED-1",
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
  });
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("a blocked delivery in the customer timeline", () => {
  it("is shown as blocked by Studio, not as pending or delivered", async () => {
    const { getCustomerTimeline } = await import("@/lib/paypal");
    const timeline = await getCustomerTimeline(customer);

    const entry = timeline.find((e) => e.id === "webhook-WH-TUNNEL-BLOCKED-1");
    expect(entry).toBeDefined();
    expect(entry?.detail).toMatch(/blocked by studio/i);
    expect(entry?.detail).not.toMatch(/pending/i);
    expect(entry?.detail).not.toMatch(/delivered/i);
    // A distinct warning treatment, not the neutral "nothing happened" dot.
    expect(entry?.color).toBe("orange");
  });
});

describe("a blocked delivery in the activity feed", () => {
  it("gets the warning dot and says it was blocked", async () => {
    const { getActivityItems } = await import("@/lib/activity");
    const items = await getActivityItems();

    const item = items.find((i) => i.id === "webhook-WH-TUNNEL-BLOCKED-1");
    expect(item).toBeDefined();
    // Amber is the feed's "pending" colour — a refusal must not borrow it.
    expect(item?.dot).toBe("bg-orange-400");
    expect(item?.dot).not.toBe("bg-amber-400");
    expect(item?.sub).toMatch(/blocked/i);
    expect(item?.title).toMatch(/refused to forward/i);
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
