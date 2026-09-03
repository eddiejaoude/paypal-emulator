/**
 * Pure mapping from a stored ReceivedEvent (tunnel/emulator delivery) to the
 * WebhookEvent shape the UI renders. Shared by the data layer and the sample
 * catalog so the two can never disagree about how an event is presented.
 */

import type { ReceivedEvent, ReceivedEventSummary } from "@/lib/webhook-store";
import { parseJson } from "@/lib/row-parse";
import type {
  WebhookEvent,
  WebhookEventSummary,
  WebhookDeliveryStatus,
  WebhookDeliveryAttempt,
} from "@/types";

/**
 * Pull the order id out of a capture resource. Real PayPal capture webhooks
 * put the CAPTURE id in resource.id and the order id in
 * resource.supplementary_data.related_ids.order_id (the emulator mirrors this).
 */
export function extractRelatedOrderId(
  resource: Record<string, unknown> | undefined,
): string | undefined {
  const supp = resource?.supplementary_data as
    | Record<string, unknown>
    | undefined;
  const related = supp?.related_ids as Record<string, unknown> | undefined;
  return related?.order_id ? String(related.order_id) : undefined;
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
 * render. The SQL in ensureSchema's backfill reads the same four paths.
 */
export function extractEventRefs(rawBody: string): EventRefs {
  const payload = parseJson<Record<string, unknown>>(rawBody, {});
  const resource = payload.resource as Record<string, unknown> | undefined;
  return {
    resourceId: String(resource?.id ?? ""),
    resourceType: String(payload.resource_type ?? ""),
    relatedOrderId: extractRelatedOrderId(resource),
    // Sale events (subscription payments) reference their subscription here
    relatedSubscriptionId: resource?.billing_agreement_id
      ? String(resource.billing_agreement_id)
      : undefined,
  };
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
    timestamp: e.receivedAt,
    retries: Math.max(0, e.attempts.length - 1),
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
