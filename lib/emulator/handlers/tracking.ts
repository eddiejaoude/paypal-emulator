/**
 * Orders v2 shipment tracking — `POST /v2/checkout/orders/{id}/track` and the
 * tracker's own PATCH.
 * https://developer.paypal.com/docs/api/orders/v2/#orders_track
 *
 * A separate module from orders.ts on purpose: tracking is its own resource,
 * with its own store and its own idempotency rule (the capture id plus the
 * tracking number, which is also the tracker's id).
 *
 * Tracking is not cosmetic here. PayPal's Seller Protection covers an Item
 * Not Received claim only when the merchant can show proof of shipment or
 * delivery, so adding a tracker moves the capture's `seller_protection` from
 * PARTIALLY_ELIGIBLE (unauthorised transactions only) to ELIGIBLE — the
 * difference between winning and losing the dispute a .79 capture opens.
 */

import { getOrderById } from "@/lib/sync-store";
import {
  getTrackerById,
  getTrackersForOrder,
  trackerIdFor,
  upsertTracker,
} from "@/lib/tracking-store";
import {
  captureFor,
  captureStatusFor,
} from "@/lib/emulator/handlers/payment-objects";
import { oneOf, required, validateOrdersV2 } from "@/lib/emulator/validate";
import {
  asObject,
  buildOrder,
  buildTracker,
  captureIdFor,
  notFound,
  unprocessable,
  type EmulatorResponse,
  type Json,
} from "@/lib/emulator/wire";
import type { OrderTracker } from "@/types";
import { nowIso } from "@/lib/now";

/**
 * `tracking_number` may be any string PayPal's carriers accept; `carrier` is
 * a long enum, and OTHER is the documented escape hatch that requires
 * `carrier_name_other`. The emulator checks what PayPal marks required and
 * that pair rule, not the carrier list — refusing a real carrier code
 * because the emulator's copy of a 400-entry enum is stale would be worse
 * than accepting one it has not heard of.
 * https://developer.paypal.com/docs/api/orders/v2/#definition-shipment_tracker
 */
function trackerRequestErrors(body: Json) {
  return validateOrdersV2([
    required("/capture_id", body.capture_id, "The PayPal capture ID."),
    required(
      "/tracking_number",
      body.tracking_number,
      "The tracking number for the shipment.",
    ),
    required("/carrier", body.carrier, "The carrier for the shipment."),
    ...(body.carrier === "OTHER"
      ? [
          required(
            "/carrier_name_other",
            body.carrier_name_other,
            "The carrier name is required when the carrier is OTHER.",
          ),
        ]
      : []),
  ]);
}

/** The order, with its tracker list, as the track response shapes it. */
async function trackedOrderBody(
  orderId: string,
): Promise<Record<string, unknown>> {
  const [order, trackers] = await Promise.all([
    getOrderById(orderId),
    getTrackersForOrder(orderId),
  ]);
  // Only ever called for an order that was just read, so this cannot fail;
  // the guard keeps the types honest rather than covering a real case.
  if (!order) return {};

  const captureStatus = captureStatusFor(order);

  return buildOrder({
    id: order.id,
    status: "COMPLETED",
    currency: order.currency,
    payerEmail: order.customer,
    createTime: order.createdAt,
    updateTime: nowIso(),
    // Rebuilt after the write, so the seller_protection block in the
    // response is the one the tracker just earned.
    ...(captureStatus
      ? { captures: [await captureFor(order, captureStatus)] }
      : {}),
    trackers: trackers.map((tracker) =>
      buildTracker({
        id: tracker.id,
        orderId: tracker.orderId,
        status: tracker.status,
        items: tracker.items,
        createTime: tracker.createdAt,
        updateTime: tracker.updatedAt,
      }),
    ),
  });
}

/**
 * Add tracking to a captured order.
 *
 * 201 with the order, or 200 when the same capture + tracking number is
 * posted again — PayPal's own idempotency rule for this endpoint, and the
 * reason the tracker id is made of that pair.
 */
