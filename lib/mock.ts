import type {
  BillingPlan,
  Subscriber,
  WebhookEndpoint,
  WebhookEvent,
  DashboardStats,
  PaymentRecord,
  PaymentWithTimeline,
} from "@/types";
import { sampleWebhookEvents } from "@/lib/sample-events";
import { withRowKey } from "@/lib/payment-key";

/** Relative timestamps so the showcase rows sit at the top and never look stale. */
function hoursAgo(h: number): string {
  return new Date(Date.now() - h * 3_600_000).toISOString();
}

/**
 * Sample headline figures for the pre-sync Overview. Webhook acceptance is
 * deliberately absent: it is always measured from Studio's own delivery store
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
 * Their `id` — Studio's row key — is DERIVED by withRowKey() rather than
 * written by hand, exactly as the real mapper derives it, so the sample set
 * exercises the same identity the sync does. Named consts because the
 * timelines below key off those derived values.
 */
const sampleCompletedTransaction = withRowKey({
  kind: "transaction",
  transactionId: "7AB12345CD6789012",
  eventCode: "T0006",
  status: "COMPLETED",
  amount: 64.0,
  currency: "USD",
  fee: -2.16,
  paypalReferenceId: "5O190127TN364715T",
  paypalReferenceType: "ODR",
  customer: "synced.buyer@email.com",
  customerName: "Synced Buyer",
  createdAt: hoursAgo(3),
});

const samplePendingTransaction = withRowKey({
  kind: "transaction",
  transactionId: "9CD98765EF4321098",
  eventCode: "T0006",
  status: "PENDING",
  amount: 180.0,
  currency: "USD",
  customer: "synced.buyer@email.com",
  customerName: "Synced Buyer",
  createdAt: hoursAgo(5),
});

/**
 * Studio's sample payments — mostly Orders v2 orders (the emulator's native
 * resource), plus a couple of sample Transaction Search reporting records so
 * the "Transaction" branch of the UI is visible offline too. Like every
 * sample row they are fixtures, but they fabricate no FIELD PayPal wouldn't
 * send: the reporting rows carry no intent, and their reference pair stays
 * id + type. A real sync replaces the whole set.
 */
