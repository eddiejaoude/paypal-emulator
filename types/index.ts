// PayPal order status types
// APPROVED = buyer approved, awaiting capture (set by the emulator's /approve)
// AUTHORIZED = funds reserved (intent AUTHORIZE), awaiting capture or void
// PARTIALLY_REFUNDED / PENDING (settlement) mirror real capture statuses:
// a capture can be partially refunded, and an eCheck capture returns 201
// while its money is still settling. PENDING_SETTLEMENT is Studio's row
// label for the latter (the wire responses use PayPal's real shapes).
export type OrderStatus =
  | "COMPLETED"
  | "PENDING"
  | "APPROVED"
  | "AUTHORIZED"
  | "VOIDED"
  | "REFUNDED"
  | "PARTIALLY_REFUNDED"
  | "PENDING_SETTLEMENT"
  | "DECLINED";

export interface Order {
  id: string;
  status: OrderStatus;
  amount: number;
  currency: string;
  /**
   * Customer identity — the payer's email wherever one exists. This is the
   * join key for the Customers page (subscribers key on email) and the
   * /dashboard/customers/[slug] URL, so it must never hold a display name
   * when an email is available.
   */
  customer: string;
  /** Payer's display name, when the API provided one. Presentation only. */
  customerName?: string;
  /**
   * PayPal's fee for this transaction, signed as reported by Transaction
   * Search (negative when deducted, positive when reversed by a refund).
   * Only present on synced reporting rows.
   */
  fee?: number;
  /**
   * Running total refunded from this capture (emulator partial refunds).
   * amount − refundedAmount is what remains refundable.
   */
  refundedAmount?: number;
  /**
   * The genuine Orders v2 id, only when PayPal reported one
   * (paypal_reference_id_type === "ODR"). Synced reporting rows are
   * transactions/captures — their `id` is NOT an order id.
   */
  paypalOrderId?: string;
  createdAt: string;
  intent: "CAPTURE" | "AUTHORIZE";
}

// Subscription / billing types
export type PlanStatus = "ACTIVE" | "INACTIVE";
// APPROVAL_PENDING = created, awaiting buyer approval (PayPal's real
// post-create status — activation only happens after the buyer approves).
export type SubscriptionStatus =
  | "APPROVAL_PENDING"
  | "ACTIVE"
  | "SUSPENDED"
  | "CANCELLED"
  | "PENDING";
export type BillingInterval = "MONTH" | "YEAR" | "WEEK" | "DAY";

export interface BillingPlan {
  id: string;
  name: string;
  description: string;
  price: number;
  currency: string;
  interval: BillingInterval;
  intervalCount: number;
  subscribers: number;
  status: PlanStatus;
  createdAt: string;
  /**
   * Trial period, when the plan has a TRIAL billing cycle: `price` (0 for
   * free trials) charged once, then the REGULAR price after `days`.
   */
  trial?: { price: number; days: number };
}

/**
 * A PayPal Catalog product — the parent a billing plan belongs to. Managed by
 * catalog-as-code (see lib/catalog); the emulator stores and lists these so a
 * plan-create can validate its product exists, exactly like real PayPal.
 */
export interface Product {
  id: string;
  name: string;
  description: string;
  /** PHYSICAL | DIGITAL | SERVICE. */
  type: string;
  category: string;
  createdAt: string;
}

export interface Subscriber {
  id: string;
  planId: string;
  planName: string;
  email: string;
  status: SubscriptionStatus;
  nextBillingDate: string;
  amount: number;
  currency: string;
  createdAt: string;
  /** Set while the subscription is in its trial period (ISO date). */
  trialEndsAt?: string;
}

// Webhook types
export type WebhookDeliveryStatus = "DELIVERED" | "FAILED" | "PENDING";

export interface WebhookEndpoint {
  id: string;
  url: string;
  events: string[];
  createdAt: string;
}

export interface WebhookDeliveryAttempt {
  timestamp: string;
  httpStatus: number;
  latencyMs: number;
  url: string;
  error?: string;
}

