/**
 * Orders v2 shipment tracking, and what it does to seller protection.
 *
 * PayPal's Seller Protection covers an Item Not Received claim only when the
 * merchant can show proof of shipment or delivery, so adding a tracker is
 * not decoration: it is what moves the capture's `seller_protection` from
 * PARTIALLY_ELIGIBLE to ELIGIBLE. That, the tracker's documented shape and
 * links, PayPal's capture_id + tracking_number idempotency, and the PATCH
 * that cancels a tracker are pinned here.
 *
 * Real SQLite in a temp dir, driven through handleEmulatorRequest.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type * as HandlersModule from "@/lib/emulator/handlers";
import type * as SyncStoreModule from "@/lib/sync-store";
import type { EmulatorResponse } from "@/lib/emulator/wire";
import type { Order } from "@/types";
import { at } from "../support/at";

tempDataDir("tracking", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});
let handlers: typeof HandlersModule;
let store: typeof SyncStoreModule;
let token: string;

beforeAll(async () => {
  handlers = await import("@/lib/emulator/handlers");
  store = await import("@/lib/sync-store");
  const { issueToken } = await import("@/lib/emulator/auth");
  token = issueToken().accessToken;
});

function call(
  method: string,
  segments: string[],
  payload: Record<string, unknown> | unknown[] = {},
): Promise<EmulatorResponse> {
  return handlers.handleEmulatorRequest(
    method,
    segments,
    payload as Record<string, unknown>,
    new URLSearchParams(),
    { headers: new Headers({ authorization: `Bearer ${token}` }) },
  );
}

function body(res: EmulatorResponse): Record<string, unknown> {
  return (res.body ?? {}) as Record<string, unknown>;
}

/** The purchase unit of an order-shaped response. */
function unit(res: EmulatorResponse): Record<string, unknown> {
  const units = body(res).purchase_units;
  return Array.isArray(units) && units[0] && typeof units[0] === "object"
    ? (units[0] as Record<string, unknown>)
    : {};
}

function trackers(res: EmulatorResponse): Array<Record<string, unknown>> {
  const shipping = unit(res).shipping;
  if (!shipping || typeof shipping !== "object") return [];
  const list = (shipping as Record<string, unknown>).trackers;
  return Array.isArray(list) ? (list as Array<Record<string, unknown>>) : [];
}

function capture(res: EmulatorResponse): Record<string, unknown> {
  const payments = unit(res).payments;
  if (!payments || typeof payments !== "object") return {};
  const captures = (payments as Record<string, unknown>).captures;
  return Array.isArray(captures) &&
    captures[0] &&
    typeof captures[0] === "object"
    ? (captures[0] as Record<string, unknown>)
    : {};
}

async function capturedOrder(id: string): Promise<Order> {
  const order: Order = {
    kind: "order",
    id,
    status: "COMPLETED",
    amount: 100,
    currency: "USD",
    customer: "buyer@example.com",
    createdAt: "2026-05-01T09:00:00.000Z",
    intent: "CAPTURE",
  };
  await store.insertPayment(order);
  return order;
}

