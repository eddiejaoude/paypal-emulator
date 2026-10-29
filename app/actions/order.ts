"use server";

/**
 * Order lifecycle Server Actions — capture, refund, authorize, void, and
 * eCheck settlement time-travel, straight from the Payments page.
 *
 * Offline-only, and honestly so. These actions drive the built-in emulator's
 * orders: the capture/authorization ids they act on are derived from the
 * order id by the emulator (`captureIdFor` / `authorizationIdFor`) rather
 * than read back from PayPal. Handing a `CAP-`/`AUTH-` id to real PayPal
 * would target the wrong resource, so every action refuses unless PayPal Emulator is
 * offline — enforced once, in `requireOrder`. Nothing here mirrors online
 * state locally; offline the emulator updates the row itself and fires the
 * matching webhook.
 *
 * `kind: "order"` rows are no longer offline-only, which is what makes that
 * gate reachable rather than theoretical: the recording proxy stores the
 * order it forwarded and a buyer-approval return stores the one it fetched,
 * so a sandbox app's database holds them too (#326). The Payments row hides
 * its buttons on that target for the same reason (#335) — hiding is not
 * enforcement, this is.
 *
 * Offline-only gates the mode, not the caller, so every action also goes
 * through `assertLocalRequest`: a tunnelled or cross-origin caller must not
 * move money in the developer's local data either (#525).
 */

import { isOffline } from "@/lib/env";
import {
  type ActionResult,
  assertLocalRequest,
  fail,
  failThrown,
  refreshDashboard,
  refuseInSnapshot,
} from "@/app/actions/result";
import { setPaymentStatus, getPaymentById } from "@/lib/sync-store";
import { isPayPalId, parseMoney } from "@/lib/action-input";
import { roundMinorUnits } from "@/lib/money";
import {
  getPayPalToken,
  capturePayPalOrder,
  refundCaptureById,
  authorizePayPalOrder,
  captureAuthorizationById,
  voidAuthorizationById,
} from "@/lib/paypal-api";
import {
  emitWebhook,
  orderCompletedWebhooks,
  type WebhookStep,
} from "@/lib/emulator/events";
import { authorizationIdFor, captureIdFor } from "@/lib/emulator/wire";
import { WEBHOOK_EVENTS, isOrder } from "@/types";
import type { Order } from "@/types";

/** Names the surface in `assertLocalRequest`'s refusal. */
const SURFACE = "payment action";

export type OrderActionResult = ActionResult<{
  /**
   * The webhook this action fired. Every action here exists to produce one,
   * so the UI can name it rather than leaving the developer to check the
   * Webhooks page to see whether anything happened.
   */
  firedEvent?: string;
  /**
   * The row this action just changed. Pressing "Capture" is one click from
   * the payment it captured, and the confirmation is where that click
   * belongs. Safe to hand out unconditionally here: every action in this
   * file is offline-gated by requireOrder, so the row is always one of
   * PayPal Emulator's own and the page always resolves.
   */
  href?: string;
  /** Link text for {@link OrderActionResult.href}. */
  hrefLabel?: string;
}>;

/** The payment row's own page, as the toast link for `orderId`. */
function paymentLink(orderId: string): { href: string; hrefLabel: string } {
  return {
    href: `/dashboard/payments/${encodeURIComponent(orderId)}`,
    hrefLabel: "View payment",
  };
}

/**
 * What the toast names for an action that sends several events: each one,
 * in the order it fires (the `PAYMENT_FAILED → SUSPENDED` precedent in
 * app/actions/subscription.ts). Derived from the chain itself, so the label
 * cannot drift from what was sent.
 */
function chainLabel(steps: readonly WebhookStep[]): string {
  return steps.map((step) => step.eventType).join(" → ");
}

const OFFLINE_ONLY =
  "Order actions are offline-only: they drive the local emulator, whose " +
  "capture and authorization ids are derived from the order id and mean " +
  "nothing to real PayPal. Manage real payments from your PayPal account.";

const NOT_AN_ID =
  "That is not a payment id: ids are letters, digits, hyphens and " +
  "underscores. Open the payment from the Payments table and try again.";

