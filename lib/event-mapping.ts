/**
 * Pure mapping from a stored ReceivedEvent (tunnel/emulator delivery) to the
 * WebhookEvent shape the UI renders. Shared by the data layer and the sample
 * catalog so the two can never disagree about how an event is presented.
 */

import type {
  ForwardAttempt,
  ReceivedEvent,
  ReceivedEventSummary,
} from "@/lib/webhook-store";
import { parseJson } from "@/lib/row-parse";
import { orderIdForCapture } from "@/lib/emulator/wire";
import type {
  WebhookEvent,
  WebhookEventSummary,
  WebhookDeliveryStatus,
  WebhookDeliveryAttempt,
} from "@/types";

/**
 * Pull the order id out of a delivered resource.
 *
 * Real PayPal capture webhooks put the CAPTURE id in resource.id and the
 * order id in resource.supplementary_data.related_ids.order_id (the emulator
 * mirrors this). A REFUND resource — what PAYMENT.CAPTURE.REFUNDED carries —
 * has no supplementary_data at all: the only thing it names is the capture it
 * reversed, in its `up` link. The emulator's capture ids are derived
 * (ORD-X ⇄ CAP-X, and CAP-X-2 for an authorization's second capture, see
 * orderIdForCapture in lib/emulator/wire.ts), so for its own deliveries the
 * order is recoverable from that link — which is what keeps a refund on its
 * order's timeline offline.
 */
export function extractRelatedOrderId(
  resource: Record<string, unknown> | undefined,
): string | undefined {
  const supp = resource?.supplementary_data as
    Record<string, unknown> | undefined;
  const related = supp?.related_ids as Record<string, unknown> | undefined;
  if (related?.order_id) return String(related.order_id);

  const links = Array.isArray(resource?.links)
    ? (resource.links as Array<Record<string, unknown>>)
    : [];
  const up = links.find((link) => link.rel === "up");
  const capture = /\/v2\/payments\/captures\/(CAP-[A-Z0-9-]+)$/.exec(
    String(up?.href ?? ""),
  );
  const capturedId = capture?.[1];
  return capturedId ? (orderIdForCapture(capturedId) ?? undefined) : undefined;
}

/**
 * The ids a delivery is cross-referenced BY: what it is about, and what it
 * ties back to. Every list, feed, stat and timeline read matches on these.
 */
export interface EventRefs {
  resourceId: string;
  resourceType: string;
  relatedOrderId?: string;
  relatedSubscriptionId?: string;
}

/**
 * Read the cross-referencing ids out of a delivery body.
 *
 * Called ONCE per delivery, at insert time (webhook-store's eventInsertArgs),
 * and stored in columns. Reads take them from those columns instead: the
 * Payments and Customers pages match every listed row against every recent
 * event, which used to mean a JSON.parse of every stored body on every
 * render. The SQL in ensureSchema's backfill reads the same paths.
 */
export function extractEventRefs(rawBody: string): EventRefs {
  const payload = parseJson<Record<string, unknown>>(rawBody, {});
  const resource = payload.resource as Record<string, unknown> | undefined;
  return {
    // A dispute resource is keyed by dispute_id — PayPal's Customer Disputes
    // v1 object has no `id` field, so that is the id to cross-reference it by.
    resourceId: String(resource?.id ?? resource?.dispute_id ?? ""),
    resourceType: String(payload.resource_type ?? ""),
    relatedOrderId: extractRelatedOrderId(resource),
    // Sale events (subscription payments) reference their subscription here
    relatedSubscriptionId: resource?.billing_agreement_id
      ? String(resource.billing_agreement_id)
      : undefined,
  };
}

/**
 * The ids a delivery can name a PAYMENT by, the explicit link first: the
 * order a capture, authorization or refund ties back to, then what the
 * delivery is about (an order event's own order id). One rule for the payment
 * timeline (buildTimeline in lib/paypal.ts), the customer timeline and the
 * Activity groups (lib/activity-groups.ts, #984), so the three can never
 * disagree about which deliveries belong to a payment. An empty id names
 * nothing.
 */
