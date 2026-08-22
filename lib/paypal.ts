/**
 * PayPal data layer — checks SQLite sync store first, falls back to mock data.
 *
 * This is the only file dashboard pages call. The sync vs. mock decision
 * is transparent to components — they always call the same functions here.
 *
 * Data flow:
 *   1. Developer opens Studio for the first time → mock data (no SQLite rows)
 *   2. Developer enters credentials + clicks Sync → syncAll() fills SQLite
 *   3. These functions detect filled tables → return real data
 *   4. Developer clicks "Load mock data" in Settings → tables cleared → mock again
 *
 * Real PayPal API calls live in lib/paypal-api.ts (used by sync Server Actions).
 * lib/sync-store.ts handles all SQLite read/write for synced data.
 * lib/webhook-store.ts holds events received via the tunnel proxy.
 */

import { cache } from "react";

import type {
  Order,
  BillingPlan,
  Subscriber,
  WebhookEvent,
  WebhookEndpoint,
  OrderTimelineEvent,
  OrderWithTimeline,
  HealthCheck,
  DashboardStats,
  Customer,
  CurrencyTotal,
} from "@/types";
import {
  mockOrders,
  mockPlans,
  mockSubscribers,
  mockWebhookEvents,
  mockWebhookEndpoints,
  mockStats,
  mockOrderTimelines,
} from "@/lib/mock";
import {
  hasSynced,
  hasSyncedTransactions,
  getSyncedTransactions,
  getTransactionById,
  getTransactionsPage,
  countTransactions,
  type TransactionFilters,
  getTransactionAggregates,
  countActiveSubscribers,
  hasSyncedPlans,
  getSyncedPlans,
  hasSyncedWebhookEndpoints,
  getSyncedWebhookEndpoints,
  hasSubscribers,
  getSubscribers,
  getCustomerSummariesPage,
  countCustomers,
  getCustomerRecords,
  type CustomerSummary,
} from "@/lib/sync-store";
import {
  getEvents,
  getEventsPage,
  countEvents,
  isMockEvent,
  type ReceivedEvent,
} from "@/lib/webhook-store";
import { toWebhookEvent } from "@/lib/event-mapping";
import { getPayPalToken } from "@/lib/paypal-api";
import {
  hasCredentials,
  getEnvironment,
  hasForwardUrl,
  getForwardUrl,
  getMockBaseUrl,
  getMockPublicUrl,
  isOffline,
} from "@/lib/env";
import { fmtCurrency } from "@/lib/format";
import { WEBHOOK_EVENTS } from "@/types";

// ─── Request-level caching ───────────────────────────────────────────────────
//
// React.cache() dedupes reads within one server render: the layout (activity
// feed, sync chips) and the page it wraps hit the same tables, and without
// this each navigation re-ran the same full-table reads 3-4×.
//
// Deliberately NOT cached: config reads (data_source is written and then
// re-read within a single sync action — see syncAll), and the single-row
// lookups the emulator uses between writes in one request.
//
// A DB failure here is allowed to throw: pages surface it via error.tsx
// instead of silently substituting sample data for the developer's real data.

/** The 200 most recent received events, parsed once per render. */
const cachedReceivedEvents = cache(async (): Promise<ReceivedEvent[]> => {
  return getEvents();
});

// ─── Orders ──────────────────────────────────────────────────────────────────

export const listOrders = cache(async (limit?: number): Promise<Order[]> => {
  if (await hasSyncedTransactions()) {
    return getSyncedTransactions(limit);
  }
  // slice(0, undefined) is the whole array, so the mock fallback honours the
  // limit with no branch (and limit 0 correctly yields 0 rows).
  return mockOrders.slice(0, limit);
});

export async function getOrder(id: string): Promise<Order | null> {
  if (await hasSyncedTransactions()) {
    return getTransactionById(id);
  }
  return mockOrders.find((o) => o.id === id) ?? null;
}

export async function getOrderWithTimeline(
  id: string,
): Promise<OrderWithTimeline | null> {
  const synced = await hasSyncedTransactions();

  if (!synced) {
    // Pre-sync: search mock orders with their pre-baked timelines
    const order = mockOrders.find((o) => o.id === id);
    if (!order) return null;
    return { ...order, timeline: mockOrderTimelines[order.id] ?? [] };
  }

  const [order, webhookEvents] = await Promise.all([
    getTransactionById(id),
    cachedReceivedEvents(),
  ]);
  if (!order) return null;

  return {
    ...order,
    timeline: buildTimeline(order, webhookEvents.map(toWebhookEvent)),
  };
}