/**
 * The single gate every action in this file passes through. Two things are
 * enforced here, server-side, because the UI only hides buttons and hiding is
 * not enforcement:
 *
 * 1. Offline mode. Every action ends up calling an emulator-only endpoint
 *    with an emulator-derived id, so outside offline mode there is nothing
 *    legitimate to do — refuse rather than aim a `CAP-`/`AUTH-` id at the
 *    real PayPal API.
 * 2. An Orders v2 order. A Transaction Search reporting row is refused: its
 *    id is PayPal's transaction_id, which is not guaranteed to identify a
 *    capture (Transaction Search reports many event types), so calling
 *    capture/refund/authorization endpoints with it would target the wrong
 *    resource.
 */
async function requireOrder(
  id: string,
): Promise<{ order: Order; error?: never } | { order?: never; error: string }> {
  if (!(await isOffline())) return { error: OFFLINE_ONLY };
  // Before the lookup, because every action here goes on to interpolate this
  // id (or one derived from it) into a request path.
  if (!isPayPalId(id)) return { error: NOT_AN_ID };
  const payment = await getPaymentById(id);
  if (!payment) return { error: `Payment ${id} not found` };
  if (!isOrder(payment)) {
    return {
      error:
        `${id} is a Transaction Search reporting row, not an Orders v2 order. ` +
        `Its id is a transaction_id (not necessarily a capture id), so PayPal Emulator ` +
        `won't call order or capture endpoints with it. Manage the underlying ` +
        `payment from your PayPal account.`,
    };
  }
  return { order: payment };
}

async function run(
  orderId: string,
  firedEvent: string,
  call: (token: string) => Promise<unknown>,
): Promise<OrderActionResult> {
  const guard = await requireOrder(orderId);
  if (guard.error !== undefined) {
    return fail(guard.error);
  }
  try {
    const token = await getPayPalToken();
    // Offline-only past this point, so the client's base URL is the emulator
    // and the emulator has already updated the row and fired its webhook.
    await call(token);

    refreshDashboard();
    return { success: true, firedEvent, ...paymentLink(orderId) };
  } catch (err) {
    // `run` carries capture, authorize, capture-authorization and void, so
    // the phrase is the one the Payments page's own client fallback uses
    // (components/dashboard/payment-actions.tsx) rather than four guesses at
    // which button was pressed.
    return failThrown("update that payment", err);
  }
}

/** Capture an approved CAPTURE-intent order. */
export async function captureOrderAction(
  orderId: string,
): Promise<OrderActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Capturing an order");
  if (frozen) return frozen;
  // The emulator's capture sends the whole order-completed chain (#1267).
  const fired = chainLabel(
    orderCompletedWebhooks({ id: orderId, type: "order" }),
  );
  return run(orderId, fired, (token) => capturePayPalOrder(token, orderId));
}

/**
 * Refund a captured payment, fully or partially. `amount` omitted refunds
 * whatever remains — the emulator tracks the running total and sets the
 * row's REFUNDED / PARTIALLY_REFUNDED status itself.
 */
export async function refundOrderAction(
  orderId: string,
  amount?: number,
): Promise<OrderActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Refunding a capture");
  if (frozen) return frozen;
  const guard = await requireOrder(orderId);
  if (guard.error !== undefined) {
    return fail(guard.error);
  }
  const order = guard.order;

  // A partial refund's amount is parsed HERE rather than handed to
  // `toFixed(2)`, which turns NaN into the string "NaN" and a negative into a
  // negative refund body — neither of which this action should ever send.
  let refund: { value: string; currencyCode: string } | undefined;
  if (amount != null) {
    const value = parseMoney(amount);
    if (value === null) {
      return fail(
        "Enter a refund amount greater than zero with at most two decimal places.",
      );
    }
    // The stored row already says how much of this capture is still
    // refundable, so an over-refund is refused before it is sent. The
    // emulator refuses it too (REFUND_AMOUNT_EXCEEDED) — this is what keeps
    // the request off the wire, and it is the only place the ceiling can be
    // named in the developer's own currency.
    const remaining = roundMinorUnits(
      order.amount - (order.refundedAmount ?? 0),
    );
    if (Number(value) > remaining) {
      return fail(
        `A refund of ${value} exceeds the ${remaining.toFixed(2)} ${order.currency} still refundable on ${orderId}.`,
      );
    }
    refund = { value, currencyCode: order.currency };
  }

  try {
    const token = await getPayPalToken();
    // `captureIdFor` synthesises the id from the order id. Safe: requireOrder
    // has established offline mode, so this can only reach the emulator,
    // which mints capture ids the same way.
    await refundCaptureById(token, captureIdFor(orderId), refund);

    refreshDashboard();
    return {
      success: true,
      firedEvent: WEBHOOK_EVENTS.CAPTURE_REFUNDED,
      ...paymentLink(orderId),
    };
  } catch (err) {
    return failThrown("refund that payment", err);
  }
}

