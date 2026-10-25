/**
 * PayPal API emulator — the request handlers behind /api/mock/*.
 *
 * These mirror the PayPal REST endpoints a server-side integration actually
 * calls (OAuth, Orders v2, Subscriptions, webhook verification) and are backed
 * by PayPal Emulator's SQLite store, so state is real: a created order can be fetched,
 * captured, and refunded, and each transition is reflected in the dashboard.
 *
 * Capturing an order or creating a subscription also fires the matching webhook
 * to PAYPAL_EMULATOR_FORWARD_URL, so a developer's create → capture flow drives their
 * webhook handler end to end with no PayPal account and no internet.
 *
 * This module is the public entry — the one import path PayPal Emulator's own callers
 * (the /api/mock route, the Server Actions, the journeys and the tests) use.
 * Behind it, one module per PayPal API:
 *
 *   handlers/router.ts        path matching, dispatch, 404
 *   handlers/oauth.ts         POST /v1/oauth2/token
 *   handlers/orders.ts        Orders v2
 *   handlers/tracking.ts      Orders v2 shipment tracking + the tracker PATCH
 *   handlers/payments.ts      Payments v2 (captures, authorizations, refunds)
 *   handlers/subscriptions.ts Subscriptions v1
 *   handlers/plans.ts         Billing plans + Catalog products
 *   handlers/disputes.ts      Customer Disputes v1
 *   handlers/webhooks.ts      Webhooks v1 (endpoints, events, verification)
 *   handlers/invoicing.ts     Invoicing v2
 *   handlers/payouts.ts       Payouts v1 (batches and items)
 *   handlers/reporting.ts     Transaction Search v1 — the balances endpoint
 *   handlers/vault.ts         Payment Method Tokens v3 (the vault)
 *   handlers/approve.ts       the buyer-approval leg
 *
 * plus two leaves those share: handlers/payment-objects.ts (the capture and
 * authorization a stored order projects) and handlers/open-dispute.ts (the
 * simulated dispute a capture or the Disputes page opens).
 */

export { openDisputeForOrder } from "@/lib/emulator/handlers/open-dispute";
export {
  emulatorAuthFailure,
  handleEmulatorRequest,
  type EmulatorRequestOptions,
} from "@/lib/emulator/handlers/router";
