// PayPal order status types
export type OrderStatus =
  | "COMPLETED"
  | "PENDING"
  | "VOIDED"
  | "REFUNDED"
  | "DECLINED";

export interface Order {
  id: string;
  status: OrderStatus;
  amount: number;
  currency: string;
  customer: string;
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