/**
 * Resolve a PENDING_SETTLEMENT (eCheck) capture — time travel standing in
 * for the days a real eCheck takes to clear. "complete" fires
 * PAYMENT.CAPTURE.COMPLETED then CHECKOUT.ORDER.COMPLETED (fulfil now: an
 * order-level handler must not ship before the eCheck clears, so its event
 * comes with the settlement, not the PENDING capture); "deny" fires
 * PAYMENT.CAPTURE.DENIED alone (the money never arrived).
 */
export async function settleCaptureAction(
  orderId: string,
  outcome: "complete" | "deny",
): Promise<OrderActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Settling a capture");
  if (frozen) return frozen;
  const guard = await requireOrder(orderId);
  if (guard.error !== undefined) {
    return fail(guard.error);
  }
  // Two outcomes, and the difference between them is whether the money
  // arrived: anything else must not fall through to the denial.
  if (outcome !== "complete" && outcome !== "deny") {
    return fail("Settlement outcome must be complete or deny.");
  }
  const order = guard.order;
  try {
    if (order.status !== "PENDING_SETTLEMENT") {
      return fail(`Nothing to settle: status is ${order.status}`);
    }

    const resource = {
      id: order.id,
      type: "order" as const,
      amount: order.amount,
      currency: order.currency,
      customer: order.customer,
      // Emulator-derived, and only reachable offline (see requireOrder).
      captureId: captureIdFor(order.id),
    };
    // One decision for the row's new status and the events that announce
    // it, so the two can't disagree.
    const settled = outcome === "complete";
    const steps = settled
      ? orderCompletedWebhooks(resource)
      : [{ eventType: WEBHOOK_EVENTS.CAPTURE_DENIED, resource }];
    await setPaymentStatus(orderId, settled ? "COMPLETED" : "DECLINED");
    // Awaited one by one, so the feed and the forward target see the
    // capture's event before the order's.
    for (const step of steps) {
      await emitWebhook(step.eventType, step.resource);
    }

    refreshDashboard();
    return {
      success: true,
      firedEvent: chainLabel(steps),
      ...paymentLink(orderId),
    };
  } catch (err) {
    return failThrown("settle that capture", err);
  }
}

/** Authorize an approved AUTHORIZE-intent order (reserve funds). */
export async function authorizeOrderAction(
  orderId: string,
): Promise<OrderActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Authorizing an order");
  if (frozen) return frozen;
  return run(orderId, WEBHOOK_EVENTS.AUTHORIZATION_CREATED, (token) =>
    authorizePayPalOrder(token, orderId),
  );
}

/** Capture a reserved authorization (move the funds). */
export async function captureAuthorizationAction(
  orderId: string,
): Promise<OrderActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Capturing an authorization");
  if (frozen) return frozen;
  // `authorizationIdFor` is emulator-derived; `run` goes through requireOrder,
  // which refuses outside offline mode, so this id only ever reaches the
  // emulator that minted it.
  return run(orderId, WEBHOOK_EVENTS.CAPTURE_COMPLETED, (token) =>
    captureAuthorizationById(token, authorizationIdFor(orderId)),
  );
}

/** Void a reserved authorization (release the funds). Terminal. */
export async function voidAuthorizationAction(
  orderId: string,
): Promise<OrderActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Voiding an authorization");
  if (frozen) return frozen;
  // Emulator-derived id, offline-gated by requireOrder — see above.
  return run(orderId, WEBHOOK_EVENTS.AUTHORIZATION_VOIDED, (token) =>
    voidAuthorizationById(token, authorizationIdFor(orderId)),
  );
}