describe("POST /v2/checkout/orders/{id}/track", () => {
  it("adds a tracker, earns Item Not Received protection, and is idempotent", async () => {
    const order = await capturedOrder("ORD-TRK001");

    // Before shipping: partial protection only — nothing proves delivery.
    const before = await call("GET", ["v2", "checkout", "orders", order.id]);
    expect(capture(before).seller_protection).toEqual({
      status: "PARTIALLY_ELIGIBLE",
      dispute_categories: ["UNAUTHORIZED_TRANSACTION"],
    });

    const res = await call(
      "POST",
      ["v2", "checkout", "orders", order.id, "track"],
      {
        capture_id: "CAP-TRK001",
        tracking_number: "443844607820",
        carrier: "FEDEX",
        notify_payer: false,
        items: [{ name: "T-Shirt", sku: "sku02", quantity: "1" }],
      },
    );
    expect(res.status).toBe(201);

    // PayPal answers with the order, trackers under the unit's shipping.
    const tracker = at(trackers(res), 0);
    expect(tracker.id).toBe("CAP-TRK001-443844607820");
    expect(tracker.status).toBe("SHIPPED");
    expect(tracker.items).toEqual([
      { name: "T-Shirt", sku: "sku02", quantity: "1" },
    ]);
    expect(tracker.links).toEqual([
      {
        href: `http://localhost:2999/api/mock/v2/checkout/orders/${order.id}`,
        rel: "up",
        method: "GET",
      },
      {
        href: `http://localhost:2999/api/mock/v2/checkout/orders/${order.id}/trackers/CAP-TRK001-443844607820`,
        rel: "edit",
        method: "PATCH",
      },
    ]);
    // The shipment is proven, so the capture is fully protected now.
    expect(capture(res).seller_protection).toEqual({
      status: "ELIGIBLE",
      dispute_categories: ["ITEM_NOT_RECEIVED", "UNAUTHORIZED_TRANSACTION"],
    });

    // A re-post of the same capture + tracking number is the same tracker,
    // and answers 200 rather than 201 — PayPal's own idempotency rule.
    const again = await call(
      "POST",
      ["v2", "checkout", "orders", order.id, "track"],
      {
        capture_id: "CAP-TRK001",
        tracking_number: "443844607820",
        carrier: "FEDEX",
      },
    );
    expect(again.status).toBe(200);
    expect(trackers(again)).toHaveLength(1);

    // A different tracking number is a second shipment.
    const second = await call(
      "POST",
      ["v2", "checkout", "orders", order.id, "track"],
      {
        capture_id: "CAP-TRK001",
        tracking_number: "999000111",
        carrier: "OTHER",
        carrier_name_other: "Village Post",
      },
    );
    expect(second.status).toBe(201);
    expect(trackers(second)).toHaveLength(2);

    // And a later order read reports both, plus the upgraded protection.
    const after = await call("GET", ["v2", "checkout", "orders", order.id]);
    expect(trackers(after)).toHaveLength(2);
    expect(capture(after).seller_protection).toMatchObject({
      status: "ELIGIBLE",
    });
    // The capture read on its own agrees — one derivation, three responses.
    const captureRead = await call("GET", [
      "v2",
      "payments",
      "captures",
      "CAP-TRK001",
    ]);
    expect(body(captureRead).seller_protection).toMatchObject({
      status: "ELIGIBLE",
    });
  });

  it("refuses a request missing what PayPal requires", async () => {
    const order = await capturedOrder("ORD-TRK002");
    const res = await call(
      "POST",
      ["v2", "checkout", "orders", order.id, "track"],
      {},
    );
    expect(res.status).toBe(400);
    expect(body(res).name).toBe("INVALID_REQUEST");
    expect(body(res).details).toMatchObject([
      { field: "/capture_id" },
      { field: "/tracking_number" },
      { field: "/carrier" },
    ]);

    // OTHER without a name is the documented pair rule.
    const other = await call(
      "POST",
      ["v2", "checkout", "orders", order.id, "track"],
      {
        capture_id: "CAP-TRK002",
        tracking_number: "1",
        carrier: "OTHER",
      },
    );
    expect(other.status).toBe(400);
    expect(body(other).details).toMatchObject([
      { field: "/carrier_name_other" },
    ]);
  });

  it("refuses a capture that is not this order's, and an uncaptured order", async () => {
    const order = await capturedOrder("ORD-TRK003");
    const wrongCapture = await call(
      "POST",
      ["v2", "checkout", "orders", order.id, "track"],
      {
        capture_id: "CAP-SOMEONE-ELSE",
        tracking_number: "1",
        carrier: "FEDEX",
      },
    );
    expect(wrongCapture.status).toBe(422);
    expect(body(wrongCapture).details).toMatchObject([
      { issue: "CAPTURE_NOT_FOUND" },
    ]);

    await store.insertPayment({
      kind: "order",
      id: "ORD-TRK004",
      status: "APPROVED",
      amount: 5,
      currency: "USD",
      customer: "buyer@example.com",
      createdAt: "2026-05-01T09:00:00.000Z",
      intent: "CAPTURE",
    });
    const uncaptured = await call(
      "POST",
      ["v2", "checkout", "orders", "ORD-TRK004", "track"],
      { capture_id: "CAP-TRK004", tracking_number: "1", carrier: "FEDEX" },
    );
    expect(uncaptured.status).toBe(422);

    const missing = await call(
      "POST",
      ["v2", "checkout", "orders", "ORD-NOPE", "track"],
      { capture_id: "CAP-NOPE", tracking_number: "1", carrier: "FEDEX" },
    );
    expect(missing.status).toBe(404);
  });
});

