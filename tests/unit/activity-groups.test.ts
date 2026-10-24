/**
 * Activity groups (#984): which feed items become one expandable row.
 *
 * The contract is lib/activity-groups.ts's header: explicit ids only, the
 * same ids the Payments and customer timelines match on, never a shared
 * Transaction Search transaction_id and never timestamp proximity. Groups
 * newest first by their latest child, children oldest first, and a group the
 * bounded read may have cut says so.
 *
 * The first block drives the pure grouping with hand-built feeds; the second
 * runs the real reader over the offline sample dataset, which is what a
 * developer sees before connecting anything. The last pins the flat feed's
 * payment line to the payment's own money (#987).
 */
import { describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import {
  ACTIVITY_FEED_MAX,
  getActivityGroups,
  getActivityItems,
} from "@/lib/activity";
import { groupActivity, type ActivityEntry } from "@/lib/activity-groups";
import {
  SAMPLE_EMAILS,
  SAMPLE_NAMES,
  SAMPLE_ORDERS,
  SAMPLE_SUBSCRIBERS,
} from "@/lib/sample-ids";
import type { ActivityGroup } from "@/types";

tempDataDir("activity-groups", { environment: "offline", credentials: false });

const at = (minute: number) =>
  new Date(Date.UTC(2026, 5, 16, 12, minute)).toISOString();

function payment(
  rowKey: string,
  minute: number,
  transactionId?: string,
): ActivityEntry {
  const paypalId = transactionId ?? rowKey;
  return {
    item: {
      id: `payment-${rowKey}`,
      kind: "payment",
      label: paypalId,
      sub: "buyer",
      amount: { amount: 10, currency: "USD" },
      href: "/dashboard/payments",
      timestamp: at(minute),
      status: "ok",
    },
    detail: {
      kind: "payment",
      resourceId: paypalId,
      rowKey,
      amount: { amount: 10, currency: "USD" },
    },
  };
}

function delivery(
  id: string,
  minute: number,
  refs: {
    resourceId: string;
    orderId?: string;
    subscriptionId?: string;
    /** PayPal's `resource_type`; a capture unless the case needs another. */
    type?: string;
  },
): ActivityEntry {
  return {
    item: {
      id: `webhook-${id}`,
      kind: "webhook",
      label: "capture.completed",
      sub: refs.resourceId,
      href: "/dashboard/webhooks",
      timestamp: at(minute),
      status: "ok",
    },
    detail: {
      kind: "webhook",
      resourceId: refs.resourceId,
      deliveryId: id,
      eventType: "PAYMENT.CAPTURE.COMPLETED",
    },
    refs: {
      resourceType: refs.type ?? "capture",
      relatedOrderId: refs.orderId,
      relatedSubscriptionId: refs.subscriptionId,
    },
  };
}

function subscriber(id: string, minute: number): ActivityEntry {
  return {
    item: {
      id: `sub-${id}`,
      kind: "subscriber",
      label: "chen",
      sub: "Pro monthly",
      href: `/dashboard/subscriptions?subscriber=${id}`,
      timestamp: at(minute),
      status: "ok",
    },
    detail: { kind: "subscriber", resourceId: id, plan: "Pro monthly" },
  };
}

/** The feed's own order: newest first, a stable sort over the input. */
function feed(...entries: ActivityEntry[]): ActivityEntry[] {
  return [...entries].sort(
    (a, b) =>
      new Date(b.item.timestamp).getTime() -
      new Date(a.item.timestamp).getTime(),
  );
}

const childIds = (group: ActivityGroup | undefined) =>
  group?.children.map((child) => child.id);

describe("groupActivity", () => {
  it("returns no groups for an empty feed", () => {
    expect(groupActivity([], 200)).toEqual([]);
  });

  it("keeps a lone payment as a one-item group about that payment", () => {
    const [group, ...rest] = groupActivity(feed(payment("ORD-1", 1)), 200);
    expect(rest).toEqual([]);
    expect(group?.subject).toEqual({
      kind: "payment",
      id: "ORD-1",
      rowKey: "ORD-1",
      href: "/dashboard/payments/ORD-1",
    });
    expect(childIds(group)).toEqual(["payment-ORD-1"]);
    expect(group?.latest.id).toBe("payment-ORD-1");
    expect(group?.truncated).toBe(false);
  });

  it("keeps a delivery with no safe correlation as its own one-item group", () => {
    const groups = groupActivity(
      feed(
        payment("ORD-1", 1),
        // A dispute names neither an order nor a subscription.
        delivery("WH-DISPUTE", 2, { resourceId: "PP-D-1" }),
      ),
      200,
    );
    expect(groups.map((group) => group.subject.kind)).toEqual([
      "webhook",
      "payment",
    ]);
    expect(groups[0]?.subject).toEqual({
      kind: "webhook",
      id: "PP-D-1",
      deliveryId: "WH-DISPUTE",
      href: "/dashboard/webhooks",
    });
    expect(childIds(groups[0])).toEqual(["webhook-WH-DISPUTE"]);
  });

  it("never correlates by an empty resource id", () => {
    const groups = groupActivity(
      feed(
        // Typed as an order, but with no id to name one by.
        delivery("WH-A", 1, { resourceId: "", type: "checkout-order" }),
        delivery("WH-B", 2, { resourceId: "", type: "subscription" }),
      ),
      200,
    );
    expect(groups.map((group) => group.id)).toEqual([
      "item:webhook-WH-B",
      "item:webhook-WH-A",
    ]);
    // Nothing to name it by but the event itself.
    expect(groups[0]?.subject.id).toBe("capture.completed");
  });

  it("folds a payment and the deliveries naming its order into one group, oldest first", () => {
    const groups = groupActivity(
      feed(
        payment("ORD-1", 1),
        // Approval names the order as its own resource; capture and refund
        // name it through relatedOrderId.
        delivery("WH-APPROVED", 2, {
          resourceId: "ORD-1",
          type: "checkout-order",
        }),
        delivery("WH-CAPTURED", 3, { resourceId: "CAP-1", orderId: "ORD-1" }),
        delivery("WH-REFUNDED", 5, { resourceId: "REF-1", orderId: "ORD-1" }),
      ),
      200,
    );
    expect(groups).toHaveLength(1);
    expect(childIds(groups[0])).toEqual([
      "payment-ORD-1",
      "webhook-WH-APPROVED",
      "webhook-WH-CAPTURED",
      "webhook-WH-REFUNDED",
    ]);
    expect(groups[0]?.latest.id).toBe("webhook-WH-REFUNDED");
  });

  it("folds a subscription and the deliveries naming it into one group", () => {
    const groups = groupActivity(
      feed(
        subscriber("I-SUB1", 1),
        delivery("WH-ACTIVATED", 2, { resourceId: "I-SUB1" }),
        delivery("WH-SALE", 4, {
          resourceId: "SALE-1",
          subscriptionId: "I-SUB1",
        }),
      ),
      200,
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]?.subject).toEqual({
      kind: "subscription",
      id: "I-SUB1",
      href: "/dashboard/subscriptions?subscriber=I-SUB1",
    });
    expect(childIds(groups[0])).toEqual([
      "sub-I-SUB1",
      "webhook-WH-ACTIVATED",
      "webhook-WH-SALE",
    ]);
  });

  it("orders mixed groups newest first by their latest child, not their first", () => {
    const groups = groupActivity(
      feed(
        // The payment group starts first and finishes last.
        payment("ORD-1", 1),
        subscriber("I-SUB1", 2),
        delivery("WH-SALE", 3, {
          resourceId: "SALE-1",
          subscriptionId: "I-SUB1",
        }),
        delivery("WH-DISPUTE", 4, { resourceId: "PP-D-1" }),
        delivery("WH-REFUNDED", 9, { resourceId: "REF-1", orderId: "ORD-1" }),
      ),
      200,
    );
    expect(groups.map((group) => group.id)).toEqual([
      "payment:ORD-1",
      "item:webhook-WH-DISPUTE",
      "subscription:I-SUB1",
    ]);
    expect(groups.map((group) => group.children.length)).toEqual([2, 1, 2]);
    // Interleaved in time, never merged by it.
    expect(childIds(groups[0])).toEqual([
      "payment-ORD-1",
      "webhook-WH-REFUNDED",
    ]);
  });

  it("does not merge reporting rows that share a transaction_id, or attach a delivery naming it", () => {
    const groups = groupActivity(
      feed(
        // PayPal documents one transaction_id covering several reporting
        // rows: here a payment (T0006) and its fee (T0107).
        payment("TXN-SHARED-T0006", 1, "TXN-SHARED"),
        payment("TXN-SHARED-T0107", 1, "TXN-SHARED"),
        delivery("WH-CAPTURED", 2, { resourceId: "TXN-SHARED" }),
      ),
      200,
    );
    expect(groups.map((group) => group.id).sort()).toEqual([
      "item:webhook-WH-CAPTURED",
      "payment:TXN-SHARED-T0006",
      "payment:TXN-SHARED-T0107",
    ]);
    for (const group of groups) expect(group.children).toHaveLength(1);
  });

  it("groups the deliveries naming one order even when the order itself was not read", () => {
    const groups = groupActivity(
      feed(
        delivery("WH-CAPTURED", 2, { resourceId: "CAP-9", orderId: "ORD-9" }),
        delivery("WH-REFUNDED", 3, { resourceId: "REF-9", orderId: "ORD-9" }),
      ),
      200,
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]?.subject).toEqual({
      kind: "payment",
      id: "ORD-9",
      rowKey: "ORD-9",
      href: "/dashboard/payments",
    });
    // The window is not full, so every source was read to its end.
    expect(groups[0]?.truncated).toBe(false);
  });

  it("keeps an order's approval with the capture naming it when the order was not read", () => {
    const groups = groupActivity(
      feed(
        // CHECKOUT.ORDER.APPROVED names the order as its own resource; the
        // capture names it through relatedOrderId.
        delivery("WH-APPROVED", 2, {
          resourceId: "ORD-9",
          type: "checkout-order",
        }),
        delivery("WH-CAPTURED", 3, { resourceId: "CAP-9", orderId: "ORD-9" }),
      ),
      200,
    );
    expect(groups.map((group) => group.id)).toEqual(["payment:ORD-9"]);
    expect(childIds(groups[0])).toEqual([
      "webhook-WH-APPROVED",
      "webhook-WH-CAPTURED",
    ]);
  });

  it("keeps a subscription's own events with its sales when the subscription was not read", () => {
    const groups = groupActivity(
      feed(
        delivery("WH-ACTIVATED", 2, {
          resourceId: "I-SUB9",
          type: "subscription",
        }),
        delivery("WH-SALE", 3, {
          resourceId: "SALE-9",
          subscriptionId: "I-SUB9",
          type: "sale",
        }),
      ),
      200,
    );
    expect(groups.map((group) => group.id)).toEqual(["subscription:I-SUB9"]);
    expect(groups[0]?.subject).toEqual({
      kind: "subscription",
      id: "I-SUB9",
      href: "/dashboard/subscriptions",
    });
    expect(groups[0]?.children).toHaveLength(2);
  });

  it("does not treat a resource PayPal typed as neither as an order or a subscription", () => {
    const groups = groupActivity(
      feed(
        delivery("WH-INVOICE-1", 2, { resourceId: "INV-1", type: "invoices" }),
        delivery("WH-INVOICE-2", 3, { resourceId: "INV-1", type: "invoices" }),
      ),
      200,
    );
    expect(groups.map((group) => group.id)).toEqual([
      "item:webhook-WH-INVOICE-2",
      "item:webhook-WH-INVOICE-1",
    ]);
  });

  it("keeps a payment and its delivery at one instant in feed order", () => {
    const groups = groupActivity(
      feed(
        payment("ORD-1", 1),
        delivery("WH-CAPTURED", 1, { resourceId: "CAP-1", orderId: "ORD-1" }),
      ),
      200,
    );
    expect(childIds(groups[0])).toEqual([
      "payment-ORD-1",
      "webhook-WH-CAPTURED",
    ]);
  });

  it("keeps a group longer than a page whole", () => {
    const deliveries = Array.from({ length: 30 }, (_, i) =>
      delivery(`WH-${i}`, i + 2, { resourceId: `CAP-${i}`, orderId: "ORD-1" }),
    );
    const groups = groupActivity(feed(payment("ORD-1", 1), ...deliveries), 200);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.children).toHaveLength(31);
  });

  describe("a window cut at its limit", () => {
    // limit 4, four entries: full, so older activity may exist.
    const groups = groupActivity(
      feed(
        // Order read, clear of the edge: whole.
        payment("ORD-1", 5),
        delivery("WH-CAPTURED", 6, { resourceId: "CAP-1", orderId: "ORD-1" }),
        // Its order is older than the window: cut.
        delivery("WH-REFUNDED", 7, { resourceId: "REF-2", orderId: "ORD-2" }),
        // Uncorrelated and at the edge: whole by definition.
        delivery("WH-DISPUTE", 1, { resourceId: "PP-D-1" }),
      ),
      4,
    );
    const byId = new Map(groups.map((group) => [group.id, group]));

    it("flags a group whose payment is not in the window", () => {
      expect(byId.get("payment:ORD-2")?.truncated).toBe(true);
    });

    it("leaves a group whose payment is in the window, clear of the edge, whole", () => {
      expect(byId.get("payment:ORD-1")?.truncated).toBe(false);
    });

    it("never flags a group of one uncorrelated delivery", () => {
      expect(byId.get("item:webhook-WH-DISPUTE")?.truncated).toBe(false);
    });

    it("flags a group whose oldest child sits at the window's oldest instant", () => {
      const [edge] = groupActivity(
        feed(
          subscriber("I-SUB1", 1),
          delivery("WH-SALE", 2, {
            resourceId: "SALE-1",
            subscriptionId: "I-SUB1",
          }),
        ),
        2,
      );
      expect(edge?.truncated).toBe(true);
    });
  });
});

