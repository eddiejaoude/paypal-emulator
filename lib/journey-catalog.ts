/**
 * Journey catalogue — pure metadata shared by the Sandbox UI and the journey
 * engine (lib/emulator/journeys.ts). No server imports: the client renders
 * cards from this file directly.
 */

export interface JourneyMeta {
  id: string;
  name: string;
  description: string;
  /** The story beats, in the order the journey fires them. */
  steps: string[];
}

export const JOURNEY_CATALOG: JourneyMeta[] = [
  {
    id: "subscriber-lifecycle",
    name: "A subscriber's first quarter",
    description:
      "The full subscription arc your handler must survive: activation, renewals, a failed payment and suspension, then recovery.",
    steps: [
      "Subscription activated (BILLING.SUBSCRIPTION.ACTIVATED)",
      "Renewal billed (PAYMENT.SALE.COMPLETED)",
      "Renewal billed (PAYMENT.SALE.COMPLETED)",
      "Payment fails (BILLING.SUBSCRIPTION.PAYMENT.FAILED)",
      "Subscription suspended (BILLING.SUBSCRIPTION.SUSPENDED)",
      "Subscriber recovers (BILLING.SUBSCRIPTION.ACTIVATED)",
      "Renewal billed again (PAYMENT.SALE.COMPLETED)",
    ],
  },
  {
    id: "purchase-refund",
    name: "Purchase, then a refund",
    description:
      "A one-off payment captured and later refunded — grant access, then revoke it.",
    steps: [
      "Order created and approved",
      "Payment captured (PAYMENT.CAPTURE.COMPLETED)",
      "Refund issued (PAYMENT.CAPTURE.REFUNDED)",
    ],
  },
  {
    id: "purchase-dispute",
    name: "Chargeback: buyer wins",
    description:
      "A captured payment gets disputed; the claim is accepted, refunding the buyer.",
    steps: [
      "Order created, approved, and captured (PAYMENT.CAPTURE.COMPLETED)",
      "Buyer opens a dispute (CUSTOMER.DISPUTE.CREATED)",
      "Claim accepted — capture refunded (PAYMENT.CAPTURE.REFUNDED)",
      "Dispute resolved buyer-favour (CUSTOMER.DISPUTE.RESOLVED)",
    ],
  },
  {
    id: "inquiry-evidence-resolved",
    name: "Dispute: inquiry, evidence, seller wins",
    description:
      "The dispute you win: the shipment was tracked before the buyer complained, so proof of fulfilment exists — message, escalation, evidence, settled in your favour with no refund.",
    steps: [
      "Order captured (PAYMENT.CAPTURE.COMPLETED)",
      "Shipment tracked — seller protection becomes ELIGIBLE",
      "Buyer opens an inquiry (CUSTOMER.DISPUTE.CREATED)",
      "Message sent to the buyer (CUSTOMER.DISPUTE.UPDATED)",
      "Escalated to a claim — CHARGEBACK (CUSTOMER.DISPUTE.UPDATED)",
      "Proof of fulfilment filed — UNDER_REVIEW (CUSTOMER.DISPUTE.UPDATED)",
      "Resolved in your favour (CUSTOMER.DISPUTE.RESOLVED)",
    ],
  },
  {
    id: "authorization-outcomes",
    name: "Reserve funds: capture one, release one",
    description:
      "Two AUTHORIZE-intent orders — one authorization is captured, the other voided.",
    steps: [
      "Order A authorized (PAYMENT.AUTHORIZATION.CREATED)",
      "Authorization A captured (PAYMENT.CAPTURE.COMPLETED)",
      "Order B authorized (PAYMENT.AUTHORIZATION.CREATED)",
      "Authorization B voided (PAYMENT.AUTHORIZATION.VOIDED)",
    ],
  },
  {
    id: "failure-recovery",
    name: "Declines, retries, and recovery",
    description:
      "Every capture failure mode in sequence: an async denial, a hard decline, a rate-limited retry that succeeds, and a clean re-purchase.",
    steps: [
      "Capture accepted but DECLINED (PAYMENT.CAPTURE.DENIED)",
      "Capture hard-fails 422 INSTRUMENT_DECLINED (no webhook — a sync error)",
      "Capture rate-limited 429, retry succeeds (PAYMENT.CAPTURE.COMPLETED)",
      "Fresh order captured cleanly (PAYMENT.CAPTURE.COMPLETED)",
    ],
  },
];
