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
import {
  oneOf,
  required,
  validateOrdersV2,
  type ValidationDetail,
} from "@/lib/emulator/validate";
import {
  asObject,
  buildOrder,
  buildTracker,
  captureIdFor,
  notFound,
  unprocessable,
  unprocessableAll,
  type EmulatorResponse,
  type Json,
  type UnprocessableDetail,
} from "@/lib/emulator/wire";
import type { OrderTracker } from "@/types";
import { nowIso } from "@/lib/now";
import { documentedBody } from "@/lib/emulator/openapi";

/**
 * What is left of this endpoint's 400s once the vendored slice runs first.
 *
 * `order_tracker_request` requires `capture_id`, `tracking_number` and
 * `carrier`, and the gate answers all three when they are absent — so what
 * survives here is only what the DOCUMENT is looser about than PayPal:
 *
 *   • `capture_id` — the slice drops its `minLength`/`maxLength`/`pattern`,
 *     because `^[a-zA-Z0-9]*$` refuses `CAP-8F3K2P`, the id the emulator
 *     itself mints (scripts/vendor-openapi.mjs says so at greater length).
 *     Nothing is left to catch a blank one, so this rule does.
 *   • `tracking_number` — the document's pattern is the catch-all
 *     `^[\S\s]*$` and its `minLength: 1` counts spaces, so `"   "` is a
 *     tracking number as far as the schema is concerned. It is not one.
 *   • `carrier_name_other` — required only when `carrier` is OTHER, which is
 *     a pair rule the document states in prose and expresses nowhere.
 *
 * `carrier` itself is gone from this list: the vendored slice carries
 * PayPal's own 1,413-value enum, which refuses an unknown carrier — and a
 * blank one — with INVALID_PARAMETER_VALUE. This comment used to argue that
 * a stale copy of that enum would be worse than no check; that argument was
 * about a copy someone typed. The enum here is the document at the pinned
 * `SPEC_COMMIT`, refreshed by re-running the vendor script, which is the
 * same freshness every other rule in every slice has.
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
      `Order ${orderId} has no capture to add tracking to: its status is ` +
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

/** The three tracker fields PayPal lets a patch address. */
const TRACKER_PATCH_PATHS = ["/status", "/items", "/notify_payer"] as const;

/**
 * Why one patch member cannot name a tracker field, or null when it can.
 *
 * Measured credentialed on 2026-10-02 (#717) on captured card orders, each
 * carrying one tracker: four runs for an absent, empty and null `path`,
 * three for a blank one. Sandbox answers all four alike: 422
 * UNPROCESSABLE_ENTITY, field `path` without the index, issue
 * PATCH_PATH_REQUIRED, location body, the name the order patch gives a
 * missing path (`applyOperation` in lib/emulator/handlers/orders.ts). The
 * blank one also echoes `value: "   "`, which the emulator does not yet
 * send (known drift, #612). A member with neither `path` nor `value` is 500
 * INTERNAL_SERVICE_ERROR there instead; the emulator answers it
 * PATCH_PATH_REQUIRED, the nearest measured refusal, and the compatibility
 * matrix records the difference.
 *
 * A path outside the three is 422 `path` NOT_PATCHABLE (#623). A `path`
 * that is not a string takes that answer too. It reaches this rule because
 * the checkout_orders_v2 slice hands `path` to the handlers
 * (scripts/vendor-openapi.mjs), and sandbox answers `path: 42` 500
 * INTERNAL_SERVICE_ERROR with no details (#433, three runs). That is a
 * server fault, and copying it would tell a client to retry a request that
 * can never succeed, so the emulator answers it as sandbox answers an
 * unpatchable string path, and the compatibility matrix records the
 * difference.
 */
function pathRefusal(
  patch: Record<string, unknown>,
  index: number,
): UnprocessableDetail | null {
  const where = `operation ${index + 1}`;
  const { path } = patch;
  const blank = typeof path === "string" && path.trim() === "";
  if (path === undefined || path === null || blank) {
    return {
      issue: "PATCH_PATH_REQUIRED",
      field: "path",
      location: "body",
      description:
        "Please specify a 'path' for the field for which the operation " +
        `needs to be performed (${where}).`,
    };
  }
  if (TRACKER_PATCH_PATHS.some((allowed) => allowed === path)) return null;
  return {
    issue: "NOT_PATCHABLE",
    field: "path",
    location: "body",
    description:
      "Cannot be patched: a tracker patch can address /status, /items or " +
      `/notify_payer (${where}).`,
  };
}