describe("PATCH /v2/checkout/orders/{id}/trackers/{tracker_id}", () => {
  it("cancels a tracker, which takes the protection back with it", async () => {
    const order = await capturedOrder("ORD-TRK005");
    await call("POST", ["v2", "checkout", "orders", order.id, "track"], {
      capture_id: "CAP-TRK005",
      tracking_number: "555",
      carrier: "UPS",
    });

    const patch = await call(
      "PATCH",
      ["v2", "checkout", "orders", order.id, "trackers", "CAP-TRK005-555"],
      [{ op: "replace", path: "/status", value: "CANCELLED" }],
    );
    // 204 No Content, as PayPal documents.
    expect(patch.status).toBe(204);
    expect(patch.body).toBeNull();

    const after = await call("GET", ["v2", "checkout", "orders", order.id]);
    expect(at(trackers(after), 0).status).toBe("CANCELLED");
    // A cancelled shipment proves nothing, so Item Not Received cover goes.
    expect(capture(after).seller_protection).toMatchObject({
      status: "PARTIALLY_ELIGIBLE",
    });

    // And a cancelled tracker cannot be patched again.
    const again = await call(
      "PATCH",
      ["v2", "checkout", "orders", order.id, "trackers", "CAP-TRK005-555"],
      [{ op: "replace", path: "/status", value: "CANCELLED" }],
    );
    expect(again.status).toBe(422);
    expect(body(again).details).toMatchObject([
      { issue: "CANNOT_PATCH_CANCELLED_TRACKER" },
    ]);
  });

  it("replaces items and notify_payer, and refuses anything else", async () => {
    const order = await capturedOrder("ORD-TRK006");
    await call("POST", ["v2", "checkout", "orders", order.id, "track"], {
      capture_id: "CAP-TRK006",
      tracking_number: "777",
      carrier: "USPS",
    });
    const trackerPath = [
      "v2",
      "checkout",
      "orders",
      order.id,
      "trackers",
      "CAP-TRK006-777",
    ];

    const ok = await call("PATCH", trackerPath, [
      { op: "add", path: "/notify_payer", value: true },
      { op: "replace", path: "/items", value: [{ name: "Mug" }] },
    ]);
    expect(ok.status).toBe(204);
    const after = await call("GET", ["v2", "checkout", "orders", order.id]);
    expect(at(trackers(after), 0).items).toEqual([{ name: "Mug" }]);

    // Only CANCELLED is a supported status patch.
    const badStatus = await call("PATCH", trackerPath, [
      { op: "replace", path: "/status", value: "SHIPPED" },
    ]);
    expect(badStatus.status).toBe(400);

    const badPath = await call("PATCH", trackerPath, [
      { op: "replace", path: "/carrier", value: "DHL" },
    ]);
    expect(badPath.status).toBe(400);

    const empty = await call("PATCH", trackerPath, []);
    expect(empty.status).toBe(400);

    const unknown = await call(
      "PATCH",
      ["v2", "checkout", "orders", order.id, "trackers", "CAP-NOPE-1"],
      [{ op: "replace", path: "/status", value: "CANCELLED" }],
    );
    expect(unknown.status).toBe(404);
  });
});