export interface WebhookEvent {
  id: string;
  type: string;
  status: WebhookDeliveryStatus;
  resourceId: string;
  resourceType: string;
  /**
   * Order id from resource.supplementary_data.related_ids.order_id.
   * Capture events carry the capture id in resourceId, so this is how an
   * event ties back to the order it belongs to.
   */
  relatedOrderId?: string;
  /**
   * Subscription id from resource.billing_agreement_id — how a
   * PAYMENT.SALE.COMPLETED (subscription payment) ties back to its
   * subscription.
   */
  relatedSubscriptionId?: string;
  /**
   * How this event's authenticity was established:
   *   verified   — PayPal confirmed the delivery signature
   *   failed     — the signature did NOT verify
   *   polled     — fetched from PayPal's webhook-events API (pull mode);
   *                authentic by API provenance, but carries no delivery
   *                signature for the app to verify
   *   unverified — received but not checked
   */
  verification?: "verified" | "failed" | "unverified" | "polled";
  timestamp: string;
  retries: number;
  payload: Record<string, unknown>;
  attempts: WebhookDeliveryAttempt[];
}

// API request log
export type HttpMethod = "GET" | "POST" | "PATCH" | "DELETE";

// Order timeline
export interface OrderTimelineEvent {
  label: string;
  detail?: string;
  timestamp: string;
  type: "info" | "success" | "error" | "webhook";
}

export interface OrderWithTimeline extends Order {
  timeline: OrderTimelineEvent[];
}

// Health check
export type HealthStatus = "pass" | "warn" | "fail";

export interface HealthCheck {
  id: string;
  label: string;
  description: string;
  status: HealthStatus;
  detail?: string;
  fixUrl?: string;
  fixLabel?: string;
}

// Environment
export type PayPalEnvironment = "sandbox" | "live";

export interface AppCredentials {
  clientId: string;
  environment: PayPalEnvironment;
}

// Cloudflare tunnel state
export interface TunnelState {
  active: boolean;
  url: string | null;
  webhookId: string | null;
  error: string | null;
  /** Why PayPal webhook registration failed (tunnel itself may still be up). */
  webhookError: string | null;
  /**
   * True while Studio is automatically re-establishing a tunnel whose
   * process died unexpectedly. The UI shows this as its own state — the
   * tunnel is neither up nor cleanly stopped.
   */
  reconnecting: boolean;
  /** 1-based respawn attempt currently scheduled/in flight (0 when idle). */
  reconnectAttempt: number;
}

/** A per-currency total. Amounts in different currencies are never added. */
export interface CurrencyTotal {
  currency: string;
  total: number;
}

// Customer — derived by joining Orders + Subscribers on email
export interface Customer {
  email: string;
  orders: Order[];
  subscriptions: Subscriber[];
  /** COMPLETED order totals, one entry per currency, largest first. */
  spend: CurrencyTotal[];
  firstSeen: string; // earliest createdAt across orders + subscriptions
}

/**
 * Per-currency revenue breakdown.
 *   gross    — all successfully captured payments, incl. later-refunded ones
 *   refunded — captured payments PayPal reports as reversed/refunded
 *   fees     — PayPal fees kept (known only for synced reporting rows)
 *   net      — gross − refunded − fees
 */
export interface CurrencyBreakdown {
  currency: string;
  gross: number;
  refunded: number;
  fees: number;
  net: number;
}

// Overview stats
export interface DashboardStats {
  /** One entry per currency, largest gross first — never summed together. */
  revenue: CurrencyBreakdown[];
  /** Payments currently in COMPLETED (refunded ones are not counted). */
  completedPayments: number;
  activeSubscriptions: number;
  webhookSuccessRate: number;
}

// Sidebar activity feed item
export interface ActivityItem {
  id: string;
  label: string;
  sub: string;
  href: string;
  timestamp: string;
  dot: string; // tailwind bg colour class
}