export const mockPayments: PaymentRecord[] = [
  sampleCompletedTransaction,
  samplePendingTransaction,
  // ── Showcase rows (recent timestamps, so they lead the table) ────────────
  // One order per interactive state, so every Orders-page action is
  // clickable from the seeded data alone.
  {
    kind: "order",
    id: "ORD-APCAP1",
    status: "APPROVED", // → the Capture button is live on this row
    amount: 24.0,
    currency: "USD",
    customer: "daniel.wu@email.com",
    customerName: "Daniel Wu",
    createdAt: hoursAgo(1),
    intent: "CAPTURE",
  },
  {
    kind: "order",
    id: "ORD-APAUT1",
    status: "APPROVED", // → the Authorize button is live on this row
    amount: 350.0,
    currency: "USD",
    customer: "fatima.noor@email.com",
    customerName: "Fatima Noor",
    createdAt: hoursAgo(2),
    intent: "AUTHORIZE",
  },
  {
    kind: "order",
    id: "ORD-AUTHZ1",
    status: "AUTHORIZED", // → Capture + Void buttons are live on this row
    amount: 520.0,
    currency: "USD",
    customer: "acme-corp@enterprise.com",
    customerName: "Acme Corp",
    createdAt: hoursAgo(4),
    intent: "AUTHORIZE",
  },
  {
    kind: "order",
    id: "ORD-MAGIC1",
    // .19 magic amount: approve it, then capture → 422 INSTRUMENT_DECLINED.
    status: "PENDING",
    amount: 10.19,
    currency: "USD",
    customer: "magic.decline@email.com",
    customerName: "Magic: always declines",
    createdAt: hoursAgo(6),
    intent: "CAPTURE",
  },
  {
    kind: "order",
    id: "ORD-MAGIC2",
    // .29 magic amount: first capture 429s, the retry succeeds.
    status: "PENDING",
    amount: 10.29,
    currency: "USD",
    customer: "magic.retry@email.com",
    customerName: "Magic: 429 then success",
    createdAt: hoursAgo(7),
    intent: "CAPTURE",
  },
  {
    kind: "order",
    id: "ORD-EU4021",
    status: "COMPLETED", // non-USD currency + display-name rendering
    amount: 129.5,
    currency: "EUR",
    customer: "lena.fischer@email.com",
    customerName: "Lena Fischer",
    createdAt: hoursAgo(9),
    intent: "CAPTURE",
  },
  {
    kind: "order",
    id: "ORD-8F3K2P",
    status: "COMPLETED",
    amount: 149.99,
    currency: "USD",
    customer: "sarah.chen@email.com",
    createdAt: "2026-06-14T14:23:01Z",
    intent: "CAPTURE",
  },
  {
    kind: "order",
    id: "ORD-2M9X7Q",
    status: "PENDING",
    amount: 79.0,
    currency: "USD",
    customer: "marcus.obi@email.com",
    createdAt: "2026-06-14T11:45:22Z",
    intent: "CAPTURE",
  },
  {
    kind: "order",
    id: "ORD-6L4N1R",
    status: "COMPLETED",
    amount: 299.0,
    currency: "USD",
    customer: "priya.sharma@email.com",
    createdAt: "2026-06-13T09:12:44Z",
    intent: "CAPTURE",
  },
  {
    kind: "order",
    id: "ORD-4P7H5T",
    status: "VOIDED",
    amount: 49.99,
    currency: "USD",
    customer: "tom.wright@email.com",
    createdAt: "2026-06-13T16:30:11Z",
    intent: "AUTHORIZE",
  },
  {
    kind: "order",
    id: "ORD-9K8J3W",
    status: "COMPLETED",
    amount: 199.0,
    currency: "USD",
    customer: "elena.kozlov@email.com",
    createdAt: "2026-06-12T20:05:33Z",
    intent: "CAPTURE",
  },
  {
    kind: "order",
    id: "ORD-5V2N8Y",
    status: "REFUNDED",
    amount: 89.0,
    currency: "USD",
    customer: "james.park@email.com",
    createdAt: "2026-06-12T15:41:09Z",
    intent: "CAPTURE",
  },
  {
    kind: "order",
    id: "ORD-3R7T1X",
    status: "DECLINED",
    amount: 249.0,
    currency: "USD",
    customer: "amira.hassan@email.com",
    createdAt: "2026-06-11T10:17:55Z",
    intent: "CAPTURE",
  },
  {
    kind: "order",
    id: "ORD-1B4D6M",
    status: "COMPLETED",
    amount: 59.0,
    currency: "USD",
    customer: "luca.bianchi@email.com",
    createdAt: "2026-06-11T08:02:18Z",
    intent: "CAPTURE",
  },
  // sarah.chen — three historical orders before her subscription, showing
  // the common journey: one-time buyer → repeat → declined → subscriber
  {
    kind: "order",
    id: "ORD-7A1C4J",
    status: "COMPLETED",
    amount: 49.0,
    currency: "USD",
    customer: "sarah.chen@email.com",
    createdAt: "2026-01-22T10:14:33Z",
    intent: "CAPTURE",
  },
  {
    kind: "order",
    id: "ORD-2R5P8M",
    status: "COMPLETED",
    amount: 149.99,
    currency: "USD",
    customer: "sarah.chen@email.com",
    createdAt: "2026-03-08T16:42:19Z",
    intent: "CAPTURE",
  },
  {
    kind: "order",
    id: "ORD-6D3K9N",
    status: "DECLINED",
    amount: 299.0,
    currency: "USD",
    customer: "sarah.chen@email.com",
    createdAt: "2026-04-01T09:05:44Z",
    intent: "CAPTURE",
  },
  // elena.kozlov — two additional orders: a small one, then one that was refunded
  {
    kind: "order",
    id: "ORD-4F7L2Q",
    status: "COMPLETED",
    amount: 59.0,
    currency: "USD",
    customer: "elena.kozlov@email.com",
    createdAt: "2026-02-10T11:30:22Z",
    intent: "CAPTURE",
  },
  {
    kind: "order",
    id: "ORD-8H5T3Y",
    status: "REFUNDED",
    amount: 199.0,
    currency: "USD",
    customer: "elena.kozlov@email.com",
    createdAt: "2026-04-18T14:22:07Z",
    intent: "CAPTURE",
  },
];

