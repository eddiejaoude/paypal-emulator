import type {
  BillingPlan,
  Subscriber,
  WebhookEndpoint,
  DashboardStats,
  PaymentRecord,
  PaymentWithTimeline,
  Product,
  StoredPayment,
} from "@/types";
import { sampleWebhookEvents } from "@/lib/sample-events";
import { withRowKey } from "@/lib/payment-key";
import { NEXT_BILLING_UNSET } from "@/lib/subscription-status";
import {
  SAMPLE_EMAILS,
  SAMPLE_NAMES,
  SAMPLE_ORDERS,
  SAMPLE_PLANS,
  SAMPLE_PLAN_NAMES,
  SAMPLE_PRODUCTS,
  SAMPLE_SUBSCRIBERS,
  SAMPLE_TRANSACTIONS,
  SAMPLE_WEBHOOK_ENDPOINTS,
} from "@/lib/sample-ids";

/** Relative timestamps so the showcase rows sit at the top and never look stale. */
function hoursAgo(h: number): string {
  return new Date(Date.now() - h * 3_600_000).toISOString();
}

/**
 * Sample headline figures for the pre-sync Overview. Webhook acceptance is
 * deliberately absent: it is always measured from PayPal Emulator's own delivery store
 * (lib/webhook-health), because a fabricated 98.2% next to a coverage rail
 * reporting nothing delivered is exactly the contradiction of #30.
 */
export const mockStats: Omit<DashboardStats, "webhookAcceptance"> = {
  revenue: [
    { currency: "USD", gross: 24863.5, refunded: 0, fees: 0, net: 24863.5 },
  ],
  completedPayments: 312,
  activeSubscriptions: 546,
};

/**
 * Sample reporting records (Transaction Search shape).
 *
 * What a sync produces: PayPal's transaction_id (not an ORD-… order id), an
 * event code saying what the row records, no intent, and the
 * paypal_reference_id + paypal_reference_id_type pair when PayPal ties the
 * event to another resource. No lifecycle actions attach to these.
 *
 * Their `id` — PayPal Emulator's row key — is DERIVED by withRowKey() rather than
 * written by hand, exactly as the real mapper derives it, so the sample set
 * exercises the same identity the sync does. Named consts because the
 * timelines below key off those derived values.
 */
const sampleCompletedTransaction = withRowKey({
  kind: "transaction",
  transactionId: SAMPLE_TRANSACTIONS.completed,
  eventCode: "T0006",
  status: "COMPLETED",
  amount: 64.0,
  currency: "USD",
  fee: -2.16,
  paypalReferenceId: SAMPLE_TRANSACTIONS.referencedOrder,
  paypalReferenceType: "ODR",
  customer: SAMPLE_EMAILS.syncedBuyer,
  customerName: SAMPLE_NAMES.syncedBuyer,
  createdAt: hoursAgo(3),
});

const samplePendingTransaction = withRowKey({
  kind: "transaction",
  transactionId: SAMPLE_TRANSACTIONS.pending,
  eventCode: "T0006",
  status: "PENDING",
  amount: 180.0,
  currency: "USD",
  customer: SAMPLE_EMAILS.syncedBuyer,
  customerName: SAMPLE_NAMES.syncedBuyer,
  createdAt: hoursAgo(5),
});

/**
 * PayPal Emulator's sample payments — mostly Orders v2 orders (the emulator's native
 * resource), plus a couple of sample Transaction Search reporting records so
 * the "Transaction" branch of the UI is visible offline too. Like every
 * sample row they are fixtures, but they fabricate no FIELD PayPal wouldn't
 * send: the reporting rows carry no intent, and their reference pair stays
 * id + type. A real sync replaces the whole set.
 */