// ─── Subscriptions ───────────────────────────────────────────────────────────

export const listPlans = cache(
  async (limit?: number): Promise<BillingPlan[]> => {
    if (await hasSyncedPlans()) {
      return getSyncedPlans(limit);
    }
    return mockPlans.slice(0, limit);
  },
);

/**
 * Subscribers — PayPal has no "list all subscribers" endpoint.
 * Records are written to SQLite in real time as BILLING.SUBSCRIPTION.*
 * webhook events arrive through the tunnel proxy.
 *
 * Falls back to mock data only before the first sync and before any
 * subscription webhooks have been received.
 */
export const listSubscribers = cache(
  async (limit?: number): Promise<Subscriber[]> => {
    if (await hasSubscribers()) {
      return getSubscribers(limit);
    }
    if (await hasSynced()) return [];
    return mockSubscribers.slice(0, limit);
  },
);

// ─── Customers ───────────────────────────────────────────────────────────────

/** COMPLETED order totals per currency, largest first — never cross-summed. */
function spendByCurrency(orders: Order[]): CurrencyTotal[] {
  const totals = new Map<string, number>();
  for (const o of orders) {
    if (o.amount <= 0) continue;
    // Completed money counts; partially refunded counts what was kept.
    const kept =
      o.status === "COMPLETED"
        ? o.amount
        : o.status === "PARTIALLY_REFUNDED"
          ? o.amount - (o.refundedAmount ?? 0)
          : 0;
    if (kept <= 0) continue;
    totals.set(o.currency, (totals.get(o.currency) ?? 0) + kept);
  }
  return Array.from(totals, ([currency, total]) => ({ currency, total })).sort(
    (a, b) => b.total - a.total,
  );
}

export interface CustomersPage {
  customers: CustomerSummary[];
  total: number;
}

/** Pre-sync fallback: the same summary shape, derived from the sample data. */
function mockCustomerSummaries(): CustomerSummary[] {
  const map = new Map<string, CustomerSummary>();
  const summaryFor = (email: string, seenAt: string): CustomerSummary => {
    const existing = map.get(email);
    if (existing) {
      if (seenAt < existing.firstSeen) existing.firstSeen = seenAt;
      if (seenAt > existing.lastActive) existing.lastActive = seenAt;
      return existing;
    }
    const created: CustomerSummary = {
      email,
      orderCount: 0,
      completedOrderCount: 0,
      activePlanNames: [],
      spend: [],
      firstSeen: seenAt,
      lastActive: seenAt,
    };
    map.set(email, created);
    return created;
  };

  for (const order of mockOrders) {
    const s = summaryFor(order.customer, order.createdAt);
    s.orderCount++;
    if (order.status === "COMPLETED") s.completedOrderCount++;
  }
  for (const sub of mockSubscribers) {
    const s = summaryFor(sub.email, sub.createdAt);
    if (sub.status === "ACTIVE") s.activePlanNames.push(sub.planName);
  }
  for (const s of map.values()) {
    s.spend = spendByCurrency(mockOrders.filter((o) => o.customer === s.email));
  }

  return Array.from(map.values()).sort((a, b) =>
    b.firstSeen.localeCompare(a.firstSeen),
  );
}

/**
 * One page of customer summaries. Post-sync the join, pagination, and
 * per-currency spend run in SQL; pre-sync the same shape is derived from the
 * small sample dataset in memory.
 */
export async function listCustomersPage(
  page: number,
  pageSize: number,
): Promise<CustomersPage> {
  if (await hasSyncedTransactions()) {
    const offset = (page - 1) * pageSize;
    const [customers, total] = await Promise.all([
      getCustomerSummariesPage(pageSize, offset),
      countCustomers(),
    ]);
    return { customers, total };
  }

  const all = mockCustomerSummaries();
  return {
    customers: all.slice((page - 1) * pageSize, page * pageSize),
    total: all.length,
  };
}