export const mockPlans: BillingPlan[] = [
  {
    id: "P-TRIAL14PRO",
    name: "Pro Monthly (14-day trial)",
    description: "Free for 14 days, then full access billed monthly",
    price: 29.0,
    currency: "USD",
    interval: "MONTH",
    intervalCount: 1,
    subscribers: 0,
    status: "ACTIVE",
    createdAt: new Date(Date.now() - 40 * 86_400_000).toISOString(),
    trial: { price: 0, days: 14 },
  },
  {
    id: "P-7K23456789",
    name: "Pro Monthly",
    description: "Full access to all features, billed monthly",
    price: 29.0,
    currency: "USD",
    interval: "MONTH",
    intervalCount: 1,
    subscribers: 142,
    status: "ACTIVE",
    createdAt: "2026-01-15T10:00:00Z",
  },
  {
    id: "P-3M89123456",
    name: "Starter Monthly",
    description: "Core features for individuals and small teams",
    price: 9.0,
    currency: "USD",
    interval: "MONTH",
    intervalCount: 1,
    subscribers: 381,
    status: "ACTIVE",
    createdAt: "2026-01-15T10:00:00Z",
  },
  {
    id: "P-1X56789012",
    name: "Enterprise Annual",
    description: "Unlimited seats, priority support, SLA",
    price: 499.0,
    currency: "USD",
    interval: "YEAR",
    intervalCount: 1,
    subscribers: 23,
    status: "ACTIVE",
    createdAt: "2026-02-01T10:00:00Z",
  },
  {
    id: "P-9Q34567890",
    name: "Legacy Basic",
    description: "Deprecated starter plan — no new signups",
    price: 5.0,
    currency: "USD",
    interval: "MONTH",
    intervalCount: 1,
    subscribers: 0,
    status: "INACTIVE",
    createdAt: "2025-06-01T10:00:00Z",
  },
  {
    id: "P-9W11223344",
    name: "Snack Box Weekly",
    description: "Weekly billing — renewal time-travel advances by 7 days",
    price: 12.0,
    currency: "USD",
    interval: "WEEK",
    intervalCount: 1,
    subscribers: 0,
    status: "ACTIVE",
    createdAt: "2026-05-10T09:00:00Z",
  },
];

export const mockSubscribers: Subscriber[] = [
  {
    id: "I-BW452GLLEP1G",
    planId: "P-7K23456789",
    planName: "Pro Monthly",
    email: "sarah.chen@email.com",
    status: "ACTIVE",
    nextBillingDate: "2026-07-14T00:00:00Z",
    amount: 29.0,
    currency: "USD",
    createdAt: "2026-05-14T09:30:00Z",
  },
  {
    id: "I-KX8Y7MMAJL0W",
    planId: "P-3M89123456",
    planName: "Starter Monthly",
    email: "marcus.obi@email.com",
    status: "SUSPENDED",
    nextBillingDate: "2026-07-01T00:00:00Z",
    amount: 9.0,
    currency: "USD",
    createdAt: "2026-04-01T14:00:00Z",
  },
  {
    id: "I-JF391MRXHX93",
    planId: "P-1X56789012",
    planName: "Enterprise Annual",
    email: "acme-corp@enterprise.com",
    status: "ACTIVE",
    nextBillingDate: "2027-02-01T00:00:00Z",
    amount: 499.0,
    currency: "USD",
    createdAt: "2026-02-01T11:00:00Z",
  },
  {
    id: "I-PA2G8N7KQ4RT",
    planId: "P-3M89123456",
    planName: "Starter Monthly",
    email: "priya.sharma@email.com",
    status: "CANCELLED",
    nextBillingDate: "—",
    amount: 9.0,
    currency: "USD",
    createdAt: "2026-03-10T16:00:00Z",
  },
  // elena.kozlov upgraded to Pro Monthly after two one-time purchases
  {
    id: "I-EK2JK7MNPX41",
    planId: "P-7K23456789",
    planName: "Pro Monthly",
    email: "elena.kozlov@email.com",
    status: "ACTIVE",
    nextBillingDate: "2026-07-12T00:00:00Z",
    amount: 29.0,
    currency: "USD",
    createdAt: "2026-05-12T08:20:00Z",
  },
];