const samplePayments: PaymentRecord[] = [
  sampleCompletedTransaction,
  samplePendingTransaction,
  // ── Showcase rows (recent timestamps, so they lead the table) ────────────
  // One order per interactive state, so every Orders-page action is
  // clickable from the seeded data alone.
  {
    kind: "order",
    id: SAMPLE_ORDERS.readyToCapture,
    status: "APPROVED", // → the Capture button is live on this row
    amount: 24.0,
    currency: "USD",
    customer: SAMPLE_EMAILS.wu,
    customerName: SAMPLE_NAMES.wu,
    createdAt: hoursAgo(1),
    intent: "CAPTURE",
  },
  {
    kind: "order",
    id: SAMPLE_ORDERS.readyToAuthorize,
    status: "APPROVED", // → the Authorize button is live on this row
    amount: 350.0,
    currency: "USD",
    customer: SAMPLE_EMAILS.noor,
    customerName: SAMPLE_NAMES.noor,
    createdAt: hoursAgo(2),
    intent: "AUTHORIZE",
  },
  {
    kind: "order",
    id: SAMPLE_ORDERS.authorized,
    status: "AUTHORIZED", // → Capture + Void buttons are live on this row
    amount: 520.0,
    currency: "USD",
    customer: SAMPLE_EMAILS.acme,
    customerName: SAMPLE_NAMES.acme,
    createdAt: hoursAgo(4),
    intent: "AUTHORIZE",
  },
  {
    kind: "order",
    id: SAMPLE_ORDERS.magicDecline,
    // .19 magic amount: approve it, then capture → 422 INSTRUMENT_DECLINED.
    status: "PENDING",
    amount: 10.19,
    currency: "USD",
    customer: SAMPLE_EMAILS.magicDecline,
    customerName: SAMPLE_NAMES.magicDecline,
    createdAt: hoursAgo(6),
    intent: "CAPTURE",
  },
  {
    kind: "order",
    id: SAMPLE_ORDERS.magicRetry,
    // .29 magic amount: first capture 429s, the retry succeeds.
    status: "PENDING",
    amount: 10.29,
    currency: "USD",
    customer: SAMPLE_EMAILS.magicRetry,
    customerName: SAMPLE_NAMES.magicRetry,
    createdAt: hoursAgo(7),
    intent: "CAPTURE",
  },
  {
    kind: "order",
    id: SAMPLE_ORDERS.euro,
    status: "COMPLETED", // non-USD currency + display-name rendering
    amount: 129.5,
    currency: "EUR",
    customer: SAMPLE_EMAILS.fischer,
    customerName: SAMPLE_NAMES.fischer,
    createdAt: hoursAgo(9),
    intent: "CAPTURE",
  },
  {
    kind: "order",
    id: SAMPLE_ORDERS.chenCaptured,
    status: "COMPLETED",
    amount: 149.99,
    currency: "USD",
    customer: SAMPLE_EMAILS.chen,
    createdAt: "2026-06-14T14:23:01Z",
    intent: "CAPTURE",
  },
  {
    kind: "order",
    id: SAMPLE_ORDERS.obiPending,
    status: "PENDING",
    amount: 79.0,
    currency: "USD",
    customer: SAMPLE_EMAILS.obi,
    createdAt: "2026-06-14T11:45:22Z",
    intent: "CAPTURE",
  },
  {
    kind: "order",
    id: SAMPLE_ORDERS.sharmaCaptured,
    status: "COMPLETED",
    amount: 299.0,
    currency: "USD",
    customer: SAMPLE_EMAILS.sharma,
    createdAt: "2026-06-13T09:12:44Z",
    intent: "CAPTURE",
  },
  {
    kind: "order",
    id: SAMPLE_ORDERS.wrightVoided,
    status: "VOIDED",
    amount: 49.99,
    currency: "USD",
    customer: SAMPLE_EMAILS.wright,
    createdAt: "2026-06-13T16:30:11Z",
    intent: "AUTHORIZE",
  },
  {
    kind: "order",
    id: SAMPLE_ORDERS.kozlovCaptured,
    status: "COMPLETED",
    amount: 199.0,
    currency: "USD",
    customer: SAMPLE_EMAILS.kozlov,
    createdAt: "2026-06-12T20:05:33Z",
    intent: "CAPTURE",
  },
  {
    kind: "order",
    id: SAMPLE_ORDERS.parkRefunded,
    status: "REFUNDED",
    amount: 89.0,
    currency: "USD",
    customer: SAMPLE_EMAILS.park,
    createdAt: "2026-06-12T15:41:09Z",
    intent: "CAPTURE",
  },
  {
    kind: "order",
    id: SAMPLE_ORDERS.hassanDeclined,
    status: "DECLINED",
    amount: 249.0,
    currency: "USD",
    customer: SAMPLE_EMAILS.hassan,
    createdAt: "2026-06-11T10:17:55Z",
    intent: "CAPTURE",
  },
  {
    kind: "order",
    id: SAMPLE_ORDERS.bianchiCaptured,
    status: "COMPLETED",
    amount: 59.0,
    currency: "USD",
    customer: SAMPLE_EMAILS.bianchi,
    createdAt: "2026-06-11T08:02:18Z",
    intent: "CAPTURE",
  },
  // sarah.chen — three historical orders before her subscription, showing
  // the common journey: one-time buyer → repeat → declined → subscriber
  {
    kind: "order",
    id: SAMPLE_ORDERS.chenFirstPurchase,
    status: "COMPLETED",
    amount: 49.0,
    currency: "USD",
    customer: SAMPLE_EMAILS.chen,
    createdAt: "2026-01-22T10:14:33Z",
    intent: "CAPTURE",
  },
  {
    kind: "order",
    id: SAMPLE_ORDERS.chenRepeatPurchase,
    status: "COMPLETED",
    amount: 149.99,
    currency: "USD",
    customer: SAMPLE_EMAILS.chen,
    createdAt: "2026-03-08T16:42:19Z",
    intent: "CAPTURE",
  },
  {
    kind: "order",
    id: SAMPLE_ORDERS.chenDeclined,
    status: "DECLINED",
    amount: 299.0,
    currency: "USD",
    customer: SAMPLE_EMAILS.chen,
    createdAt: "2026-04-01T09:05:44Z",
    intent: "CAPTURE",
  },
  // elena.kozlov — two additional orders: a small one, then one that was refunded
  {
    kind: "order",
    id: SAMPLE_ORDERS.kozlovFirstPurchase,
    status: "COMPLETED",
    amount: 59.0,
    currency: "USD",
    customer: SAMPLE_EMAILS.kozlov,
    createdAt: "2026-02-10T11:30:22Z",
    intent: "CAPTURE",
  },
  {
    kind: "order",
    id: SAMPLE_ORDERS.kozlovRefunded,
    status: "REFUNDED",
    amount: 199.0,
    currency: "USD",
    customer: SAMPLE_EMAILS.kozlov,
    createdAt: "2026-04-18T14:22:07Z",
    intent: "CAPTURE",
  },
];