export async function getCustomer(email: string): Promise<Customer | null> {
  let customerOrders: Order[];
  let customerSubs: Subscriber[];

  if (await hasSyncedTransactions()) {
    const records = await getCustomerRecords(email);
    customerOrders = records.orders;
    customerSubs = records.subscribers;
  } else {
    const subscribers = await listSubscribers();
    customerOrders = mockOrders.filter((o) => o.customer === email);
    customerSubs = subscribers.filter((s) => s.email === email);
  }
  if (customerOrders.length === 0 && customerSubs.length === 0) return null;

  const allDates = [
    ...customerOrders.map((o) => o.createdAt),
    ...customerSubs.map((s) => s.createdAt),
  ];
  const firstSeen = [...allDates].sort()[0];

  return {
    email,
    orders: customerOrders,
    subscriptions: customerSubs,
    spend: spendByCurrency(customerOrders),
    firstSeen,
  };
}

// ─── Customer timeline ────────────────────────────────────────────────────────

export interface CustomerTimelineEvent {
  id: string;
  kind: "order" | "subscription" | "webhook";
  label: string;
  detail?: string;
  timestamp: string;
  color: "green" | "red" | "amber" | "blue" | "zinc";
  href?: string;
}

/**
 * Build a unified chronological timeline for a customer from all data sources:
 * orders (with final status), subscriptions, and webhook events whose resourceId
 * matches any of the customer's order or subscription IDs.
 *
 * Returns events newest-first so the developer sees recent activity immediately.
 */
