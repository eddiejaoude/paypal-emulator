/**
 * Pure mapping from a stored ReceivedEvent (tunnel/emulator delivery) to the
 * WebhookEvent shape the UI renders. Shared by the data layer and the sample
 * catalog so the two can never disagree about how an event is presented.
 */

import type { ReceivedEvent } from "@/lib/webhook-store";
import type {
  WebhookEvent,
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
 * Map a stored ReceivedEvent to the WebhookEvent shape used by the UI.
 * Parses rawBody to extract payload + resource details.
 */
export function toWebhookEvent(e: ReceivedEvent): WebhookEvent {
  let payload: Record<string, unknown> = {};
  let resourceType = "";
  let resourceId = "";
  let relatedOrderId: string | undefined;
  let relatedSubscriptionId: string | undefined;

  try {
    payload = JSON.parse(e.rawBody) as Record<string, unknown>;
    resourceType = String(payload.resource_type ?? "");
    const resource = payload.resource as Record<string, unknown> | undefined;
    resourceId = String(resource?.id ?? "");
    relatedOrderId = extractRelatedOrderId(resource);
    // Sale events (subscription payments) reference their subscription here
    relatedSubscriptionId = resource?.billing_agreement_id
      ? String(resource.billing_agreement_id)
      : undefined;
  } catch {
    // malformed body — leave fields empty
  }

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
    resourceId,
    resourceType,
    relatedOrderId,
    relatedSubscriptionId,
    verification: e.verification ?? "unverified",
    blockReason: e.forwardBlockReason ?? null,
    origin: e.origin ?? "unknown",
    // `?? false` would erase the third state: an event stored before Studio
    // tracked processing is UNKNOWN, not "not applied".
    processed: e.processed ?? null,
    timestamp: e.receivedAt,
    retries: Math.max(0, e.attempts.length - 1),
    payload,
    attempts,
  };
}