export function paymentIdsNamedBy(
  refs: Pick<EventRefs, "resourceId" | "relatedOrderId">,
): string[] {
  return [refs.relatedOrderId, refs.resourceId].filter(
    (id): id is string => !!id,
  );
}

/**
 * The ids a delivery can name a SUBSCRIPTION by, the explicit link first:
 * the subscription a sale's `billing_agreement_id` names, then what the
 * delivery is about (a BILLING.SUBSCRIPTION.* event's own id). Shared the
 * same way as paymentIdsNamedBy.
 */
export function subscriptionIdsNamedBy(
  refs: Pick<EventRefs, "resourceId" | "relatedSubscriptionId">,
): string[] {
  return [refs.relatedSubscriptionId, refs.resourceId].filter(
    (id): id is string => !!id,
  );
}

/**
 * How many attempts were Studio's Retry forward re-sending the delivery.
 *
 * A PayPal redelivery is not counted: since #345 it reaches the handler as
 * another delivery, and calling it a retry would say Studio re-sent
 * something it did not. An attempt recorded before attempts carried a
 * trigger is counted the way it always was, every one after the first.
 */
export function retryCount(attempts: readonly ForwardAttempt[]): number {
  return attempts.filter((a, index) =>
    a.trigger ? a.trigger === "retry" : index > 0,
  ).length;
}

/**
 * Map a stored delivery to the payload-free WebhookEvent shape the lists,
 * feeds and timelines render.
 *
 * Nothing is parsed here: the resource ids come from their own columns, so
 * this is pure field shuffling no matter how many rows it runs over.
 */
export function toWebhookEventSummary(
  e: ReceivedEventSummary,
): WebhookEventSummary {
  // Four independent facts, one presented status. Order matters: a rejected
  // delivery that the development bypass relayed anyway HAS attempts, so it
  // reports its real delivery outcome and carries blockReason alongside.
  const status: WebhookDeliveryStatus = e.forwarded
    ? "DELIVERED"
    : e.attempts.length > 0
      ? "FAILED"
      : e.forwardBlockReason
        ? "BLOCKED"
        : "PENDING";

  const attempts: WebhookDeliveryAttempt[] = e.attempts.map((a) => ({
    timestamp: a.timestamp,
    httpStatus: a.status ?? 0,
    latencyMs: a.latencyMs,
    url: a.targetUrl,
    error: a.error,
    ...(a.transmissionId ? { transmissionId: a.transmissionId } : {}),
    ...(a.trigger ? { trigger: a.trigger } : {}),
  }));

  return {
    id: e.id,
    type: e.type,
    status,
    resourceId: e.resourceId ?? "",
    resourceType: e.resourceType ?? "",
    relatedOrderId: e.relatedOrderId,
    relatedSubscriptionId: e.relatedSubscriptionId,
    verification: e.verification ?? "unverified",
    blockReason: e.forwardBlockReason ?? null,
    origin: e.origin ?? "unknown",
    // `?? false` would erase the third state: an event stored before Studio
    // tracked processing is UNKNOWN, not "not applied".
    processed: e.processed ?? null,
    processedReason: e.processedReason ?? null,
    faultCase: e.faultCase ?? null,
    timestamp: e.receivedAt,
    retries: retryCount(e.attempts),
    attempts,
  };
}

/**
 * Map a stored ReceivedEvent to the full WebhookEvent, body included.
 *
 * The parse here is the reason this overload exists at all, and why only the
 * single-event drawer and the fixture download read raw_body: `payload` is
 * the one field that genuinely needs the whole body.
 */
export function toWebhookEvent(e: ReceivedEvent): WebhookEvent {
  return {
    ...toWebhookEventSummary(e),
    payload: parseJson<Record<string, unknown>>(e.rawBody, {}),
  };
}