// ─── Webhook event types ─────────────────────────────────────────────────────
//
// The event names Studio handles, as one shared constant so a typo in a new
// branch fails typechecking instead of silently never matching. Note the real
// PayPal quirks encoded here: RE-ACTIVATED has a hyphen, and successful
// subscription billing arrives as PAYMENT.SALE.COMPLETED (a v1 sale), not as
// a BILLING.SUBSCRIPTION.* event.
export const WEBHOOK_EVENTS = {
  CAPTURE_COMPLETED: "PAYMENT.CAPTURE.COMPLETED",
  CAPTURE_DENIED: "PAYMENT.CAPTURE.DENIED",
  CAPTURE_REFUNDED: "PAYMENT.CAPTURE.REFUNDED",
  CAPTURE_PENDING: "PAYMENT.CAPTURE.PENDING",
  ORDER_APPROVED: "CHECKOUT.ORDER.APPROVED",
  SUBSCRIPTION_CREATED: "BILLING.SUBSCRIPTION.CREATED",
  SUBSCRIPTION_UPDATED: "BILLING.SUBSCRIPTION.UPDATED",
  SUBSCRIPTION_ACTIVATED: "BILLING.SUBSCRIPTION.ACTIVATED",
  SUBSCRIPTION_REACTIVATED: "BILLING.SUBSCRIPTION.RE-ACTIVATED",
  SUBSCRIPTION_CANCELLED: "BILLING.SUBSCRIPTION.CANCELLED",
  SUBSCRIPTION_SUSPENDED: "BILLING.SUBSCRIPTION.SUSPENDED",
  SUBSCRIPTION_PAYMENT_FAILED: "BILLING.SUBSCRIPTION.PAYMENT.FAILED",
  SALE_COMPLETED: "PAYMENT.SALE.COMPLETED",
  AUTHORIZATION_CREATED: "PAYMENT.AUTHORIZATION.CREATED",
  AUTHORIZATION_VOIDED: "PAYMENT.AUTHORIZATION.VOIDED",
  DISPUTE_CREATED: "CUSTOMER.DISPUTE.CREATED",
  DISPUTE_UPDATED: "CUSTOMER.DISPUTE.UPDATED",
  DISPUTE_RESOLVED: "CUSTOMER.DISPUTE.RESOLVED",
} as const;

export type WebhookEventType =
  (typeof WEBHOOK_EVENTS)[keyof typeof WEBHOOK_EVENTS];

// Payload-free WebhookEvent for list views — the drawer fetches the full
// event (with payload) on demand via getWebhookEventDetail.
export type WebhookEventSummary = Omit<WebhookEvent, "payload">;

// ─── Disputes ────────────────────────────────────────────────────────────────
//
// Modelled on PayPal's Customer Disputes v1 shapes (reasons, statuses,
// lifecycle stages, and outcomes use PayPal's real enum values).

export type DisputeReason =
  | "MERCHANDISE_OR_SERVICE_NOT_RECEIVED"
  | "MERCHANDISE_OR_SERVICE_NOT_AS_DESCRIBED"
  | "UNAUTHORISED"
  | "CREDIT_NOT_PROCESSED"
  | "DUPLICATE_TRANSACTION"
  | "INCORRECT_AMOUNT"
  | "OTHER";

export type DisputeStatus =
  | "WAITING_FOR_SELLER_RESPONSE"
  | "WAITING_FOR_BUYER_RESPONSE"
  | "UNDER_REVIEW"
  | "RESOLVED";

export type DisputeStage = "INQUIRY" | "CHARGEBACK";

export type DisputeOutcome = "RESOLVED_BUYER_FAVOUR" | "RESOLVED_SELLER_FAVOUR";

export interface Dispute {
  /** PayPal-style dispute id (PP-D-…). */
  id: string;
  /** The disputed capture/transaction id. */
  transactionId: string;
  /** The underlying order id (for linking in the UI). */
  orderId: string;
  reason: DisputeReason;
  status: DisputeStatus;
  lifeCycleStage: DisputeStage;
  outcome?: DisputeOutcome;
  amount: number;
  currency: string;
  customer: string;
  createdAt: string;
  updatedAt: string;
}