/**
 * The same rows, carrying the provenance every stored payment has.
 *
 * `emulator` rather than `reporting`: offline there is no Transaction Search
 * to have published anything, the emulator is the environment's ledger, and
 * these rows are what it would have written. The reseed stores them under
 * that same source, so a row reads the same before and after a seed, which
 * is what the MCP tools promise. Both sources count toward the Overview
 * figures, which is why the sample dashboard adds up either way
 * (types/index.ts, PaymentSource).
 */
export const mockPayments: StoredPayment[] = samplePayments.map((payment) => ({
  ...payment,
  source: "emulator",
}));

/**
 * The catalog product the sample plans bill for.
 *
 * One product for the whole sample catalog, because the query a
 * subscriptions integration writes first is `GET /v1/billing/plans` filtered
 * by product, and it has to answer every seeded plan rather than a slice of
 * them (#390). The emulator's plan create refuses a body with no product_id,
 * so a seed whose plans named none was a seed no create could have produced.
 *
 * `createdAt` is absolute, and earlier than every plan below: a parent must
 * not post-date its children, and nothing re-dates this row on a stale boot
 * (lib/sample-freshness.ts moves the plans, whose showcase dates are what a
 * dashboard shows).
 */
export const mockProducts: Product[] = [
  {
    id: SAMPLE_PRODUCTS.acmeSaas,
    name: "Acme SaaS",
    description: "The subscription product every sample plan bills for",
    type: "SERVICE",
    category: "SOFTWARE",
    createdAt: "2025-05-01T09:00:00Z",
  },
];