describe("getActivityGroups over the offline sample data", () => {
  it("groups exactly the items the flat feed holds", async () => {
    const [{ groups, full }, items] = await Promise.all([
      getActivityGroups(),
      getActivityItems(ACTIVITY_FEED_MAX),
    ]);

    // The sidebar and Overview read the same items, flat.
    const grouped = groups.flatMap((group) => group.children.map((c) => c.id));
    expect([...grouped].sort()).toEqual(items.map((item) => item.id).sort());
    expect(full).toBe(false);
    expect(groups.some((group) => group.truncated)).toBe(false);

    // Newest first by latest child, and each group oldest first inside.
    const latest = groups.map((group) => Date.parse(group.latest.timestamp));
    expect(latest).toEqual([...latest].sort((a, b) => b - a));
    for (const group of groups) {
      const times = group.children.map((c) => Date.parse(c.timestamp));
      expect(times).toEqual([...times].sort((a, b) => a - b));
    }
  });

  it("puts a sample payment with its capture delivery, and a subscription with its renewal", async () => {
    const { groups } = await getActivityGroups();
    const byId = new Map(groups.map((group) => [group.id, group]));

    const order = byId.get(`payment:${SAMPLE_ORDERS.chenCaptured}`);
    expect(order?.children.map((c) => c.kind)).toEqual(["payment", "webhook"]);

    const subscription = byId.get(`subscription:${SAMPLE_SUBSCRIBERS.chen}`);
    expect(subscription?.children[0]?.kind).toBe("subscriber");
    expect(
      subscription?.children.some(
        (c) => c.kind === "webhook" && c.eventType === "PAYMENT.SALE.COMPLETED",
      ),
    ).toBe(true);
  });
});

describe("the flat feed's payment line", () => {
  // The sidebar and the Overview panel draw `sub` and `amount` side by side
  // (components/layout/activity-sub.tsx), so these two fields are what a
  // developer reads about a payment there (#987). `sub` is the customer
  // label every payments surface shares (customerLabelFor, #1003).
  async function lineOf(orderId: string) {
    const items = await getActivityItems(ACTIVITY_FEED_MAX);
    const item = items.find((i) => i.id === `payment-${orderId}`);
    return { sub: item?.sub, amount: item?.amount };
  }

  it("carries a USD payment's money with its currency, apart from the customer", async () => {
    expect(await lineOf(SAMPLE_ORDERS.chenCaptured)).toEqual({
      sub: SAMPLE_EMAILS.chen,
      amount: { amount: 149.99, currency: "USD" },
    });
  });

  it("boundary, a non-USD payment carries its own currency, never an assumed dollar", async () => {
    expect(await lineOf(SAMPLE_ORDERS.euro)).toEqual({
      sub: SAMPLE_NAMES.fischer,
      amount: { amount: 129.5, currency: "EUR" },
    });
  });
});
