/**
 * The resource a mock webhook fire carries for a stored order or subscriber:
 * the record's own id, amount, currency, customer and status, so the
 * developer's handler gets a payload it can look up.
 *
 * One definition for the Test Lab's resource picker
 * (components/dashboard/test-lab/simulator-panel.tsx) and for a fire that
 * names a resource by id (POST /api/paypal-emulator/webhooks/fire and MCP
 * `fire_mock_webhook`, through lib/webhook-fire.ts), so a fire from a test
 * suite and a click in the dashboard send the same payload. Pure, so the
 * client component can import it.
 */

import type { EmulatorResource } from "@/lib/emulator/events";
import { orderIntent, type PaymentRecord, type Subscriber } from "@/types";

/** A stored payment row as the resource of an order event. */
export function paymentFireResource(payment: PaymentRecord): EmulatorResource {
  return {
    id: payment.id,
    type: "order",
    // Only an Orders v2 order carries an intent: a reporting row leaves it
    // unset rather than claiming CAPTURE.
    intent: orderIntent(payment),
    amount: payment.amount,
    currency: payment.currency,
    // The raw email, not a display label: a handler looks the customer up
    // by it, so "unknown" must never reach the payload. An empty one stays
    // empty, and the console's chips drop it (app/actions/sandbox.ts,
    // resourceMeta).
    customer: payment.customer,
    status: payment.status,
  };
}

/** A stored subscriber as the resource of a subscription event. */
export function subscriberFireResource(
  subscriber: Subscriber,
): EmulatorResource {
  return {
    id: subscriber.id,
    type: "subscription",
    // Amount and currency only where PayPal stated them (#881): a
    // subscription with no price fires its events without one.
    ...subscriber.price,
    customer: subscriber.email,
    planId: subscriber.planId,
    planName: subscriber.planName,
    status: subscriber.status,
  };
}