export const mockPlans: BillingPlan[] = [
  {
    id: SAMPLE_PLANS.proMonthlyTrial,
    productId: SAMPLE_PRODUCTS.acmeSaas,
    name: SAMPLE_PLAN_NAMES.proMonthlyTrial,
    description: "Free for 14 days, then full access billed monthly",
    price: { amount: 29.0, currency: "USD" },
    interval: "MONTH",
    intervalCount: 1,
    subscribers: 0,
    status: "ACTIVE",
    createdAt: new Date(Date.now() - 40 * 86_400_000).toISOString(),
    trial: { price: 0, days: 14 },
  },
  {
    id: SAMPLE_PLANS.proMonthly,
    productId: SAMPLE_PRODUCTS.acmeSaas,
    name: SAMPLE_PLAN_NAMES.proMonthly,
    description: "Full access to all features, billed monthly",
    price: { amount: 29.0, currency: "USD" },
    interval: "MONTH",
    intervalCount: 1,
    subscribers: 142,
    status: "ACTIVE",
    createdAt: "2026-01-15T10:00:00Z",
  },
  {
    id: SAMPLE_PLANS.starterMonthly,
    productId: SAMPLE_PRODUCTS.acmeSaas,
    name: SAMPLE_PLAN_NAMES.starterMonthly,
    description: "Core features for individuals and small teams",
    price: { amount: 9.0, currency: "USD" },
    interval: "MONTH",
    intervalCount: 1,
    subscribers: 381,
    status: "ACTIVE",
    createdAt: "2026-01-15T10:00:00Z",
  },
  {
    id: SAMPLE_PLANS.enterpriseAnnual,
    productId: SAMPLE_PRODUCTS.acmeSaas,
    name: SAMPLE_PLAN_NAMES.enterpriseAnnual,
    description: "Unlimited seats, priority support, SLA",
    price: { amount: 499.0, currency: "USD" },
    interval: "YEAR",
    intervalCount: 1,
    subscribers: 23,
    status: "ACTIVE",
    createdAt: "2026-02-01T10:00:00Z",
  },
  {
    id: SAMPLE_PLANS.legacyBasic,
    productId: SAMPLE_PRODUCTS.acmeSaas,
    name: SAMPLE_PLAN_NAMES.legacyBasic,
    description: "Deprecated starter plan, closed to new signups",
    price: { amount: 5.0, currency: "USD" },
    interval: "MONTH",
    intervalCount: 1,
    subscribers: 0,
    status: "INACTIVE",
    createdAt: "2025-06-01T10:00:00Z",
  },
  {
    id: SAMPLE_PLANS.snackBoxWeekly,
    productId: SAMPLE_PRODUCTS.acmeSaas,
    name: SAMPLE_PLAN_NAMES.snackBoxWeekly,
    description: "Weekly billing, so renewal time-travel advances by 7 days",
    price: { amount: 12.0, currency: "USD" },
    interval: "WEEK",
    intervalCount: 1,
    subscribers: 0,
    status: "ACTIVE",
    createdAt: "2026-05-10T09:00:00Z",
  },
];

export const mockSubscribers: Subscriber[] = [
  {
    id: SAMPLE_SUBSCRIBERS.chen,
    planId: SAMPLE_PLANS.proMonthly,
    planName: SAMPLE_PLAN_NAMES.proMonthly,
    email: SAMPLE_EMAILS.chen,
    status: "ACTIVE",
    nextBillingDate: "2026-07-14T00:00:00Z",
    price: { amount: 29.0, currency: "USD" },
    createdAt: "2026-05-14T09:30:00Z",
  },
  {
    id: SAMPLE_SUBSCRIBERS.obi,
    planId: SAMPLE_PLANS.starterMonthly,
    planName: SAMPLE_PLAN_NAMES.starterMonthly,
    email: SAMPLE_EMAILS.obi,
    status: "SUSPENDED",
    nextBillingDate: "2026-07-01T00:00:00Z",
    price: { amount: 9.0, currency: "USD" },
    createdAt: "2026-04-01T14:00:00Z",
  },
  {
    id: SAMPLE_SUBSCRIBERS.acme,
    planId: SAMPLE_PLANS.enterpriseAnnual,
    planName: SAMPLE_PLAN_NAMES.enterpriseAnnual,
    email: SAMPLE_EMAILS.acme,
    status: "ACTIVE",
    nextBillingDate: "2027-02-01T00:00:00Z",
    price: { amount: 499.0, currency: "USD" },
    createdAt: "2026-02-01T11:00:00Z",
  },
  {
    id: SAMPLE_SUBSCRIBERS.sharma,
    planId: SAMPLE_PLANS.starterMonthly,
    planName: SAMPLE_PLAN_NAMES.starterMonthly,
    email: SAMPLE_EMAILS.sharma,
    status: "CANCELLED",
    nextBillingDate: NEXT_BILLING_UNSET,
    price: { amount: 9.0, currency: "USD" },
    createdAt: "2026-03-10T16:00:00Z",
  },
  // elena.kozlov upgraded to Pro Monthly after two one-time purchases
  {
    id: SAMPLE_SUBSCRIBERS.kozlov,
    planId: SAMPLE_PLANS.proMonthly,
    planName: SAMPLE_PLAN_NAMES.proMonthly,
    email: SAMPLE_EMAILS.kozlov,
    status: "ACTIVE",
    nextBillingDate: "2026-07-12T00:00:00Z",
    price: { amount: 29.0, currency: "USD" },
    createdAt: "2026-05-12T08:20:00Z",
  },
];

