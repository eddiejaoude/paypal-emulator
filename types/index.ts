// PayPal order status types
// APPROVED = buyer approved, awaiting capture (set by the emulator's /approve)
export type OrderStatus =
  | "COMPLETED"
  | "PENDING"
  | "APPROVED"
  | "VOIDED"
  | "REFUNDED"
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
  createdAt: string;
  intent: "CAPTURE" | "AUTHORIZE";
}

// Subscription / billing types
export type PlanStatus = "ACTIVE" | "INACTIVE";
export type SubscriptionStatus =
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
  /** Signature verification result (only set for events Studio received). */
  verification?: "verified" | "failed" | "unverified";
  timestamp: string;
  retries: number;
  payload: Record<string, unknown>;
  attempts: WebhookDeliveryAttempt[];
}

// API request log
export type HttpMethod = "GET" | "POST" | "PATCH" | "DELETE";

export interface ApiLogError {
  name: string; // PayPal error code e.g. INSTRUMENT_DECLINED
  message: string; // Raw PayPal message
  plain: string; // Our plain-English explanation
  docsUrl?: string;
}

export interface ApiLog {
  id: string;
  method: HttpMethod;
  endpoint: string;
  status: number;
  latencyMs: number;
  timestamp: string;
  requestBody?: Record<string, unknown>;
  responseBody: Record<string, unknown>;
  error?: ApiLogError;
}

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
}

// Customer — derived by joining Orders + Subscribers on email
export interface Customer {
  email: string;
  orders: Order[];
  subscriptions: Subscriber[];
  totalSpend: number; // sum of COMPLETED order amounts
  currency: string;
  firstSeen: string; // earliest createdAt across orders + subscriptions
}

// Overview stats
export interface DashboardStats {
  totalRevenue: number;
  successfulOrders: number;
  activeSubscriptions: number;
  webhookSuccessRate: number;
  currency: string;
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
