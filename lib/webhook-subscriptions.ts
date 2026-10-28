import "server-only";

/**
 * What PayPal Emulator subscribes its webhook endpoints to, and how a subscription
 * list is judged.
 *
 * One list, used by both registration paths — the tunnel (lib/tunnel-webhook.ts)
 * and the manual endpoint form (app/actions/webhook.ts). They used to disagree:
 * the tunnel registered the catch-all `*` while the form named every type, so
 * the health check below reported a tunnel endpoint as missing the very events
 * it was receiving.
 *
 * The list is the coverage catalogue's own types (lib/coverage.ts), because the
 * catalogue is what PayPal Emulator judges a handler against: subscribing to exactly
 * those means every row of the Handler Coverage report is reachable, and no
 * row can be permanently "Never seen" because PayPal was never asked to send
 * it. PayPal's reference registers explicit types rather than `*`, and an
 * explicit list is also what makes the subscription auditable from the
 * Webhooks page.
 */

import { TRACKED_EVENTS } from "@/lib/coverage";

/**
 * PayPal's catch-all subscription: an endpoint carrying it receives every
 * event type, present and future. PayPal Emulator no longer registers it, but PayPal
 * apps set up elsewhere (or by an older PayPal Emulator) still carry it, so anything
 * reading a subscription list has to understand it.
 */
export const EVENT_CATCH_ALL = "*";

/** The explicit event types PayPal Emulator registers an endpoint for. */
export const TRACKED_EVENT_TYPES: readonly string[] = TRACKED_EVENTS.map(
  (event) => event.type,
);

/**
 * Which of `required` an endpoint subscribed to `subscribed` would not
 * receive. `*` covers everything, so it leaves nothing missing.
 */
export function missingEventTypes(
  subscribed: readonly string[],
  required: readonly string[],
): string[] {
  if (subscribed.includes(EVENT_CATCH_ALL)) return [];
  return required.filter((type) => !subscribed.includes(type));
}
