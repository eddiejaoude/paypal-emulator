/**
 * Shared webhook event → local state processing.
 *
 * Parses an incoming PayPal webhook body and updates the relevant SQLite
 * tables so subscribers and payment statuses stay current without a manual
 * sync. Used by the webhook route (tunnel deliveries whose signature PayPal
 * verified) and by the poller (events fetched from PayPal's own API, whose
 * authenticity comes from provenance) — one implementation, so the two
 * ingestion paths can never apply different transitions.
 *
 * Returns what the event came to: applied, or skipped with the reason a body
 * PayPal Emulator could not act on was refused (lib/webhook-policy.ts, ProcessOutcome).
 * A real fault is a throw. Both callers catch it, log it with the event's id
 * and type, and record the event as not applied, so a processing hiccup never
 * breaks event receipt and never passes for an apply.
 *
 * The one PayPal read here (a plan PayPal Emulator has not synced, to price a
 * subscriber) asks as the profile the delivery belongs to, which only the
 * caller knows: it hands in the token getter. A tunnel delivery passes its
 * endpoint owner's token, the poller the token of the profile it polls as.
 */

import "server-only";

import {
  upsertSubscriber,
  updateSubscriberStatus,
  updateSubscriberFromEvent,
  getSubscriberById,
  getPaymentById,
  insertWebhookObservation,
  type SubscriberEventUpdate,
} from "@/lib/sync-store";
import { isOrder, PAYMENT_SOURCE_RANK, WEBHOOK_EVENTS } from "@/types";
import {
  isDocumentedSubscriptionStatus,
  NEXT_BILLING_UNSET,
  parseSubscriptionStatus,
} from "@/lib/subscription-status";
import type { Order, StoredPayment, Subscriber } from "@/types";
import type { ProcessOutcome, ProcessSkipReason } from "@/lib/webhook-policy";
import { isRecord } from "@/lib/type-guards";
import { resolvePlan, subscriptionPrice } from "@/lib/subscription-mapping";
import { parseWireMoney, type WireMoney } from "@/lib/money";
import {
  captureOrderId,
  orderFromCapture,
  type CaptureWireResource,
} from "@/lib/order-mapping";
import { orderIdForCapture } from "@/lib/emulator/wire";
import { eventBus, REFRESH_UI } from "@/lib/event-bus";
import { nowIso } from "@/lib/now";

/**
 * The capture events that describe a capture's own state. REFUNDED and
 * REVERSED are not here: their resource is the refund, not the capture, so
 * it carries neither the capture's status nor its fee.
 */
const CAPTURE_STATE_EVENTS: readonly string[] = [
  WEBHOOK_EVENTS.CAPTURE_COMPLETED,
  WEBHOOK_EVENTS.CAPTURE_PENDING,
  WEBHOOK_EVENTS.CAPTURE_DECLINED,
];

/**
 * The stored order row for `orderId` and the provenance it was stored with,
 * or null when there is none. A row key that resolves to a reporting row is
 * not an order to confirm.
 *
 * The two come back apart because they go to different places: the rank
 * check needs the source, and the order goes on to orderFromCapture, whose
 * spread would otherwise carry the old `source` into the new row's `raw`
 * beside a `source` column that says `webhook`.
 */
async function storedOrder(
  orderId: string,
): Promise<{ order: Order; source: StoredPayment["source"] } | null> {
  const payment = await getPaymentById(orderId);
  if (!payment || !isOrder(payment)) return null;
  const { source, ...order } = payment;
  return { order, source };
}

/**
 * A capture PayPal told PayPal Emulator about, written onto the order it belongs to
 * as a `webhook` row: listed and marked `confirmed`, never counted, and
 * superseded by the reporting row that names the order with type ODR when
 * Transaction Search publishes it (#334).
 *
 * This is the only thing that makes a fresh capture visible at all: PayPal
 * takes up to three hours to publish it to Transaction Search, so no sync,
 * however frequent, could return it sooner.
 *
 * Reached only through processWebhookEvent, whose callers are the verified
 * branch of the webhook route and the poller: a forged, held, unverifiable or
 * PayPal Emulator-signed delivery never gets here (lib/webhook-ingest.ts).
 *
 * Which order: the one PayPal names in `supplementary_data.related_ids`.
 * When the capture names none, an emulator capture id (`CAP-X`) still leads
 * to its order (`ORD-X`, lib/emulator/wire.ts orderIdForCapture), but only to
 * one PayPal Emulator already holds: an id's shape is enough to find a row, never to
 * invent one.
 *
 * A row that outranks a confirmation (the ledger: `reporting` or `emulator`)
 * is left alone. The store would keep its provenance anyway, but it would
 * still take the event's status and fee over the ledger's own.
 *
 * So is an order the ledger already reports under its own row: a reporting
 * row naming it with type ODR. That row replaced the observation when a sync
 * brought it in, so a capture event arriving after it (a PayPal redelivery,
 * or the poll relay resuming from a watermark up to 30 days old) would list
 * the payment twice and announce it as new activity. The store decides that
 * in the write itself (insertWebhookObservation), because a sync can commit
 * while this is still reading (#1159).
 */