export const mockWebhookEndpoints: WebhookEndpoint[] = [
  {
    id: SAMPLE_WEBHOOK_ENDPOINTS.app,
    url: "https://yourapp.com/api/webhooks/paypal",
    events: [
      "PAYMENT.CAPTURE.COMPLETED",
      "PAYMENT.CAPTURE.DENIED",
      "BILLING.SUBSCRIPTION.CREATED",
      "BILLING.SUBSCRIPTION.CANCELLED",
    ],
    createdAt: "2026-01-20T09:00:00Z",
  },
  {
    id: SAMPLE_WEBHOOK_ENDPOINTS.refunds,
    url: "https://yourapp.com/api/webhooks/paypal-refunds",
    events: ["PAYMENT.CAPTURE.REFUNDED", "PAYMENT.CAPTURE.REVERSED"],
    createdAt: "2026-03-05T14:30:00Z",
  },
];

// Derived from the shared sample catalog (lib/sample-events.ts) — the same
// events the offline seeder writes, so the static fallback can never drift
// from the seeded rows, and timestamps stay relative (never stale).
export const mockWebhookEvents = sampleWebhookEvents;

export const mockPaymentTimelines: Record<
  string,
  PaymentWithTimeline["timeline"]
> = {
  // Reporting records get reporting-shaped timelines: one "recorded" entry
  // plus the reported outcome — never an "Order created / Intent:" step, and
  // never "captured" (status S says successful, not that it was a capture).
  [sampleCompletedTransaction.id]: [
    {
      label: "Transaction recorded",
      detail: "$64.00 USD · event T0006",
      timestamp: hoursAgo(3),
      type: "info",
    },
    {
      label: "Transaction completed",
      detail: "Reported successful by PayPal (status S)",
      timestamp: hoursAgo(3),
      type: "success",
    },
  ],
  [samplePendingTransaction.id]: [
    {
      label: "Transaction recorded",
      detail: "$180.00 USD · event T0006",
      timestamp: hoursAgo(5),
      type: "info",
    },
    {
      label: "Transaction pending",
      detail: "Reported pending by PayPal (settlement or review)",
      timestamp: hoursAgo(5),
      type: "info",
    },
  ],
  [SAMPLE_ORDERS.readyToCapture]: [
    {
      label: "Order created",
      detail: "Intent: CAPTURE · $24.00 USD",
      timestamp: hoursAgo(1),
      type: "info",
    },
    {
      label: "Approved by buyer",
      detail: "Awaiting capture",
      timestamp: hoursAgo(1),
      type: "info",
    },
  ],
  [SAMPLE_ORDERS.readyToAuthorize]: [
    {
      label: "Order created",
      detail: "Intent: AUTHORIZE · $350.00 USD",
      timestamp: hoursAgo(2),
      type: "info",
    },
    {
      label: "Approved by buyer",
      detail: "Awaiting authorization",
      timestamp: hoursAgo(2),
      type: "info",
    },
  ],
  [SAMPLE_ORDERS.authorized]: [
    {
      label: "Order created",
      detail: "Intent: AUTHORIZE · $520.00 USD",
      timestamp: hoursAgo(4),
      type: "info",
    },
    {
      label: "Payment authorized",
      detail: "Funds reserved: capture or void the authorization",
      timestamp: hoursAgo(4),
      type: "info",
    },
  ],
  [SAMPLE_ORDERS.magicDecline]: [
    {
      label: "Order created",
      detail: "Intent: CAPTURE · $10.19 USD (capture always declines)",
      timestamp: hoursAgo(6),
      type: "info",
    },
  ],
  [SAMPLE_ORDERS.magicRetry]: [
    {
      label: "Order created",
      detail: "Intent: CAPTURE · $10.29 USD (first capture rate-limits)",
      timestamp: hoursAgo(7),
      type: "info",
    },
  ],
  [SAMPLE_ORDERS.euro]: [
    {
      label: "Order created",
      detail: "Intent: CAPTURE · €129.50 EUR",
      timestamp: hoursAgo(9),
      type: "info",
    },
    {
      label: "Payment captured",
      detail: "€129.50 captured",
      timestamp: hoursAgo(9),
      type: "success",
    },
  ],
  [SAMPLE_ORDERS.chenCaptured]: [
    {
      label: "Order created",
      detail: "Intent: CAPTURE · $149.99 USD",
      timestamp: "2026-06-14T14:22:58Z",
      type: "info",
    },
    {
      label: "Payer approved",
      detail: `${SAMPLE_EMAILS.chen} approved via PayPal`,
      timestamp: "2026-06-14T14:23:00Z",
      type: "info",
    },
    {
      label: "Payment captured",
      detail: "$149.99 captured · Net after fees: $145.34",
      timestamp: "2026-06-14T14:23:01Z",
      type: "success",
    },
    {
      label: "Webhook fired",
      detail: "PAYMENT.CAPTURE.COMPLETED → DELIVERED (187ms)",
      timestamp: "2026-06-14T14:23:02Z",
      type: "webhook",
    },
  ],
  [SAMPLE_ORDERS.obiPending]: [
    {
      label: "Order created",
      detail: "Intent: CAPTURE · $79.00 USD",
      timestamp: "2026-06-14T11:45:22Z",
      type: "info",
    },
    {
      label: "Awaiting payer approval",
      detail: "No payer action recorded yet",
      timestamp: "2026-06-14T11:45:22Z",
      type: "info",
    },
  ],
  [SAMPLE_ORDERS.wrightVoided]: [
    {
      label: "Order created",
      detail: "Intent: AUTHORIZE · $49.99 USD",
      timestamp: "2026-06-13T16:30:00Z",
      type: "info",
    },
    {
      label: "Payment authorized",
      detail: "Authorization held, not yet captured",
      timestamp: "2026-06-13T16:30:09Z",
      type: "info",
    },
    {
      label: "Authorization voided",
      detail: "Voided by merchant before capture",
      timestamp: "2026-06-13T16:30:11Z",
      type: "error",
    },
  ],
  [SAMPLE_ORDERS.parkRefunded]: [
    {
      label: "Order created",
      detail: "Intent: CAPTURE · $89.00 USD",
      timestamp: "2026-06-12T15:40:00Z",
      type: "info",
    },
    {
      label: "Payment captured",
      detail: "$89.00 captured",
      timestamp: "2026-06-12T15:41:00Z",
      type: "success",
    },
    {
      label: "Webhook fired",
      detail: "PAYMENT.CAPTURE.COMPLETED → DELIVERED",
      timestamp: "2026-06-12T15:41:01Z",
      type: "webhook",
    },
    {
      label: "Refund issued",
      detail: "Full refund of $89.00 · Reason: Customer request",
      timestamp: "2026-06-13T18:44:07Z",
      type: "error",
    },
    {
      label: "Webhook fired",
      detail: "PAYMENT.CAPTURE.REFUNDED → DELIVERED (212ms)",
      timestamp: "2026-06-13T18:44:08Z",
      type: "webhook",
    },
  ],
  [SAMPLE_ORDERS.hassanDeclined]: [
    {
      label: "Order created",
      detail: "Intent: CAPTURE · $249.00 USD",
      timestamp: "2026-06-11T10:17:50Z",
      type: "info",
    },
    {
      label: "Payer approved",
      detail: `${SAMPLE_EMAILS.hassan} approved via PayPal`,
      timestamp: "2026-06-11T10:17:52Z",
      type: "info",
    },
    {
      label: "Capture failed",
      detail: "INSTRUMENT_DECLINED: card refused by issuer",
      timestamp: "2026-06-11T10:17:55Z",
      type: "error",
    },
    {
      label: "Webhook fired",
      detail: "PAYMENT.CAPTURE.DENIED → DELIVERED (143ms)",
      timestamp: "2026-06-11T10:17:56Z",
      type: "webhook",
    },
  ],
  [SAMPLE_ORDERS.chenFirstPurchase]: [
    {
      label: "Order created",
      detail: "Intent: CAPTURE · $49.00 USD",
      timestamp: "2026-01-22T10:14:33Z",
      type: "info",
    },
    {
      label: "Payer approved",
      detail: `${SAMPLE_EMAILS.chen} approved via PayPal`,
      timestamp: "2026-01-22T10:14:34Z",
      type: "info",
    },
    {
      label: "Payment captured",
      detail: "$49.00 captured",
      timestamp: "2026-01-22T10:14:35Z",
      type: "success",
    },
    {
      label: "Webhook fired",
      detail: "PAYMENT.CAPTURE.COMPLETED → DELIVERED (203ms)",
      timestamp: "2026-01-22T10:14:36Z",
      type: "webhook",
    },
  ],
  [SAMPLE_ORDERS.chenRepeatPurchase]: [
    {
      label: "Order created",
      detail: "Intent: CAPTURE · $149.99 USD",
      timestamp: "2026-03-08T16:42:19Z",
      type: "info",
    },
    {
      label: "Payer approved",
      detail: `${SAMPLE_EMAILS.chen} approved via PayPal`,
      timestamp: "2026-03-08T16:42:21Z",
      type: "info",
    },
    {
      label: "Payment captured",
      detail: "$149.99 captured",
      timestamp: "2026-03-08T16:42:22Z",
      type: "success",
    },
    {
      label: "Webhook fired",
      detail: "PAYMENT.CAPTURE.COMPLETED → DELIVERED (156ms)",
      timestamp: "2026-03-08T16:42:23Z",
      type: "webhook",
    },
  ],
  [SAMPLE_ORDERS.chenDeclined]: [
    {
      label: "Order created",
      detail: "Intent: CAPTURE · $299.00 USD",
      timestamp: "2026-04-01T09:05:44Z",
      type: "info",
    },
    {
      label: "Payer approved",
      detail: `${SAMPLE_EMAILS.chen} approved via PayPal`,
      timestamp: "2026-04-01T09:05:45Z",
      type: "info",
    },
    {
      label: "Capture failed",
      detail: "INSTRUMENT_DECLINED: card refused by issuer",
      timestamp: "2026-04-01T09:05:46Z",
      type: "error",
    },
    {
      label: "Webhook fired",
      detail: "PAYMENT.CAPTURE.DENIED → DELIVERED (189ms)",
      timestamp: "2026-04-01T09:05:47Z",
      type: "webhook",
    },
  ],
  [SAMPLE_ORDERS.kozlovFirstPurchase]: [
    {
      label: "Order created",
      detail: "Intent: CAPTURE · $59.00 USD",
      timestamp: "2026-02-10T11:30:22Z",
      type: "info",
    },
    {
      label: "Payment captured",
      detail: "$59.00 captured",
      timestamp: "2026-02-10T11:30:25Z",
      type: "success",
    },
    {
      label: "Webhook fired",
      detail: "PAYMENT.CAPTURE.COMPLETED → DELIVERED (214ms)",
      timestamp: "2026-02-10T11:30:26Z",
      type: "webhook",
    },
  ],
  [SAMPLE_ORDERS.kozlovRefunded]: [
    {
      label: "Order created",
      detail: "Intent: CAPTURE · $199.00 USD",
      timestamp: "2026-04-18T14:22:07Z",
      type: "info",
    },
    {
      label: "Payment captured",
      detail: "$199.00 captured",
      timestamp: "2026-04-18T14:22:09Z",
      type: "success",
    },
    {
      label: "Refund issued",
      detail: "Full refund of $199.00 · Customer request",
      timestamp: "2026-04-21T10:08:44Z",
      type: "error",
    },
    {
      label: "Webhook fired",
      detail: "PAYMENT.CAPTURE.REFUNDED → DELIVERED (198ms)",
      timestamp: "2026-04-21T10:08:45Z",
      type: "webhook",
    },
  ],
};