/**
 * Update or cancel a tracker — the `edit` link every tracker carries.
 *
 * A JSON-patch array, of which PayPal supports exactly three paths:
 * `status` (replace, and only to CANCELLED), `items` (replace) and
 * `notify_payer` (replace or add). 204 No Content on success, 422 when the
 * tracker has already been cancelled, 422 PATCH_PATH_REQUIRED for a member
 * with no path and 422 NOT_PATCHABLE for any other path.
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
  // The refusals run in the order sandbox answers them, each a separate
  // response rather than one more detail on the last: the operation, then
  // the path, then the status value. Measured credentialed on 2026-10-02
  // (#717): sandbox refuses `op: "copy"` with no path at `/op` (422
  // UNSUPPORTED_PATCH_PARAMETER_VALUE) ahead of the missing path; the
  // emulator keeps that order but answers 400 `/0/op` INVALID_PARAMETER_VALUE
  // through `oneOf` below, a name and status it does not yet copy (#780). A
  // missing path, and an unpatchable one, are refused ahead of `/status` to
  // SHIPPED whichever member comes first. An operation refusal beside a bad
  // status was not sent, so operation ahead of status follows from those two
  // measurements rather than from one of its own.
  const malformed = validateOrdersV2([
    // An empty array is refused here, unlike on the order patch, which
    // answers the same `[]` 204 (#418). Measured credentialed on 2026-10-01
    // (#433), three runs on three captured orders: sandbox answers this
    // route's `[]` 400 INVALID_REQUEST at `/op`, MISSING_REQUIRED_PARAMETER,
    // location body. `/op` and not `/0/op` or `/`: Orders v2 names its patch
    // `op` without the index, as it does for an unpublished `op` (#418). The
    // same probe found a cancelled tracker's 422 answered ahead of this
    // refusal, which is the order the checks above already run in. The
    // other patch route that refuses a no-op is the webhook endpoint
    // (`handlePatchWebhookEndpoint` in lib/emulator/handlers/webhooks.ts,
    // 400 WEBHOOK_PATCH_REQUEST_NO_CHANGE, #418).
    required(
      "/op",
      patches.length ? "present" : undefined,
      "A tracker patch needs at least one operation.",
    ),
    ...patches.map((patch, index) =>
      oneOf(
        `/${index}/op`,
        patch.op,
        ["replace", "add"],
        "Only the replace and add operations are supported on a tracker.",
      ),
    ),
  ]);
  if (malformed) return malformed;

  // One detail per member that cannot name a field, in member order, in a
  // single 422: sandbox reports a NOT_PATCHABLE member and a member with no
  // path side by side, in the order they were sent (#717).
  const pathRefusals = patches
    .map((patch, index) => pathRefusal(patch, index))
    .filter((detail): detail is UnprocessableDetail => detail !== null);
  if (pathRefusals.length) return unprocessableAll(pathRefusals);

  // `/status` and not `/${index}/value`: sandbox names the tracker's own
  // field, without the patch index, when a status patch carries anything
  // but CANCELLED (#623, measured 2026-10-01 on a captured card order:
  // `value: "SHIPPED"` is 400 INVALID_REQUEST `/status`
  // INVALID_PARAMETER_VALUE, location body).
  const invalidStatus = validateOrdersV2(
    patches.map((patch): ValidationDetail | null =>
      patch.path === "/status"
        ? oneOf(
            "/status",
            patch.value,
            ["CANCELLED"],
            "Only patching status to CANCELLED is supported.",
          )
        : null,
    ),
  );
  if (invalidStatus) return invalidStatus;

  const updated: OrderTracker = { ...tracker, updatedAt: nowIso() };
  for (const patch of patches) {
    if (patch.path === "/status") updated.status = "CANCELLED";
    if (patch.path === "/items") {
      // A patch `value` is free-form in the patch document, so the items are
      // narrowed where the create declares them: an undeclared key in one is
      // neither stored nor echoed on the order (#378).
      const { items } = documentedBody(
        "POST",
        ["v2", "checkout", "orders", orderId, "track"],
        { items: patch.value },
      );
      updated.items = Array.isArray(items)
        ? items.map((item) => asObject(item))
        : [];
    }
    if (patch.path === "/notify_payer") {
      updated.notifyPayer = patch.value === true;
    }
  }
  await upsertTracker(updated);

  return { status: 204, body: null };
}