export async function handleAddTracking(
  orderId: string,
  body: Json,
): Promise<EmulatorResponse> {
  const order = await getOrderById(orderId);
  if (!order) return notFound(`Order ${orderId} not found`);

  const invalid = trackerRequestErrors(body);
  if (invalid) return invalid;

  // Nothing ships against an order that was never captured, and PayPal's
  // request is keyed by a capture id.
  const captureStatus = captureStatusFor(order);
  if (!captureStatus || captureStatus === "DECLINED") {
    return unprocessable(
      "CAPTURE_NOT_FOUND",
      `Order ${orderId} has no capture to add tracking to — its status is ` +
        `${order.status}. Capture it first.`,
      { field: "/capture_id", location: "body" },
    );
  }
  const captureId = captureIdFor(order.id);
  if (body.capture_id !== captureId) {
    return unprocessable(
      "CAPTURE_NOT_FOUND",
      `Capture ${String(body.capture_id)} does not belong to order ` +
        `${orderId}. Its capture is ${captureId}.`,
      { field: "/capture_id", location: "body" },
    );
  }

  const trackingNumber = String(body.tracking_number);
  const id = trackerIdFor(captureId, trackingNumber);
  const existing = await getTrackerById(id);
  const now = nowIso();
  const items = Array.isArray(body.items)
    ? body.items.map((item) => asObject(item))
    : [];

  const tracker: OrderTracker = {
    id,
    orderId: order.id,
    captureId,
    trackingNumber,
    carrier: String(body.carrier),
    ...(typeof body.carrier_name_other === "string"
      ? { carrierNameOther: body.carrier_name_other }
      : {}),
    status: "SHIPPED",
    notifyPayer: body.notify_payer === true,
    items,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  await upsertTracker(tracker);

  return {
    // A repeat of the same pair created nothing this time.
    status: existing ? 200 : 201,
    body: await trackedOrderBody(order.id),
  };
}

/**
 * Update or cancel a tracker — the `edit` link every tracker carries.
 *
 * A JSON-patch array, of which PayPal supports exactly three paths:
 * `status` (replace, and only to CANCELLED), `items` (replace) and
 * `notify_payer` (replace or add). 204 No Content on success, and 422 when
 * the tracker has already been cancelled.
 * https://developer.paypal.com/docs/api/orders/v2/#orders_trackers_patch
 */
export async function handlePatchTracker(
  orderId: string,
  trackerId: string,
  body: unknown,
): Promise<EmulatorResponse> {
  const tracker = await getTrackerById(trackerId);
  if (!tracker || tracker.orderId !== orderId) {
    return notFound(`Tracker ${trackerId} not found on order ${orderId}`);
  }
  if (tracker.status === "CANCELLED") {
    return unprocessable(
      "CANNOT_PATCH_CANCELLED_TRACKER",
      `Tracker ${trackerId} has been cancelled and can no longer be updated.`,
    );
  }

  const patches = Array.isArray(body)
    ? body.map((patch) => asObject(patch))
    : [];
  const invalid = validateOrdersV2([
    required(
      "/",
      patches.length ? "present" : undefined,
      "The request body must be a non-empty JSON patch array.",
    ),
    ...patches.flatMap((patch, index) => [
      oneOf(
        `/${index}/op`,
        patch.op,
        ["replace", "add"],
        "Only the replace and add operations are supported on a tracker.",
      ),
      oneOf(
        `/${index}/path`,
        patch.path,
        ["/status", "/items", "/notify_payer"],
        "A tracker patch can address /status, /items or /notify_payer.",
      ),
      ...(patch.path === "/status"
        ? [
            oneOf(
              `/${index}/value`,
              patch.value,
              ["CANCELLED"],
              "Only patching status to CANCELLED is supported.",
            ),
          ]
        : []),
    ]),
  ]);
  if (invalid) return invalid;

  const updated: OrderTracker = { ...tracker, updatedAt: nowIso() };
  for (const patch of patches) {
    if (patch.path === "/status") updated.status = "CANCELLED";
    if (patch.path === "/items") {
      updated.items = Array.isArray(patch.value)
        ? patch.value.map((item) => asObject(item))
        : [];
    }
    if (patch.path === "/notify_payer") {
      updated.notifyPayer = patch.value === true;
    }
  }
  await upsertTracker(updated);

  return { status: 204, body: null };
}