export async function getCustomerTimeline(
  customer: Customer,
): Promise<CustomerTimelineEvent[]> {
  const webhookEvents = await listWebhookEvents();
  const events: CustomerTimelineEvent[] = [];

  // Orders — one timeline entry per order reflecting its final status
  for (const order of customer.orders) {
    const color: CustomerTimelineEvent["color"] =
      order.status === "COMPLETED"
        ? "green"
        : order.status === "DECLINED"
          ? "red"
          : order.status === "REFUNDED"
            ? "amber"
            : order.status === "VOIDED"
              ? "zinc"
              : order.status === "APPROVED" || order.status === "AUTHORIZED"
                ? "blue"
                : "amber";

    const label =
      order.status === "COMPLETED"
        ? "Payment captured"
        : order.status === "DECLINED"
          ? "Payment declined"
          : order.status === "REFUNDED"
            ? "Refund issued"
            : order.status === "VOIDED"
              ? "Authorization voided"
              : order.status === "APPROVED"
                ? "Order approved — awaiting capture"
                : order.status === "AUTHORIZED"
                  ? "Payment authorized — awaiting capture or void"
                  : "Order pending approval";

    events.push({
      id: `order-${order.id}`,
      kind: "order",
      label,
      detail: `${fmtCurrency(order.amount, order.currency)} · ${order.id}`,
      timestamp: order.createdAt,
      color,
      href: `/dashboard/orders/${order.id}`,
    });
  }

  // Subscriptions — one entry per subscription reflecting its current status
  for (const sub of customer.subscriptions) {
    const color: CustomerTimelineEvent["color"] =
      sub.status === "ACTIVE"
        ? "green"
        : sub.status === "SUSPENDED"
          ? "amber"
          : "zinc";

    const label =
      sub.status === "ACTIVE"
        ? "Subscription active"
        : sub.status === "SUSPENDED"
          ? "Subscription suspended"
          : sub.status === "CANCELLED"
            ? "Subscription cancelled"
            : "Subscription created";

    events.push({
      id: `sub-${sub.id}`,
      kind: "subscription",
      label,
      detail: `${sub.planName} · ${fmtCurrency(sub.amount, sub.currency)}/period · ${sub.id}`,
      timestamp: sub.createdAt,
      color,
      href: "/dashboard/subscriptions",
    });
  }

  // Webhook events — match against the customer's order and subscription IDs.
  // Capture events reference the order via relatedOrderId, and sale events
  // reference their subscription via relatedSubscriptionId, not resourceId.
  const orderIds = new Set(customer.orders.map((o) => o.id));
  const subIds = new Set(customer.subscriptions.map((s) => s.id));

  for (const we of webhookEvents) {
    const matchesOrder =
      orderIds.has(we.resourceId) ||
      (we.relatedOrderId !== undefined && orderIds.has(we.relatedOrderId));
    const matchesSub =
      subIds.has(we.resourceId) ||
      (we.relatedSubscriptionId !== undefined &&
        subIds.has(we.relatedSubscriptionId));
    if (!matchesOrder && !matchesSub) continue;

    const color: CustomerTimelineEvent["color"] =
      we.status === "DELIVERED"
        ? "blue"
        : we.status === "FAILED"
          ? "red"
          : "zinc";

    const deliveryDetail =
      we.status === "DELIVERED"
        ? `Delivered${we.attempts[0]?.latencyMs != null ? ` · ${we.attempts[0].latencyMs}ms` : ""}`
        : we.status === "FAILED"
          ? "Delivery failed"
          : "Pending";

    events.push({
      id: `webhook-${we.id}`,
      kind: "webhook",
      label: we.type,
      detail: deliveryDetail,
      timestamp: we.timestamp,
      color,
      href: "/dashboard/webhooks",
    });
  }

  return events.sort(
    (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
  );
}

// ─── Webhooks ────────────────────────────────────────────────────────────────

/**
 * Returns events received via the tunnel proxy from SQLite.
 *
 * Once real data is synced, the seeded mock events from `loadMockData()` are
 * dropped — otherwise they linger in the store (sync never touches received
 * events) and, because they carry "now"-relative timestamps, dominate the
 * sidebar Activity feed and Webhooks page, masking real data.
 *
 * Mode summary:
 *   • before first sync → seeded mock events, else the static mock fallback
 *   • after a real sync → only genuinely-received tunnel events (mock seeds hidden)
 */
export const listWebhookEvents = cache(
  async (limit?: number): Promise<WebhookEvent[]> => {
    const [synced, offline] = await Promise.all([hasSynced(), isOffline()]);
    // Post-sync (and not offline), mock-seeded rows are hidden. With a limit
    // that exclusion must happen in SQL BEFORE the LIMIT — filtering after
    // would let seed rows consume limit slots and undercount real events.
    const excludeMockSeeds = synced && !offline;
    const stored =
      limit != null
        ? await getEventsPage({ limit, excludeMockSeeds })
        : await cachedReceivedEvents();

    // Offline: the seeded sample events ARE the data and reference the seeded
    // orders/subscribers, so show them rather than hiding them as "mock".
    if (offline) {
      return stored.length > 0
        ? stored.map(toWebhookEvent)
        : mockWebhookEvents.slice(0, limit);
    }

    if (synced) {
      const real =
        limit != null ? stored : stored.filter((e) => !isMockEvent(e));
      return real.map(toWebhookEvent);
    }
    if (stored.length > 0) return stored.map(toWebhookEvent);
    return mockWebhookEvents.slice(0, limit);
  },
);

export interface WebhookEventsPage {
  events: WebhookEvent[];
  total: number;
}

/**
 * One page of webhook events, applying the same mode rules as
 * listWebhookEvents but at the SQL level, so the Webhooks page never ships
 * every stored payload to the client at once.
 */
export async function listWebhookEventsPage(
  page: number,
  pageSize: number,
): Promise<WebhookEventsPage> {
  const [synced, offline] = await Promise.all([hasSynced(), isOffline()]);
  const offset = (page - 1) * pageSize;

  // Post-sync (online): stored tunnel events only, seeded samples hidden.
  const excludeMockSeeds = synced && !offline;

  const total = await countEvents(excludeMockSeeds);
  if (total > 0) {
    const stored = await getEventsPage({
      limit: pageSize,
      offset,
      excludeMockSeeds,
    });
    return { events: stored.map(toWebhookEvent), total };
  }

  // Nothing stored: pre-sync and offline fall back to the static samples;
  // post-sync an empty store is genuinely empty.
  if (excludeMockSeeds) return { events: [], total: 0 };
  return {
    events: mockWebhookEvents.slice(offset, offset + pageSize),
    total: mockWebhookEvents.length,
  };
}

export const listWebhookEndpoints = cache(
  async (): Promise<WebhookEndpoint[]> => {
    if (await hasSyncedWebhookEndpoints()) {
      return getSyncedWebhookEndpoints();
    }
    return mockWebhookEndpoints;
  },
);

// ─── Stats ───────────────────────────────────────────────────────────────────

/**
 * Compute dashboard stats from live synced data where available,
 * falling back to mock stats for any unsupported dimension.
 */
export const getDashboardStats = cache(async (): Promise<DashboardStats> => {
  const [synced, webhookEvents] = await Promise.all([
    hasSynced(),
    cachedReceivedEvents(),
  ]);

  // Before any sync — return full mock stats
  if (!synced) return mockStats;

  // Compute webhook success rate from the last 30 received tunnel events
  const recent = webhookEvents.slice(0, 30);
  const webhookSuccessRate =
    recent.length > 0
      ? Math.round(
          (recent.filter((e) => e.forwarded).length / recent.length) * 100,
        )
      : 0;

  // Revenue aggregated in SQL, per currency — no full-table load, and no
  // cross-currency summing. Active subscription count from the subscribers
  // table — the only real source. PayPal's plans API has no per-plan
  // subscriber count (sync stores 0 there), so summing plans[].subscribers
  // would always show 0.
  const [aggregates, activeSubscriptions] = await Promise.all([
    getTransactionAggregates(),
    countActiveSubscribers(),
  ]);

  return {
    revenue: aggregates.revenue,
    completedPayments: aggregates.completedPayments,
    activeSubscriptions,
    webhookSuccessRate,
  };
});

// ─── Order timelines ─────────────────────────────────────────────────────────

/**
 * Build a payment timeline for an order from its status + matching webhook events.
 *
 * PayPal's Transaction Search API doesn't include per-event timestamps, so we
 * synthesise the key events from the final status and enrich with any webhook
 * events whose resourceId matches the order/capture ID.
 */
function buildTimeline(
  order: Order,
  allWebhookEvents: ReturnType<typeof toWebhookEvent>[],
): OrderTimelineEvent[] {
  const events: OrderTimelineEvent[] = [];

  // Emulator orders (ORD-…) walk a real create→approve→capture lifecycle;
  // synced rows are Transaction Search records with only a final status and
  // one timestamp, so their entries must not invent orders-style steps.
  const isEmulatorOrder = order.id.startsWith("ORD-");

  // 1. Creation — always present
  events.push(
    isEmulatorOrder
      ? {
          label: "Order created",
          detail: `Intent: ${order.intent} · ${fmtCurrency(order.amount, order.currency)}`,
          timestamp: order.createdAt,
          type: "info",
        }
      : {
          label: "Transaction recorded",
          detail: fmtCurrency(order.amount, order.currency),
          timestamp: order.createdAt,
          type: "info",
        },
  );

  // 2. Status-derived events (best approximation without per-event timestamps)
  if (order.status === "COMPLETED") {
    events.push({
      label: "Payment captured",
      detail: `${fmtCurrency(order.amount, order.currency)} captured`,
      timestamp: order.createdAt,
      type: "success",
    });
  } else if (order.status === "REFUNDED") {
    events.push({
      label: "Payment captured",
      detail: `${fmtCurrency(order.amount, order.currency)} captured`,
      timestamp: order.createdAt,
      type: "success",
    });
    events.push({
      label: "Refunded",
      detail: isEmulatorOrder
        ? `Full refund of ${fmtCurrency(order.amount, order.currency)}`
        : "Reported reversed/refunded by PayPal (status V)",
      timestamp: order.createdAt,
      type: "error",
    });
  } else if (order.status === "PARTIALLY_REFUNDED") {
    events.push({
      label: "Payment captured",
      detail: `${fmtCurrency(order.amount, order.currency)} captured`,
      timestamp: order.createdAt,
      type: "success",
    });
    events.push({
      label: "Partially refunded",
      detail: `${fmtCurrency(order.refundedAmount ?? 0, order.currency)} of ${fmtCurrency(order.amount, order.currency)} refunded so far`,
      timestamp: order.createdAt,
      type: "error",
    });
  } else if (order.status === "PENDING_SETTLEMENT") {
    events.push({
      label: "Capture pending settlement",
      detail:
        "Accepted (201) but the funds have not settled — eCheck-style. Do not fulfil until PAYMENT.CAPTURE.COMPLETED arrives.",
      timestamp: order.createdAt,
      type: "info",
    });
  } else if (order.status === "VOIDED") {
    events.push({
      label: "Authorization voided",
      detail: "Voided before capture",
      timestamp: order.createdAt,
      type: "error",
    });
  } else if (order.status === "DECLINED") {
    events.push({
      label: "Payment declined",
      detail: isEmulatorOrder
        ? "Declined (simulated failure)"
        : "Denied by PayPal or merchant rules (status D)",
      timestamp: order.createdAt,
      type: "error",
    });
  } else if (order.status === "AUTHORIZED") {
    events.push({
      label: "Payment authorized",
      detail: "Funds reserved — capture or void the authorization",
      timestamp: order.createdAt,
      type: "info",
    });
  } else if (order.status === "APPROVED") {
    events.push({
      label: "Approved by buyer",
      detail: "Awaiting capture",
      timestamp: order.createdAt,
      type: "info",
    });
  } else if (order.status === "PENDING") {
    events.push(
      isEmulatorOrder
        ? {
            label: "Awaiting payer approval",
            timestamp: order.createdAt,
            type: "info",
          }
        : {
            label: "Pending",
            detail: "Reported pending by PayPal (settlement or review)",
            timestamp: order.createdAt,
            type: "info",
          },
    );
  }

  // 3. Enrich with matching webhook events received via the tunnel.
  // Capture events reference the order via relatedOrderId, not resourceId.
  const related = allWebhookEvents.filter(
    (e) => e.resourceId === order.id || e.relatedOrderId === order.id,
  );
  for (const we of related) {
    const latency = we.attempts[0]?.latencyMs;
    events.push({
      label: "Webhook fired",
      detail: `${we.type} → ${we.status}${latency ? ` (${latency}ms)` : ""}`,
      timestamp: we.timestamp,
      type: "webhook",
    });
  }

  return events.sort(
    (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
  );
}

export interface OrdersPage {
  orders: OrderWithTimeline[];
  total: number;
}

/**
 * One page of orders with their timelines, newest first. Timelines are built
 * only for the page's rows — building them for the whole table is
 * O(orders × events) and used to run on every render of the Orders page.
 */
export async function listOrdersWithTimelinePage(
  page: number,
  pageSize: number,
  filters: TransactionFilters = {},
): Promise<OrdersPage> {
  const synced = await hasSyncedTransactions();
  const offset = (page - 1) * pageSize;

  // Pre-sync: mock orders with their pre-baked mock timelines
  if (!synced) {
    const q = filters.q?.toLowerCase();
    const filtered = mockOrders.filter((o) => {
      if (
        q &&
        !o.id.toLowerCase().includes(q) &&
        !o.customer.toLowerCase().includes(q) &&
        !(o.customerName ?? "").toLowerCase().includes(q)
      ) {
        return false;
      }
      if (filters.from && o.createdAt < filters.from) return false;
      if (filters.to && o.createdAt >= `${filters.to}T23:59:59.999Z`) {
        return false;
      }
      return true;
    });
    return {
      orders: filtered.slice(offset, offset + pageSize).map((order) => ({
        ...order,
        timeline: mockOrderTimelines[order.id] ?? [],
      })),
      total: filtered.length,
    };
  }

  // Post-sync: build real timelines from order status + received webhook events
  const [orders, total, webhookEvents] = await Promise.all([
    getTransactionsPage(pageSize, offset, filters),
    countTransactions(filters),
    cachedReceivedEvents(),
  ]);
  const mappedEvents = webhookEvents.map(toWebhookEvent);

  return {
    orders: orders.map((order) => ({
      ...order,
      timeline: buildTimeline(order, mappedEvents),
    })),
    total,
  };
}

// ─── Health checks ───────────────────────────────────────────────────────────

/**
 * Recent webhook delivery success rate — genuinely local (reads Studio's own
 * event store), so it applies in offline and online mode alike. Returns null
 * when no events have been received yet.
 */
async function recentDeliveriesCheck(): Promise<HealthCheck | null> {
  const recentEvents = await getEvents().catch(() => []);
  if (recentEvents.length === 0) return null;

  const sample = recentEvents.slice(0, 10);
  const failed = sample.filter((e) => !e.forwarded && e.attempts.length > 0);
  const rate = Math.round(
    ((sample.length - failed.length) / sample.length) * 100,
  );

  return {
    id: "webhook-delivery",
    label: "Recent webhook deliveries",
    description:
      "Checks that your last 10 received events were forwarded successfully.",
    status: failed.length === 0 ? "pass" : failed.length <= 2 ? "warn" : "fail",
    detail:
      failed.length === 0
        ? `All ${sample.length} recent events forwarded successfully`
        : `${failed.length} failed in last ${sample.length} events · ${rate}% success rate`,
    fixUrl: failed.length > 0 ? "/dashboard/webhooks" : undefined,
    fixLabel: failed.length > 0 ? "View in Webhooks" : undefined,
  };
}

/** Forward-target configuration — local, applies in every mode. */
function forwardUrlCheck(): HealthCheck {
  const fwdConfigured = hasForwardUrl();
  return {
    id: "forward-url",
    label: "Webhook forward target",
    description:
      "STUDIO_FORWARD_URL tells Studio where to forward received PayPal webhooks.",
    status: fwdConfigured ? "pass" : "warn",
    detail: fwdConfigured
      ? `Forwarding to: ${getForwardUrl()}`
      : "Set STUDIO_FORWARD_URL to forward webhooks to your local dev server.",
    fixUrl: fwdConfigured ? undefined : "/dashboard/settings",
    fixLabel: fwdConfigured ? undefined : "Open Settings",
  };
}

/**
 * Run real integration health checks against the current mode.
 * Re-runs on every page load — refresh the page to re-check.
 *
 * Offline gets its own honest set: the emulator's reachability is measured
 * for real, and no check pretends to have talked to PayPal. (Previously the
 * offline fake token made "PayPal API authentication" pass in 0ms and the
 * environment check claimed PAYPAL_ENVIRONMENT=sandbox.)
 */
export async function getHealthChecks(): Promise<HealthCheck[]> {
  const checks: HealthCheck[] = [];
  const credOk = hasCredentials();
  const env = getEnvironment();

  if (await isOffline()) {
    // 1. Mode — why Studio is offline
    checks.push({
      id: "environment",
      label: "Offline mode active",
      description:
        "Studio is serving the built-in PayPal emulator with sample data. No real API calls are made.",
      status: "pass",
      detail: !credOk
        ? "No credentials configured — offline is the default"
        : process.env.PAYPAL_ENVIRONMENT === "offline"
          ? "PAYPAL_ENVIRONMENT=offline is set"
          : "Sample data is loaded — open the sync menu and click “Sync real data” to go online",
    });

    // 2. Emulator reachability — a real request to the same OAuth endpoint a
    // developer's app calls, timed honestly.
    let emulatorOk = false;
    let emulatorLatency = 0;
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 3_000);
      const start = Date.now();
      const res = await fetch(`${getMockBaseUrl()}/v1/oauth2/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "grant_type=client_credentials",
        cache: "no-store",
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      emulatorLatency = Date.now() - start;
      emulatorOk = res.ok;
    } catch {
      // unreachable — detail below
    }

    checks.push({
      id: "emulator",
      label: "PayPal API emulator",
      description: `Verifies the local emulator answers the OAuth call your app makes (${getMockPublicUrl()}).`,
      status: emulatorOk ? "pass" : "fail",
      detail: emulatorOk
        ? `Token endpoint responded in ${emulatorLatency}ms`
        : "The emulator did not respond — restart Studio and reload this page.",
      fixUrl: emulatorOk ? undefined : "/dashboard/connect",
      fixLabel: emulatorOk ? undefined : "Open Connect",
    });

    // 3. Credentials — optional offline, so absence is a warn, not a fail
    checks.push({
      id: "credentials",
      label: credOk
        ? "Credentials present (not used offline)"
        : "No credentials (not needed offline)",
      description:
        "Offline mode needs no PayPal account. Credentials only matter when you switch to real data.",
      status: credOk ? "pass" : "warn",
      detail: credOk
        ? "Open the sync menu and click “Sync real data” to use them."
        : "Add PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET to .env.local to use PayPal's sandbox.",
      fixUrl: credOk ? undefined : "/dashboard/settings",
      fixLabel: credOk ? undefined : "Open Settings",
    });

    // 4–5. Local checks shared with online mode
    const deliveries = await recentDeliveriesCheck();
    if (deliveries) checks.push(deliveries);
    checks.push(forwardUrlCheck());

    return checks;
  }

  // 1. Credentials
  checks.push({
    id: "credentials",
    label: "Credentials configured",
    description:
      "PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET are present in your environment.",
    status: credOk ? "pass" : "fail",
    detail: credOk
      ? `Client ID detected · Environment: ${env}`
      : "Add PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET to your .env file.",
    fixUrl: credOk ? undefined : "/dashboard/settings",
    fixLabel: credOk ? undefined : "Open Settings",
  });

  // 2. Environment
  checks.push({
    id: "environment",
    label:
      env === "sandbox"
        ? "Sandbox environment active"
        : "Live environment active",
    description:
      env === "sandbox"
        ? "Confirms you are running against the sandbox API — safe for development."
        : "You are running against the live PayPal API. Real money will be processed.",
    status: env === "sandbox" ? "pass" : "warn",
    detail:
      env === "sandbox"
        ? "PAYPAL_ENVIRONMENT=sandbox · Safe for development"
        : "PAYPAL_ENVIRONMENT=live · Real transactions will be processed",
  });

  if (!credOk) return checks; // can't verify anything else without credentials

  // 3. OAuth token / API reachability
  let tokenOk = false;
  let tokenLatency = 0;
  try {
    const start = Date.now();
    await getPayPalToken();
    tokenLatency = Date.now() - start;
    tokenOk = true;
  } catch {
    // failed — detail below
  }

  checks.push({
    id: "api-auth",
    label: "PayPal API authentication",
    description:
      "Verifies that your credentials can obtain a valid OAuth access token.",
    status: tokenOk ? "pass" : "fail",
    detail: tokenOk
      ? `Token exchange succeeded in ${tokenLatency}ms`
      : "Token exchange failed — check your Client ID and Secret are correct.",
    fixUrl: tokenOk
      ? undefined
      : "https://developer.paypal.com/api/rest/#link-getclientidandclientsecret",
    fixLabel: tokenOk ? undefined : "PayPal credentials guide",
  });

  // 4. Webhook endpoints (requires prior sync)
  const hasEndpoints = await hasSyncedWebhookEndpoints().catch(() => false);

  if (hasEndpoints) {
    const endpoints = await getSyncedWebhookEndpoints().catch(() => []);
    const allEvents = endpoints.flatMap((ep) => ep.events);
    const criticalEvents: string[] = [
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      WEBHOOK_EVENTS.CAPTURE_DENIED,
    ];
    const missing = criticalEvents.filter((e) => !allEvents.includes(e));

    checks.push({
      id: "webhook-endpoints",
      label: "Webhook endpoints registered",
      description:
        "At least one webhook endpoint is registered with your PayPal app.",
      status: endpoints.length > 0 ? "pass" : "warn",
      detail: `${endpoints.length} endpoint${endpoints.length !== 1 ? "s" : ""} registered`,
    });

    checks.push({
      id: "critical-events",
      label: "Critical event types subscribed",
      description:
        "Endpoints should subscribe to PAYMENT.CAPTURE.COMPLETED and PAYMENT.CAPTURE.DENIED at minimum.",
      status: missing.length === 0 ? "pass" : "warn",
      detail:
        missing.length === 0
          ? "All critical event types are subscribed"
          : `Missing on registered endpoints: ${missing.join(", ")}`,
      fixUrl:
        missing.length > 0
          ? "https://developer.paypal.com/api/rest/webhooks/event-names/"
          : undefined,
      fixLabel: missing.length > 0 ? "View all event names" : undefined,
    });
  } else {
    checks.push({
      id: "webhook-endpoints",
      label: "Webhook endpoints (not synced)",
      description:
        "Sync your PayPal data to verify registered webhook endpoints.",
      status: "warn",
      detail: "Click Sync in the header to check your registered endpoints.",
    });
  }

  // 5. Recent webhook delivery success rate (from tunnel proxy events)
  const deliveries = await recentDeliveriesCheck();
  if (deliveries) checks.push(deliveries);

  // 6. Forward URL
  checks.push(forwardUrlCheck());

  return checks;
}