export const mockWebhookEndpoints: WebhookEndpoint[] = [
  {
    id: "WH-2VB21910VR872723N",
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
    id: "WH-9XY44837DB152890P",
    url: "https://yourapp.com/api/webhooks/paypal-refunds",
    events: ["PAYMENT.CAPTURE.REFUNDED", "PAYMENT.CAPTURE.REVERSED"],
    createdAt: "2026-03-05T14:30:00Z",
  },
];

// Derived from the shared sample catalog (lib/sample-events.ts) — the same
// events the offline seeder writes, so the static fallback can never drift
// from the seeded rows, and timestamps stay relative (never stale).
export const mockWebhookEvents: WebhookEvent[] = sampleWebhookEvents;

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
  "ORD-APCAP1": [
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
  "ORD-APAUT1": [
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
  "ORD-AUTHZ1": [
    {
      label: "Order created",
      detail: "Intent: AUTHORIZE · $520.00 USD",
      timestamp: hoursAgo(4),
      type: "info",
    },
    {
      label: "Payment authorized",
      detail: "Funds reserved — capture or void the authorization",
      timestamp: hoursAgo(4),
      type: "info",
    },
  ],
  "ORD-MAGIC1": [
    {
      label: "Order created",
      detail: "Intent: CAPTURE · $10.19 USD — capture always declines",
      timestamp: hoursAgo(6),
      type: "info",
    },
  ],
  "ORD-MAGIC2": [
    {
      label: "Order created",
      detail: "Intent: CAPTURE · $10.29 USD — first capture rate-limits",
      timestamp: hoursAgo(7),
      type: "info",
    },
  ],
  "ORD-EU4021": [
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
  "ORD-8F3K2P": [
    {
      label: "Order created",
      detail: "Intent: CAPTURE · $149.99 USD",
      timestamp: "2026-06-14T14:22:58Z",
      type: "info",
    },
    {
      label: "Payer approved",
      detail: "sarah.chen@email.com approved via PayPal",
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
  "ORD-2M9X7Q": [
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
  "ORD-4P7H5T": [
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
  "ORD-5V2N8Y": [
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
  "ORD-3R7T1X": [
    {
      label: "Order created",
      detail: "Intent: CAPTURE · $249.00 USD",
      timestamp: "2026-06-11T10:17:50Z",
      type: "info",
    },
    {
      label: "Payer approved",
      detail: "amira.hassan@email.com approved via PayPal",
      timestamp: "2026-06-11T10:17:52Z",
      type: "info",
    },
    {
      label: "Capture failed",
      detail: "INSTRUMENT_DECLINED — card refused by issuer",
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
  "ORD-7A1C4J": [
    {
      label: "Order created",
      detail: "Intent: CAPTURE · $49.00 USD",
      timestamp: "2026-01-22T10:14:33Z",
      type: "info",
    },
    {
      label: "Payer approved",
      detail: "sarah.chen@email.com approved via PayPal",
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
  "ORD-2R5P8M": [
    {
      label: "Order created",
      detail: "Intent: CAPTURE · $149.99 USD",
      timestamp: "2026-03-08T16:42:19Z",
      type: "info",
    },
    {
      label: "Payer approved",
      detail: "sarah.chen@email.com approved via PayPal",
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
  "ORD-6D3K9N": [
    {
      label: "Order created",
      detail: "Intent: CAPTURE · $299.00 USD",
      timestamp: "2026-04-01T09:05:44Z",
      type: "info",
    },
    {
      label: "Payer approved",
      detail: "sarah.chen@email.com approved via PayPal",
      timestamp: "2026-04-01T09:05:45Z",
      type: "info",
    },
    {
      label: "Capture failed",
      detail: "INSTRUMENT_DECLINED — card refused by issuer",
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
  "ORD-4F7L2Q": [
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
  "ORD-8H5T3Y": [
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