async function confirmCapture(resource: CaptureWireResource): Promise<void> {
  const named = captureOrderId(resource);
  let orderId = named;
  let stored = named ? await storedOrder(named) : null;
  if (!orderId) {
    const derived =
      typeof resource.id === "string" ? orderIdForCapture(resource.id) : null;
    stored = derived ? await storedOrder(derived) : null;
    if (!stored) return;
    orderId = stored.order.id;
  }
  if (
    stored &&
    PAYMENT_SOURCE_RANK[stored.source] > PAYMENT_SOURCE_RANK.webhook
  ) {
    return;
  }
  const order = orderFromCapture(resource, orderId, stored?.order ?? null);
  if (!order) return;
  if (!(await insertWebhookObservation(order))) return;
  // The delivery's own broadcast went out when it was stored, before this
  // ran (processing is fire-and-forget), so the row needs a nudge of its own
  // or the Payments page would show it only on the next unrelated refresh.
  eventBus.emit(REFRESH_UI);
}

/** A non-empty string the resource carries at `value`, or undefined. */
function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * The plan columns a resource naming `planId` changes on `stored`. The same
 * plan changes nothing but a name PayPal states. A different plan takes its
 * name and recurring price from PayPal Emulator's synced copy or, failing that, from
 * PayPal (lib/subscription-mapping.ts). A different plan that states no
 * price, or that PayPal could not be asked about, leaves the price unknown
 * (#881): the stored price describes the plan the subscriber has left, and
 * the emulator's own revise applies the same rule (lib/emulator/events.ts).
 * A failed lookup still costs nothing else in the event (the status, the
 * plan id) for a subscriber PayPal Emulator already has.
 */
async function planChange(
  stored: Subscriber,
  planId: string | undefined,
  planName: string | undefined,
  token: () => Promise<string>,
): Promise<SubscriberEventUpdate> {
  if (!planId || planId === stored.planId) return planName ? { planName } : {};
  let plan;
  try {
    plan = await resolvePlan(planId, token);
  } catch (err) {
    console.warn(
      `[paypal-emulator] Could not read plan ${planId} from PayPal for subscription ${stored.id}, so its price is stored as unknown: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return {
    planId,
    planName: planName ?? plan?.name ?? planId,
    price: plan?.price ?? null,
  };
}

/** The outcome for an event PayPal Emulator read but did not act on. */
function skipped(reason: ProcessSkipReason): ProcessOutcome {
  return { outcome: "skipped", reason };
}

const APPLIED: ProcessOutcome = { outcome: "applied" };

/**
 * Apply one event to PayPal Emulator's tables. `token` gets a PayPal token for the
 * profile the event belongs to; it is asked only when a plan PayPal Emulator has not
 * synced has to be read.
 */
export async function processWebhookEvent(
  eventType: string,
  rawBody: string,
  token: () => Promise<string>,
): Promise<ProcessOutcome> {
  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return skipped("body-not-json");
  }
  // `null`, an array or a scalar is valid JSON with no fields to read, the
  // same "nothing to apply" as an envelope whose resource is missing.
  const resource = isRecord(payload) ? payload.resource : undefined;
  if (!isRecord(resource)) return skipped("no-resource");

  // ── Billing subscription events ──────────────────────────────────────────

  if (eventType.startsWith("BILLING.SUBSCRIPTION.")) {
    const subId = String(resource.id ?? "");
    if (!subId) return skipped("no-subscription-id");

    // Each field only when the resource carries it: an event changes what it
    // reports and nothing else. Defaulting an absent field here is what once
    // stored 0 USD over a trial subscriber's real price (issue #840).
    const subscriber = resource.subscriber as
      Record<string, unknown> | undefined;
    const billingInfo = resource.billing_info as
      Record<string, unknown> | undefined;
    const lastPayment = (
      billingInfo?.last_payment as Record<string, unknown> | undefined
    )?.amount as WireMoney | undefined;
    const email = text(subscriber?.email_address);
    const nextBillingDate = text(billingInfo?.next_billing_time);
    const planId = text(resource.plan_id);
    const planName = text(
      (resource.plan as Record<string, unknown> | undefined)?.name,
    );

    switch (eventType) {
      case WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED: {
        const stored = await getSubscriberById(subId);
        if (stored) {
          const paid = parseWireMoney(lastPayment);
          await updateSubscriberFromEvent(subId, {
            ...(await planChange(stored, planId, planName, token)),
            status: "ACTIVE",
            ...(nextBillingDate ? { nextBillingDate } : {}),
            ...(email ? { email } : {}),
            // After the plan change, so what the buyer paid beats the plan.
            ...(paid ? { price: paid } : {}),
          });
          break;
        }
        const plan = await resolvePlan(planId, token);
        const price = subscriptionPrice(lastPayment, plan);
        // No last payment, and neither PayPal Emulator's synced plans nor PayPal state
        // a price for the plan. A row priced 0 USD would state one PayPal
        // never did, and nothing else ever creates this subscriber, so the
        // event is refused. A decision with a known cause, not a fault: it is
        // skipped with that cause, which the drawer states in words, rather
        // than thrown into the server log (#876). A PayPal plan read that
        // fails is still a throw, from resolvePlan above.
        if (!price) return skipped("no-price");
        await upsertSubscriber({
          id: subId,
          planId: planId ?? "",
          planName: planName ?? plan?.name ?? planId ?? "",
          email: email ?? "",
          status: "ACTIVE",
          nextBillingDate: nextBillingDate ?? NEXT_BILLING_UNSET,
          price,
          createdAt: text(resource.create_time) ?? nowIso(),
        });
        break;
      }
      case WEBHOOK_EVENTS.SUBSCRIPTION_UPDATED: {
        // A plan change (revise): re-map the local record to the plan the
        // resource now carries, priced by that plan rather than by
        // last_payment, which still describes the previous plan. Entitlement
        // re-mapping is the developer's handler's job; PayPal Emulator just mirrors
        // the subscription.
        if (!planId) break;
        const stored = await getSubscriberById(subId);
        if (stored) {
          await updateSubscriberFromEvent(
            subId,
            await planChange(stored, planId, planName, token),
          );
        }
        break;
      }
      case WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED:
        await updateSubscriberStatus(subId, "CANCELLED");
        break;
      case WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED:
        await updateSubscriberStatus(subId, "SUSPENDED");
        break;
      // The term ran out. PayPal's clock fires this, and a subscription that
      // keeps reading ACTIVE afterwards is a subscription whose access never
      // ends — the whole reason the event exists.
      case WEBHOOK_EVENTS.SUBSCRIPTION_EXPIRED:
        await updateSubscriberStatus(subId, "EXPIRED");
        break;
      case WEBHOOK_EVENTS.SUBSCRIPTION_PAYMENT_FAILED: {
        // A failed payment does not itself suspend a subscription — PayPal
        // retries per the plan's payment_preferences and emits
        // BILLING.SUBSCRIPTION.SUSPENDED only if it gives up. The delivered
        // subscription resource carries its real status; mirror that instead
        // of inventing a transition — and only when PayPal named a status
        // this build documents, since writing UNKNOWN over a status PayPal Emulator
        // already knows would lose information the event never contested.
        const status = parseSubscriptionStatus(resource.status);
        if (isDocumentedSubscriptionStatus(status)) {
          await updateSubscriberStatus(subId, status);
        }
        break;
      }
      default:
        return skipped("unsupported-event-type");
    }
    return APPLIED;
  }

  // ── Subscription payments ─────────────────────────────────────────────────
  //
  // Successful subscription billing arrives as PAYMENT.SALE.COMPLETED (a v1
  // sale resource), NOT as a BILLING.SUBSCRIPTION.* event. The sale carries
  // its subscription id in billing_agreement_id; a completed payment means
  // the subscription is active.
  if (eventType === WEBHOOK_EVENTS.SALE_COMPLETED) {
    const subId = String(resource.billing_agreement_id ?? "");
    if (!subId) return skipped("no-subscription-id");
    // A v1 sale states its money as `{ total, currency }`. It prices only a
    // subscriber stored with no known price (#881): a sale's total can carry
    // a prorated cycle, shipping or a captured balance, so it never replaces
    // a price PayPal Emulator already has.
    const amount = resource.amount as Record<string, unknown> | undefined;
    const paid = parseWireMoney({
      value: amount?.total,
      currency_code: amount?.currency,
    });
    const unpriced =
      paid !== null && (await getSubscriberById(subId))?.price === null;
    await updateSubscriberFromEvent(subId, {
      status: "ACTIVE",
      ...(paid && unpriced ? { price: paid } : {}),
    });
    return APPLIED;
  }

  // ── Order captures ────────────────────────────────────────────────────────
  if (CAPTURE_STATE_EVENTS.includes(eventType)) {
    await confirmCapture(resource);
    return APPLIED;
  }
  return skipped("unsupported-event-type");
}
