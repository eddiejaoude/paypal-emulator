/**
 * React keys for the two lists PayPal Emulator renders from rows that carry no id.
 *
 * A payment's timeline and a webhook's delivery attempts are both derived,
 * append-and-reorder collections: `buildTimeline` sorts by timestamp, and a
 * retry adds an attempt. Keyed by array index, a refresh that inserts a row
 * hands the new row the previous occupant's key, so React reuses that DOM node
 * and any state attached to it — the "wrong row expanded after a retry" class
 * of bug. Neither type has a stored id (`types/index.ts`), so the key is
 * derived from the fields that identify the row, with a `#n` occurrence
 * suffix for rows that really are identical — the same disambiguation
 * `lib/payment-key.ts` applies to reporting rows.
 */

import type { PaymentTimelineEvent, WebhookDeliveryAttempt } from "@/types";

/** Separator inside a key — a control char no formatted field holds. */
const FIELD = "\u001f";

/** A row paired with the key it should be rendered under. */
export interface Keyed<T> {
  key: string;
  row: T;
}

/**
 * Pair every row with a stable key derived from its content.
 *
 * Two rows with identical content are indistinguishable to the reader, but
 * React still needs distinct keys, so the second and later occurrences get a
 * `#n` suffix. Content decides the key, never position: the same row keeps its
 * key when the list is re-sorted or grown.
 */
export function withKeys<T>(
  rows: readonly T[],
  contentOf: (row: T) => string,
): Array<Keyed<T>> {
  const seen = new Map<string, number>();
  return rows.map((row) => {
    const content = contentOf(row);
    const occurrence = (seen.get(content) ?? 0) + 1;
    seen.set(content, occurrence);
    return {
      key: occurrence === 1 ? content : `${content}#${occurrence}`,
      row,
    };
  });
}

/**
 * A payment timeline entry's identity: when it happened, what kind of step it
 * was, and its text. `detail` is in because two webhook entries at the same
 * instant differ only there (`lib/paypal.ts` builds "Webhook fired" rows from
 * the event type).
 */
export function paymentTimelineKey(event: PaymentTimelineEvent): string {
  return [event.timestamp, event.type, event.label, event.detail ?? ""].join(
    FIELD,
  );
}

/**
 * A delivery attempt's identity: the instant PayPal Emulator made the call, where it
 * went, and how it ended. A retry always produces a later timestamp, so this
 * survives the drawer re-fetching after a retry.
 */
export function deliveryAttemptKey(attempt: WebhookDeliveryAttempt): string {
  return [
    attempt.timestamp,
    attempt.url,
    attempt.httpStatus === null ? "none" : String(attempt.httpStatus),
    attempt.error ?? "",
  ].join(FIELD);
}
