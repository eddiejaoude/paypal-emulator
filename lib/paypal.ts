/**
 * PayPal data layer — checks SQLite sync store first, falls back to mock data.
 *
 * This is the only file dashboard pages call. The sync vs. mock decision
 * is transparent to components — they always call the same functions here.
 *
 * Data flow:
 *   1. Developer opens PayPal Emulator for the first time → mock data (no SQLite rows)
 *   2. Developer enters credentials + clicks Sync → syncAll() fills SQLite
 *   3. These functions detect filled tables → return real data
 *   4. Developer clicks "Load sample data" in Settings → tables cleared → samples again
 *
 * Real PayPal API calls live in lib/paypal-api.ts (used by sync Server Actions).
 * lib/sync-store.ts handles all SQLite read/write for synced data.
 * lib/webhook-store.ts holds events received via the tunnel proxy.
 */

import "server-only";

import { cache } from "react";

import { SUBSCRIPTION_STATUS_PRESENTATION } from "@/lib/subscription-status";
import { subscriberHref } from "@/lib/subscriber-href";
import { webhookEventHref } from "@/lib/webhook-event-href";
import {
  paymentIdsNamedBy,
  resourceRefKey,
  subscriptionIdsNamedBy,
} from "@/lib/request-correlation";
import type { PaymentRecordRef } from "@/lib/request-correlation";
import { isOrder, isPaymentTransaction, paypalIdFor } from "@/types";
import type {
  PaymentRecord,
  StoredPayment,
  BillingPlan,
  Subscriber,
  WebhookEvent,
  WebhookEventSummary,
  WebhookEndpoint,
  PaymentTimelineEvent,
  PaymentWithTimeline,
  HealthCheck,
  HealthStatus,
  DashboardStats,
  Customer,
  CustomerSpend,
} from "@/types";
import {
  mockPayments,
  mockPlans,
  mockSubscribers,
  mockWebhookEvents,
  mockWebhookEndpoints,
  mockStats,
  mockPaymentTimelines,
} from "@/lib/mock";
import {
  getAllSyncMeta,
  getConfig,
  hasSynced,
  hasSyncedTransactions,
  getSyncedPayments,
  getPaymentById,
  countPaymentsByTransactionId,
  resolvePaymentRowKeys,
  getPaymentsPage,
  countPayments,
  getPaymentFacets,
  paymentFacetsOf,
  type PaymentFacets,
  type PaymentFilters,
  getPaymentAggregates,
  countActiveSubscribers,
  hasSyncedPlans,
  getSyncedPlans,
  hasSyncedWebhookEndpoints,
  getSyncedWebhookEndpoints,
  hasSubscribers,
  getSubscribers,
  countSubscribers,
  getSubscriberById,
  getCustomerSummariesPage,
  countCustomers,
  getCustomerRecords,
  getCompletedOrderChoices,
  type CompletedOrderChoice,
  type CustomerSummary,
} from "@/lib/sync-store";
import {
  getEvents,
  getEventsPage,
  getEventsForHealth,
  getEventSummariesForPayoutBatch,
  getEventSummariesForResources,
  getEventSummariesForSubscription,
  countEvents,
  countBlockedEvents,
  countPendingVerification,
  getEventBodies,
  type ReceivedEventSummary,
} from "@/lib/webhook-store";
import type { WebhookHealthFilter } from "@/lib/health-history";
import {
  isMockEvent,
  outcomeOfStored,
  webhookHealth,
  NO_REAL_DELIVERIES,
  WEBHOOK_HEALTH_WINDOW,
} from "@/lib/webhook-health";
import { describeOverride } from "@/lib/webhook-policy";
import {
  EVENT_CATCH_ALL,
  missingEventTypes,
} from "@/lib/webhook-subscriptions";
import { toWebhookEventSummary } from "@/lib/event-mapping";
import { forwardTargetConfig } from "@/lib/forward-target";
import { parseJson } from "@/lib/row-parse";
import { recordedSaleTimes } from "@/lib/emulator/sales";
import { roundMinorUnits } from "@/lib/money";
import {
  DEFAULT_SYNC_DAYS,
  parseSyncDays,
  type PaymentDataScope,
} from "@/lib/dashboard-metrics";
import {
  exchangeCredentials,
  pairRefused,
  refusedPairMessage,
} from "@/lib/credential-exchange";
import {
  fetchPayPalBalances,
  getPayPalToken,
  type AccountBalance,
} from "@/lib/paypal-api";
import { logRefusal } from "@/lib/paypal-http";
import { PAYPAL_SANDBOX_STATUS_URL } from "@/lib/paypal-errors";
import {
  forwardUrlSetting,
  getMockBaseUrl,
  getUnverifiedForwardOverride,
  isOffline,
  getApiBase,
  getMode,
} from "@/lib/env";
import { pinnedOfflineByEnv } from "@/lib/env-flags";
import {
  ADD_SANDBOX_APP_HREF,
  FORWARD_TARGET_HREF,
  LEAVE_SNAPSHOT_ACTION,
  MODE_CONTROL_LABEL,
  MODE_LABEL,
  OFFLINE_PIN_HINT,
  SET_FORWARD_TARGET_ACTION,
  SET_FORWARD_TARGET_NEXT_STEP,
  SNAPSHOT_LABEL,
  SWITCH_AND_SYNC_ACTION,
  SYNC_SANDBOX_ACTION,
} from "@/lib/mode-copy";
import { hasStoredCredentials, sandboxSnapshotActive } from "@/lib/state-store";
import {
  NO_SANDBOX_CREDENTIALS_MESSAGE,
  resolveCredentials,
} from "@/lib/credential-profiles";
import { fmtCurrency } from "@/lib/format";
import { clampPage } from "@/lib/paging";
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

/**
 * The 200 most recent received events, read once per render — payload-free.
 *
 * The newest window is what its consumers want: the Overview's delivery
 * verdict and the unlimited listWebhookEvents read. Timelines never read
 * it, because a window of the newest 200 is exactly what dropped an older
 * payment's deliveries (#841); they look theirs up by id
 * (timelineDeliveries below).
 */
const cachedReceivedEvents = cache(
  async (): Promise<ReceivedEventSummary[]> => {
    return getEvents();
  },
);

/**
 * Whether the sample dataset may stand in for a data type's stored rows.
 *
 * Two conditions, and the second one is the fix for a report that read as a
 * data-loss scare: "I added a new PayPal sandbox app, switched to it, and
 * Payments, Customers and Activity still show data." They did, because until
 * now every reader below asked ONE question — has this data type ever been
 * synced into the environment's own database — and a new profile gets its own
 * empty `sandbox.<id>.db` (lib/db.ts). So the answer was no, the samples from
 * lib/mock.ts rendered, and they rendered while PayPal Emulator was authenticating as
 * that sandbox app and calling api-m.sandbox.paypal.com. A developer cannot
 * tell that apart from their own PayPal account's data, and the strip above
 * the page saying so disappeared the moment ANY data type synced.
 *
 * Samples are a property of the LOCAL EMULATOR, which is what `isOffline()`
 * really asks (lib/env.ts: it means "this environment reads offline.db").
 * There, the samples are the dataset: the seed writes them into the file
 * (lib/emulator/seed.ts) and this fallback only covers the instant before
 * that seed has run. Pointed at PayPal's sandbox, an unsynced store is
 * genuinely empty, and empty is the honest answer — every surface that reads
 * one says how to fill it (lib/sync-status.ts).
 *
 * Takes the predicate rather than a boolean so each caller keeps asking about
 * ITS own data type: transactions, plans and webhook endpoints sync
 * separately, and a plans-only sync must not make the payments readers claim
 * a transaction sync happened.
 */
async function samplesStandIn(
  hasSyncedType: () => Promise<boolean>,
): Promise<boolean> {
  const [synced, offline] = await Promise.all([hasSyncedType(), isOffline()]);
  return !synced && offline;
}

/**
 * Which seeded sample deliveries a webhook read keeps, as one rule for every
 * reader. On the emulator (`offline`) the seed's MOCK-RCV-* rows are the
 * dataset and reference the seeded orders and subscribers, so they stay.
 * Pointed at PayPal's sandbox once a sync has happened they are hidden: sync
 * never touches received events, and their "now"-relative timestamps would
 * read as this account's deliveries.
 */
async function sampleDeliveryRule(): Promise<{
  offline: boolean;
  excludeMockSeeds: boolean;
}> {
  const [synced, offline] = await Promise.all([hasSynced(), isOffline()]);
  return { offline, excludeMockSeeds: synced && !offline };
}

/**
 * The bound on one timeline's delivery read, newest first. Every row it can
 * return names one of the timeline's own ids, so only deliveries about those
 * resources can reach it, never a busy store.
 *
 * Where it can be reached, the page says so: a customer reads up to 50
 * payments and 50 subscriptions (CUSTOMER_HISTORY_LIMIT), and 50 monthly
 * subscriptions pass 500 sale deliveries within a year, so the customer
 * timeline carries the stored total and its page names the cut.
 *
 * The payment timelines ignore the total, and the cut there is silent. A
 * single payment's own lifecycle sends a handful of events (approval,
 * capture, refund, reversal, a dispute's few), and the Payments list reads
 * one page of 50 payments, so the bound needs ten deliveries per payment on
 * average before it cuts anything. A row with nowhere to say "cut" is the
 * price of not giving every list row a counter for a case no lifecycle
 * produces.
 */
const TIMELINE_DELIVERY_LIMIT = 500;

/**
 * The stored deliveries that name any of `ids`, for a timeline (#841), and
 * how many are stored under the same rule (`total` exceeds
 * `deliveries.length` only when TIMELINE_DELIVERY_LIMIT cut the read).
 *
 * Looked up by id rather than filtered out of the newest 200, so however
 * many deliveries about OTHER resources the profile holds, a payment's or a
 * customer's own stay on its timeline. Sample rows are dropped in SQL under
 * sampleDeliveryRule, so after a sandbox sync one can neither appear nor
 * take a real delivery's slot.
 */
async function timelineDeliveries(
  ids: Iterable<string>,
): Promise<{ deliveries: WebhookEventSummary[]; total: number }> {
  const { excludeMockSeeds } = await sampleDeliveryRule();
  const { events, total } = await getEventSummariesForResources(
    [...new Set(ids)],
    { limit: TIMELINE_DELIVERY_LIMIT, excludeMockSeeds },
  );
  return { deliveries: events.map(toWebhookEventSummary), total };
}

/** What an object page's Events tab lists, and how many there are. */
export interface ObjectDeliveries {
  /** Newest first, at most the limit asked for. */
  deliveries: WebhookEventSummary[];
  /** Every delivery that matched, so the tab can say when it shows fewer. */
  total: number;
}

/** Newest first, the order every Events tab lists in. */
function newestFirst(deliveries: WebhookEventSummary[]): WebhookEventSummary[] {
  return [...deliveries].sort(
    (a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp),
  );
}

/**
 * The deliveries that name any of `ids`, for an object page's Events tab
 * (#1223): the payment, invoice and customer pages. The same predicate as
 * the timelines (getEventSummariesForResources: what a delivery is about,
 * the order a capture names, the subscription a sale names) under the same
 * sample rule, so a tab never lists a delivery its Overview's timeline
 * would not, with the sample deliveries standing in on an emulator whose
 * seed has not run (orSampleDeliveries).
 */
export async function getDeliveriesNaming(
  ids: readonly string[],
  limit: number,
): Promise<ObjectDeliveries> {
  const unique = [...new Set(ids)];
  const { excludeMockSeeds } = await sampleDeliveryRule();
  const { events, total } = await getEventSummariesForResources(unique, {
    limit,
    excludeMockSeeds,
  });
  const read = await orSampleDeliveries(
    { deliveries: events.map(toWebhookEventSummary), total },
    (we) =>
      unique.some(
        (id) =>
          paymentIdsNamedBy(we).includes(id) ||
          subscriptionIdsNamedBy(we).includes(id),
      ),
  );
  return {
    deliveries: newestFirst(read.deliveries).slice(0, limit),
    total: read.total,
  };
}

/**
 * The deliveries about one payout batch, for the payout page's Events tab
 * (#1223), under the same sample rule as every other delivery read. A
 * payout delivery names its batch only in the body
 * (getEventSummariesForPayoutBatch), so it needs a read of its own.
 */
export async function getPayoutDeliveries(
  batchId: string,
  limit: number,
): Promise<ObjectDeliveries> {
  const { excludeMockSeeds } = await sampleDeliveryRule();
  const { events, total } = await getEventSummariesForPayoutBatch(batchId, {
    limit,
    excludeMockSeeds,
  });
  return { deliveries: events.map(toWebhookEventSummary), total };
}

// ─── Payments ────────────────────────────────────────────────────────────────
//
// "Payment" spans both models: Orders v2 orders (offline emulator) and
// Transaction Search reporting rows (synced). Readers return the
// PaymentRecord union so callers narrow on `kind` rather than assuming one.

export const listPayments = cache(
  async (limit?: number): Promise<StoredPayment[]> => {
    // slice(0, undefined) is the whole array, so the sample branch honours the
    // limit with no branch of its own (and limit 0 correctly yields 0 rows).
    if (await samplesStandIn(hasSyncedTransactions)) {
      return mockPayments.slice(0, limit);
    }
    return getSyncedPayments(limit);
  },
);

/**
 * Captured orders the dispute simulator can act on, newest first, capped.
 *
 * The store does the filtering and the capping in SQL; the pre-sync branch
 * mirrors it over the sample set so the picker behaves the same before the
 * offline seed has run.
 */
export async function listCompletedOrderChoices(
  limit: number,
): Promise<CompletedOrderChoice[]> {
  if (await samplesStandIn(hasSyncedTransactions)) {
    return mockPayments
      .filter((p) => isOrder(p) && p.status === "COMPLETED")
      .slice(0, limit)
      .map((p) => ({
        id: p.id,
        customer: p.customer,
        customerName: p.customerName,
        amount: p.amount,
        currency: p.currency,
      }));
  }
  return getCompletedOrderChoices(limit);
}

/**
 * Find a sample payment by PayPal Emulator's row key, falling back to PayPal's
 * transaction_id when it identifies exactly one row — the same resolution the
 * store does, so a link behaves identically before and after a sync.
 */
function findMockPayment(id: string): StoredPayment | undefined {
  const byRowKey = mockPayments.find((p) => p.id === id);
  if (byRowKey) return byRowKey;
  const byTransactionId = mockPayments.filter(
    (p) => isPaymentTransaction(p) && p.transactionId === id,
  );
  return byTransactionId.length === 1 ? byTransactionId[0] : undefined;
}

export async function getPayment(id: string): Promise<StoredPayment | null> {
  if (await samplesStandIn(hasSyncedTransactions)) {
    return findMockPayment(id) ?? null;
  }
  return getPaymentById(id);
}

/**
 * How many stored rows PayPal reported under one transaction_id. A detail
 * page uses it to tell "this record is gone" apart from "that transaction_id
 * covers several reporting rows" — the second deserves a list, not a
 * not-found.
 */
export async function countPaymentsForTransactionId(
  transactionId: string,
): Promise<number> {
  if (await samplesStandIn(hasSyncedTransactions)) {
    return mockPayments.filter(
      (p) => isPaymentTransaction(p) && p.transactionId === transactionId,
    ).length;
  }
  return countPaymentsByTransactionId(transactionId);
}

/**
 * The row key each timeline link on the API Requests page must carry, keyed
 * by resourceRefKey(). A pair that resolves to no single record is absent,
 * and the surface says so instead of offering a link (issue #384).
 *
 * Through the same fallback every payment read here goes through, so a link
 * is offered exactly when the page it points at can resolve the row: before
 * a transactions sync the samples ARE the dataset, and a recorded call
 * naming a real PayPal id has no sample to open.
 */
export async function resolveTimelineRowKeys(
  refs: readonly PaymentRecordRef[],
): Promise<Record<string, string>> {
  // Before the fallback decision, not after it: a `?requestId=` view and an
  // unfiltered page with no payment ids on it would otherwise pay a
  // sync_meta read for an answer that is empty by construction, which is
  // how getResourceRefsForLogs orders the same guard (review of #384).
  if (refs.length === 0) return {};
  if (await samplesStandIn(hasSyncedTransactions)) {
    const resolved: Record<string, string> = {};
    for (const ref of refs) {
      const match = findMockPaymentOfKind(ref);
      if (match) resolved[resourceRefKey(ref.kind, ref.id)] = match.id;
    }
    return resolved;
  }
  return resolvePaymentRowKeys(refs);
}

/**
 * The one sample payment an id addresses AS a kind, mirroring the store's
 * resolution: an order by its own row key, a reporting row by PayPal's
 * transaction_id where exactly one sample carries it.
 */
function findMockPaymentOfKind(
  ref: PaymentRecordRef,
): StoredPayment | undefined {
  if (ref.kind === "order") {
    return mockPayments.find((p) => isOrder(p) && p.id === ref.id);
  }
  const reported = mockPayments.filter(
    (p) => isPaymentTransaction(p) && p.transactionId === ref.id,
  );
  return reported.length === 1 ? reported[0] : undefined;
}

export async function getPaymentWithTimeline(
  id: string,
): Promise<PaymentWithTimeline | null> {
  if (await samplesStandIn(hasSyncedTransactions)) {
    // The sample payments carry pre-baked timelines.
    const payment = findMockPayment(id);
    if (!payment) return null;
    return { ...payment, timeline: mockPaymentTimelines[payment.id] ?? [] };
  }

  const [payment, { deliveries }] = await Promise.all([
    getPaymentById(id),
    timelineDeliveries([id]),
  ]);
  if (!payment) return null;

  return {
    ...payment,
    timeline: buildTimeline(payment, deliveries),
  };
}

// ─── Subscriptions ───────────────────────────────────────────────────────────

export const listPlans = cache(
  async (limit?: number): Promise<BillingPlan[]> => {
    if (await samplesStandIn(hasSyncedPlans)) {
      return mockPlans.slice(0, limit);
    }
    return getSyncedPlans(limit);
  },
);

/**
 * Subscribers. PayPal has no "list all subscribers" endpoint, so records are
 * written to SQLite as BILLING.SUBSCRIPTION.* events arrive through the tunnel
 * or the poll relay.
 *
 * Samples stand in only on the local emulator, and only until something real
 * is stored: a subscriber row is the emulator's own too, so a stored row
 * always wins.
 */
export const listSubscribers = cache(
  async (limit?: number): Promise<Subscriber[]> => {
    if (await hasSubscribers()) {
      return getSubscribers(limit);
    }
    return (await samplesStandIn(hasSynced))
      ? mockSubscribers.slice(0, limit)
      : [];
  },
);

export interface SubscribersPage {
  subscribers: Subscriber[];
  /** Every subscriber the list pages through, not the rows on this page. */
  total: number;
  /** The page served: the one asked for, clamped to 1 through the last. */
  page: number;
}

/**
 * One page of subscribers, newest first, from the same source listSubscribers
 * reads: stored rows once there are any, otherwise the samples where they
 * stand in.
 *
 * Counted before it is read so the page can be clamped: a `?page=` past the
 * end (a stale link, or rows removed since) serves the last page rather than
 * an empty table under a non-zero total (#530). The count doubles as the
 * "any stored rows?" probe listSubscribers makes with hasSubscribers, since
 * COUNT(*) is 0 exactly when that probe finds nothing: two reads, not three.
 */
export async function listSubscribersPage(
  page: number,
  pageSize: number,
): Promise<SubscribersPage> {
  const storedTotal = await countSubscribers();
  const stored = storedTotal > 0;
  const samples =
    !stored && (await samplesStandIn(hasSynced)) ? mockSubscribers : [];
  const total = stored ? storedTotal : samples.length;
  const { page: served } = clampPage(page, total, pageSize);
  const offset = (served - 1) * pageSize;
  return {
    subscribers: stored
      ? await getSubscribers(pageSize, offset)
      : samples.slice(offset, offset + pageSize),
    total,
    page: served,
  };
}

/**
 * One subscriber by its subscription id, from the same source the list reads
 * (listSubscribersPage): a stored row once there is one, otherwise the sample
 * with that id where the samples stand in. Null when neither holds it, which
 * the subscription page answers with its not-found state (#1218).
 *
 * The stored lookup runs first because finding the row already proves stored
 * rows exist, so the common case is one read. A sample is only an answer
 * while the list shows samples: one stored row replaces them all.
 */
export async function getSubscriber(id: string): Promise<Subscriber | null> {
  const stored = await getSubscriberById(id);
  if (stored) return stored;
  if ((await hasSubscribers()) || !(await samplesStandIn(hasSynced))) {
    return null;
  }
  return mockSubscribers.find((s) => s.id === id) ?? null;
}

/** One subscription's lifecycle, and how much of its delivery history it holds. */
export interface SubscriptionTimeline {
  /** Newest first. */
  events: PaymentTimelineEvent[];
  /**
   * `total` exceeds `read` only when TIMELINE_DELIVERY_LIMIT cut the oldest
   * deliveries, which the page then says (the customer timeline's rule).
   */
  deliveries: { read: number; total: number };
}

/**
 * What each delivery on a subscription's timeline says happened to it.
 * BILLING.SUBSCRIPTION.* events are its state changes; PAYMENT.SALE.* are
 * its money, which PayPal reports as sales rather than as a subscription
 * event (the renewal quirk app/docs/subscriptions/page.mdx explains). The
 * event's own name stays in the entry's detail line, so a type this table
 * does not list still says what arrived.
 */
const SUBSCRIPTION_DELIVERY_LABELS: Partial<Record<string, string>> = {
  [WEBHOOK_EVENTS.SUBSCRIPTION_CREATED]: "Subscription created",
  [WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED]: "Subscription activated",
  [WEBHOOK_EVENTS.SUBSCRIPTION_UPDATED]: "Subscription updated",
  [WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED]: "Subscription suspended",
  [WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED]: "Subscription cancelled",
  [WEBHOOK_EVENTS.SUBSCRIPTION_EXPIRED]: "Subscription expired",
  [WEBHOOK_EVENTS.SUBSCRIPTION_PAYMENT_FAILED]: "Payment failed",
  [WEBHOOK_EVENTS.SALE_COMPLETED]: "Payment completed",
  [WEBHOOK_EVENTS.SALE_REFUNDED]: "Payment refunded",
  [WEBHOOK_EVENTS.SALE_REVERSED]: "Payment reversed",
};

/**
 * One subscription's lifecycle as one list (#1218): the row's own creation,
 * then every delivery about it, each entry linking to that delivery in the
 * Webhooks drawer.
 *
 * The deliveries are the state changes. The subscriber row keeps only its
 * current status, so the history of how it got there is the events PayPal
 * (or the emulator) sent: the BILLING.SUBSCRIPTION.* ones naming it, its
 * PAYMENT.SALE.COMPLETED sales through `billing_agreement_id`, and the
 * refunds and reversals of those sales through `sale_id`
 * (getEventSummariesForSubscription). The status the header shows is the
 * row's; the timeline is the evidence for it.
 */
export async function getSubscriptionTimeline(
  sub: Subscriber,
): Promise<SubscriptionTimeline> {
  const [{ deliveries, total }, saleTimes] = await Promise.all([
    subscriptionDeliveries(sub.id),
    recordedSaleTimes([sub.id]),
  ]);

  const events: PaymentTimelineEvent[] = [
    {
      label: "Subscription created",
      detail: `${sub.planName} · ${sub.price ? `${fmtCurrency(sub.price.amount, sub.price.currency)}/period` : "price unknown"}`,
      timestamp: sub.createdAt,
      type: "info",
    },
  ];
  for (const we of deliveries) {
    events.push({
      label: SUBSCRIPTION_DELIVERY_LABELS[we.type] ?? "Webhook fired",
      detail: `${webhookTimelineDetail(we)}${billedDetail(we, saleTimes)}`,
      timestamp: we.timestamp,
      type: "webhook",
      href: webhookEventHref(we.id),
    });
  }

  return {
    events: events.sort(
      (a, b) =>
        new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
    ),
    deliveries: { read: deliveries.length, total },
  };
}

/**
 * The stored deliveries about one subscription, under the sample rule every
 * timeline read follows, with the samples standing in on an emulator whose
 * seed has not run (orSampleDeliveries).
 */
async function subscriptionDeliveries(
  id: string,
): Promise<{ deliveries: WebhookEventSummary[]; total: number }> {
  const { excludeMockSeeds } = await sampleDeliveryRule();
  const { events, total } = await getEventSummariesForSubscription(id, {
    limit: TIMELINE_DELIVERY_LIMIT,
    excludeMockSeeds,
  });
  return orSampleDeliveries(
    { deliveries: events.map(toWebhookEventSummary), total },
    (we) => subscriptionIdsNamedBy(we).includes(id),
  );
}

// ─── Customers ───────────────────────────────────────────────────────────────

/** COMPLETED payment totals per currency, largest first — never cross-summed. */
function spendByCurrency(payments: PaymentRecord[]): CustomerSpend[] {
  const totals = new Map<string, { total: number; completed: number }>();
  for (const p of payments) {
    if (p.amount <= 0) continue;
    // Completed money counts; partially refunded counts what was kept.
    const kept =
      p.status === "COMPLETED"
        ? p.amount
        : p.status === "PARTIALLY_REFUNDED"
          ? p.amount - (p.refundedAmount ?? 0)
          : 0;
    // Skipping a non-positive row is the same decision the stored half
    // makes with MAX(amount - refunded_amount, 0) (CUSTOMER_SPEND_SQL in
    // lib/sync-store.ts): a refundedAmount above its own amount leaves
    // nothing kept, never negative money that would subtract from another
    // payment in the same currency (#319). This half only ever reads the
    // sample set, and the shipped one carries no refundedAmount at all, so
    // tests/unit/paypal-presync-rules.test.ts holds the case with a fixture
    // row instead (#364).
    if (kept <= 0) continue;
    const entry = totals.get(p.currency) ?? { total: 0, completed: 0 };
    entry.total += kept;
    // Only COMPLETED rows are counted, so this is the same denominator the
    // SQL aggregate produces for a synced customer.
    if (p.status === "COMPLETED") entry.completed += 1;
    totals.set(p.currency, entry);
  }
  // Rounded on the way out, exactly as the SQL aggregate is: this is the
  // same figure, computed over sample data instead of stored rows, and it
  // reaches the same customer profile.
  return Array.from(totals, ([currency, entry]) => ({
    currency,
    total: roundMinorUnits(entry.total),
    completed: entry.completed,
  })).sort((a, b) => b.total - a.total);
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
      paymentCount: 0,
      completedPaymentCount: 0,
      activePlanNames: [],
      spend: [],
      firstSeen: seenAt,
      lastActive: seenAt,
    };
    map.set(email, created);
    return created;
  };

  for (const payment of mockPayments) {
    const s = summaryFor(payment.customer, payment.createdAt);
    s.paymentCount++;
    if (payment.status === "COMPLETED") s.completedPaymentCount++;
  }
  for (const sub of mockSubscribers) {
    const s = summaryFor(sub.email, sub.createdAt);
    if (sub.status === "ACTIVE") s.activePlanNames.push(sub.planName);
  }
  for (const s of map.values()) {
    s.spend = spendByCurrency(
      mockPayments.filter((p) => p.customer === s.email),
    );
  }

  return Array.from(map.values()).sort((a, b) =>
    b.firstSeen.localeCompare(a.firstSeen),
  );
}

/**
 * One page of customer summaries. From the store the join, pagination and
 * per-currency spend run in SQL; on the emulator before its seed has run, the
 * same shape is derived from the small sample dataset in memory.
 */
export async function listCustomersPage(
  page: number,
  pageSize: number,
): Promise<CustomersPage> {
  if (!(await samplesStandIn(hasSyncedTransactions))) {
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

/**
 * One customer's profile: recent payments and subscriptions, and the figures
 * that describe their whole history.
 *
 * From the store the lists are capped and the figures are SQL aggregates over
 * every stored row (lib/sync-store.ts, getCustomerRecords). On the emulator
 * before its seed has run, the sample dataset is small enough to hold, so the
 * same shape is derived from it in memory and nothing is ever truncated.
 */
export async function getCustomer(email: string): Promise<Customer | null> {
  if (!(await samplesStandIn(hasSyncedTransactions))) {
    const records = await getCustomerRecords(email);
    // No rows for this email at all — the same "no such customer" the mock
    // branch reports. firstSeen is non-null whenever a row exists.
    if (records.firstSeen === null) return null;
    return {
      email,
      payments: records.payments,
      subscriptions: records.subscribers,
      spend: records.spend,
      firstSeen: records.firstSeen,
      totals: records.totals,
    };
  }

  const subscribers = await listSubscribers();
  const customerPayments = mockPayments.filter((p) => p.customer === email);
  const customerSubs = subscribers.filter((s) => s.email === email);
  if (customerPayments.length === 0 && customerSubs.length === 0) return null;

  const allDates = [
    ...customerPayments.map((p) => p.createdAt),
    ...customerSubs.map((s) => s.createdAt),
  ];
  // The guard above means at least one payment or subscription is here, so at
  // least one date is too; no dates is the same "no such customer".
  const [firstSeen] = allDates.sort();
  if (firstSeen === undefined) return null;

  return {
    email,
    payments: customerPayments,
    subscriptions: customerSubs,
    spend: spendByCurrency(customerPayments),
    firstSeen,
    totals: {
      payments: customerPayments.length,
      completedPayments: customerPayments.filter(
        (p) => p.status === "COMPLETED",
      ).length,
      subscriptions: customerSubs.length,
      activeSubscriptions: customerSubs.filter((s) => s.status === "ACTIVE")
        .length,
    },
  };
}

// ─── Customer timeline ────────────────────────────────────────────────────────

export interface CustomerTimelineEvent {
  id: string;
  kind: "payment" | "subscription" | "webhook";
  label: string;
  detail?: string;
  timestamp: string;
  /** "orange" is PayPal Emulator's blocked/refused treatment (see components/ui/badge). */
  color: "green" | "red" | "amber" | "blue" | "orange" | "zinc";
  href?: string;
}

/** A customer's timeline, and what the webhook rows in it were read from. */
export interface CustomerTimeline {
  /** Newest first. */
  events: CustomerTimelineEvent[];
  /**
   * The stored deliveries naming the customer's ids: how many the timeline
   * read, and how many there are. `total` above `read` means the oldest were
   * cut at TIMELINE_DELIVERY_LIMIT, which the page says rather than leaving
   * the gap to read as deliveries PayPal never sent.
   */
  deliveries: { read: number; total: number };
}

/**
 * A timeline's stored deliveries, or the sample deliveries `keep` selects
 * when they stand in.
 *
 * One fallback, the one the Webhooks page has (listWebhookEventsPage): on
 * the emulator before its seed has run, the store is empty and the customer
 * or subscription itself was read from the samples, so the sample
 * deliveries stand in. Anywhere else an empty answer is genuinely empty.
 */
async function orSampleDeliveries(
  stored: { deliveries: WebhookEventSummary[]; total: number },
  keep: (delivery: WebhookEventSummary) => boolean = () => true,
): Promise<{ deliveries: WebhookEventSummary[]; total: number }> {
  if (stored.total > 0 || !(await isOffline())) return stored;
  if ((await countEvents()) > 0) return stored;
  const samples = mockWebhookEvents().filter(keep);
  return { deliveries: samples, total: samples.length };
}

/**
 * The day a sale delivery's payment billed, as a detail suffix, when it is
 * not the day the sale was delivered: an advanced cycle is delivered today
 * and dated the day it pays for. The same date the Subscriptions page's chip
 * and GET …/transactions name, read from the sales ledger (`saleTimes`,
 * recordedSaleTimes). Empty for every other delivery.
 */
function billedDetail(
  we: WebhookEventSummary,
  saleTimes: ReadonlyMap<string, string>,
): string {
  const billedAt =
    we.type === WEBHOOK_EVENTS.SALE_COMPLETED
      ? Date.parse(saleTimes.get(we.resourceId) ?? "")
      : NaN;
  if (Number.isNaN(billedAt)) return "";
  const billedDay = new Date(billedAt).toISOString().slice(0, 10);
  return billedDay !== new Date(we.timestamp).toISOString().slice(0, 10)
    ? ` · Billed ${billedDay}`
    : "";
}

/**
 * Build a unified chronological timeline for a customer from all data sources:
 * payments (with final status), subscriptions, and webhook events whose
 * resourceId matches any of the customer's payment or subscription IDs.
 *
 * Returns events newest-first so the developer sees recent activity immediately.
 */
export async function getCustomerTimeline(
  customer: Customer,
): Promise<CustomerTimeline> {
  const events: CustomerTimelineEvent[] = [];

  // Payments — one timeline entry per payment reflecting its final status.
  // APPROVED / AUTHORIZED / "pending approval" describe an Orders v2
  // lifecycle, so those labels only ever apply to an order; a reporting row
  // just restates the status Transaction Search reported (which can be
  // pending or denied — not necessarily money that moved).
  for (const payment of customer.payments) {
    const color: CustomerTimelineEvent["color"] =
      payment.status === "COMPLETED"
        ? "green"
        : payment.status === "DECLINED"
          ? "red"
          : payment.status === "REFUNDED"
            ? "amber"
            : payment.status === "VOIDED"
              ? "zinc"
              : payment.status === "APPROVED" || payment.status === "AUTHORIZED"
                ? "blue"
                : "amber";

    // Reporting rows use reporting language: status S/V/D says how the
    // transaction ended, not that it was a capture or refund event.
    const order = isOrder(payment);
    const label =
      payment.status === "COMPLETED"
        ? order
          ? "Payment captured"
          : "Transaction completed"
        : payment.status === "DECLINED"
          ? order
            ? "Payment declined"
            : "Transaction denied"
          : payment.status === "REFUNDED"
            ? order
              ? "Refund issued"
              : "Transaction reversed"
            : payment.status === "PARTIALLY_REFUNDED"
              ? "Partially refunded"
              : payment.status === "VOIDED"
                ? "Authorization voided"
                : payment.status === "APPROVED"
                  ? "Order approved: awaiting capture"
                  : payment.status === "AUTHORIZED"
                    ? "Payment authorized: awaiting capture or void"
                    : order
                      ? "Order pending approval"
                      : "Transaction pending";

    events.push({
      id: `payment-${payment.id}`,
      kind: "payment",
      label,
      // The PayPal-side id is what a developer recognises here; the row key
      // is in the href, where it belongs.
      detail: `${fmtCurrency(payment.amount, payment.currency)} · ${paypalIdFor(payment)}`,
      timestamp: payment.createdAt,
      color,
      href: `/dashboard/payments/${encodeURIComponent(payment.id)}`,
    });
  }

  // Subscriptions — one entry per subscription reflecting its current status.
  // The wording and colour come from the status table, so a subscription that
  // is APPROVED, EXPIRED or in a status this build cannot read says so
  // instead of falling through to "Subscription created".
  for (const sub of customer.subscriptions) {
    const { label, color } = SUBSCRIPTION_STATUS_PRESENTATION[sub.status];

    events.push({
      id: `sub-${sub.id}`,
      kind: "subscription",
      label,
      detail: `${sub.planName} · ${sub.price ? `${fmtCurrency(sub.price.amount, sub.price.currency)}/period` : "price unknown"} · ${sub.id}`,
      timestamp: sub.createdAt,
      color,
      href: subscriberHref(sub.id),
    });
  }

  // Webhook events — match against the customer's payment and subscription
  // IDs. Capture events reference the order via relatedOrderId, and sale
  // events reference their subscription via relatedSubscriptionId, not
  // resourceId.
  // Matched on the PAYPAL-side id: webhook resource ids are PayPal's, and a
  // reporting row's PayPal Emulator row key is not one of them.
  const orderIds = new Set(customer.payments.map(paypalIdFor));
  const subIds = new Set(customer.subscriptions.map((s) => s.id));
  const [{ deliveries, total }, saleTimes] = await Promise.all([
    // The stored deliveries that name the customer's order and subscription
    // ids (timelineDeliveries).
    timelineDeliveries([...orderIds, ...subIds]).then((stored) =>
      orSampleDeliveries(stored),
    ),
    // When each of the customer's subscription sales billed, from the sales
    // ledger: an advanced cycle is delivered today and dated the day it
    // pays for, and the timeline names both.
    recordedSaleTimes([...subIds]),
  ]);

  for (const we of deliveries) {
    const matchesOrder = paymentIdsNamedBy(we).some((id) => orderIds.has(id));
    const matchesSub = subscriptionIdsNamedBy(we).some((id) => subIds.has(id));
    if (!matchesOrder && !matchesSub) continue;

    // BLOCKED is its own outcome, never folded into "pending": PayPal Emulator refused
    // to forward it, which is neither a handler failure nor something still
    // on its way. Orange matches the BLOCKED badge in components/ui/badge.
    const color: CustomerTimelineEvent["color"] =
      we.status === "DELIVERED"
        ? "blue"
        : we.status === "FAILED"
          ? "red"
          : we.status === "BLOCKED"
            ? "orange"
            : "zinc";

    const deliveryDetail =
      we.status === "DELIVERED"
        ? `Delivered${we.attempts[0]?.latencyMs != null ? ` · ${we.attempts[0].latencyMs}ms` : ""}`
        : we.status === "FAILED"
          ? "Delivery failed"
          : we.status === "BLOCKED"
            ? "Blocked by PayPal Emulator: signature not verified, never forwarded"
            : "Not forwarded";

    events.push({
      id: `webhook-${we.id}`,
      kind: "webhook",
      label: we.type,
      detail: `${deliveryDetail}${billedDetail(we, saleTimes)}`,
      timestamp: we.timestamp,
      color,
      href: webhookEventHref(we.id),
    });
  }

  return {
    events: events.sort(
      (a, b) =>
        new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
    ),
    deliveries: { read: deliveries.length, total },
  };
}

// ─── Webhooks ────────────────────────────────────────────────────────────────

/**
 * Received webhook deliveries, from SQLite.
 *
 * Once real data is synced, the seeded sample events are dropped: sync never
 * touches received events, and their "now"-relative timestamps would dominate
 * the Activity feed and the Webhooks page, masking real deliveries.
 *
 * Mode summary:
 *   • local emulator → stored rows, or the static samples until the seed runs
 *   • PayPal sandbox → stored deliveries only, and an empty store is empty
 */
export const listWebhookEvents = cache(
  async (limit?: number): Promise<WebhookEventSummary[]> => {
    // Post-sync (and not offline), mock-seeded rows are hidden. With a limit
    // that exclusion must happen in SQL BEFORE the LIMIT — filtering after
    // would let seed rows consume limit slots and undercount real events.
    const { offline, excludeMockSeeds } = await sampleDeliveryRule();
    const stored =
      limit != null
        ? await getEventsPage({ limit, excludeMockSeeds })
        : await cachedReceivedEvents();

    // Offline: the seeded sample events ARE the data and reference the seeded
    // orders/subscribers, so show them rather than hiding them as "mock".
    if (offline) {
      return stored.length > 0
        ? stored.map(toWebhookEventSummary)
        : mockWebhookEvents().slice(0, limit);
    }

    if (excludeMockSeeds) {
      const real =
        limit != null ? stored : stored.filter((e) => !isMockEvent(e));
      return real.map(toWebhookEventSummary);
    }
    // On the sandbox target with nothing synced yet, the only events worth
    // showing are ones PayPal Emulator really received. Samples here read as this
    // PayPal account's deliveries, which is the confusion samplesStandIn
    // exists to end.
    return stored.map(toWebhookEventSummary);
  },
);

/**
 * The same list as listWebhookEvents, payloads attached — the MCP
 * list_webhook_events tool, where an agent asking for events wants to see
 * them. One extra keyed read for a bounded set, on demand: the page render
 * paths deliberately never take this route.
 */
export async function listWebhookEventsWithPayloads(
  limit: number,
): Promise<WebhookEvent[]> {
  const events = await listWebhookEvents(limit);
  const bodies = await getEventBodies(events.map((e) => e.id));
  return events.map((e) => ({
    ...e,
    payload: parseJson<Record<string, unknown>>(bodies[e.id], {}),
  }));
}

export interface WebhookEventsPage {
  /** Payload-free: the drawer fetches the one event it shows. */
  events: WebhookEventSummary[];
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
  const { offline, excludeMockSeeds } = await sampleDeliveryRule();
  const offset = (page - 1) * pageSize;

  // Post-sync (online): stored tunnel events only, seeded samples hidden
  // (sampleDeliveryRule).
  const total = await countEvents(excludeMockSeeds);
  if (total > 0) {
    const stored = await getEventsPage({
      limit: pageSize,
      offset,
      excludeMockSeeds,
    });
    return { events: stored.map(toWebhookEventSummary), total };
  }

  // Nothing stored: the emulator's samples stand in until its seed has run.
  // Anywhere else an empty store is genuinely empty.
  if (!offline) return { events: [], total: 0 };
  const fallback = mockWebhookEvents();
  return {
    events: fallback.slice(offset, offset + pageSize),
    total: fallback.length,
  };
}

/**
 * One page of the deliveries behind one count on the Health page (#353).
 * Stored rows only, never the static samples, in every mode: a health count
 * is never measured from a sample, so its evidence cannot be one either.
 */
export async function listWebhookEventsForHealth(
  filter: WebhookHealthFilter,
  page: number,
  pageSize: number,
): Promise<WebhookEventsPage> {
  const { events, total } = await getEventsForHealth(filter, {
    limit: pageSize,
    offset: (page - 1) * pageSize,
  });
  return { events: events.map(toWebhookEventSummary), total };
}

export const listWebhookEndpoints = cache(
  async (): Promise<WebhookEndpoint[]> => {
    if (await samplesStandIn(hasSyncedWebhookEndpoints)) {
      return mockWebhookEndpoints;
    }
    return getSyncedWebhookEndpoints();
  },
);

// ─── Stats ───────────────────────────────────────────────────────────────────

/**
 * The Overview's headline figures.
 *
 * Webhook health is never a sample: it is always measured from PayPal Emulator's own
 * delivery store through lib/webhook-health, so the Overview headline, the
 * Webhooks page and the Health check all report the same number over the same
 * rows.
 */
export const getDashboardStats = cache(async (): Promise<DashboardStats> => {
  const [samples, webhookEvents] = await Promise.all([
    samplesStandIn(hasSynced),
    cachedReceivedEvents(),
  ]);

  const health = webhookHealth(
    webhookEvents.map(outcomeOfStored),
    WEBHOOK_HEALTH_WINDOW,
  );
  const webhookAcceptance = {
    rate: health.rate,
    answered: health.answered,
    noAnswer: health.noAnswer,
  };

  // The emulator before its seed has run: sample money figures, but the real
  // webhook verdict. The seeded 98.2% was one of the four different answers
  // of #30. Pointed at PayPal's sandbox, the aggregates below answer over an
  // empty store, which reads as zero rather than as somebody else's revenue.
  if (samples) return { ...mockStats, webhookAcceptance };

  // Revenue aggregated in SQL, per currency — no full-table load, and no
  // cross-currency summing. Active subscription count from the subscribers
  // table — the only real source. PayPal's plans API has no per-plan
  // subscriber count (sync stores 0 there), so summing plans[].subscribers
  // would always show 0.
  const [aggregates, activeSubscriptions] = await Promise.all([
    getPaymentAggregates(),
    countActiveSubscribers(),
  ]);

  return {
    revenue: aggregates.revenue,
    completedPayments: aggregates.completedPayments,
    activeSubscriptions,
    webhookAcceptance,
  };
});

/**
 * What the money figures above actually cover — the window the Overview
 * prints instead of "all time".
 *
 * The three inputs are the ones the payment reads themselves depend on:
 *   - `hasSynced()`   — is anything in the store at all, or is the pre-sync
 *                       sample headline on screen
 *   - `getMode()`     — which database file is open, hence whether the rows
 *                       are the emulator's or a replaced Transaction Search
 *                       window (offline.db is never windowed)
 *   - `sync_days` + the transactions row of `sync_meta` — the window itself
 *     and when it was last refreshed
 *
 * Separate from getDashboardStats rather than folded into it because the two
 * pages that need the window (Overview, Sync History) need different
 * figures, and `cache()` keeps this to one read per render either way.
 */
export const getPaymentDataScope = cache(
  async (): Promise<PaymentDataScope> => {
    const [synced, mode, syncDaysRaw, meta] = await Promise.all([
      hasSynced(),
      getMode(),
      getConfig("sync_days", String(DEFAULT_SYNC_DAYS)),
      getAllSyncMeta(),
    ]);

    const days = parseSyncDays(syncDaysRaw);
    const at =
      meta.find((m) => m.dataType === "transactions")?.lastSynced ?? null;

    if (!synced) return { kind: "empty", days, at: null };
    return { kind: mode === "offline" ? "samples" : "sync", days, at };
  },
);

// ─── Account balances ────────────────────────────────────────────────────────

/**
 * How long the Overview may reuse a balances answer. PayPal's own note is
 * that "it takes a maximum of three hours for balances to appear", so a
 * figure this endpoint returns is minutes old at best — while the dashboard
 * re-renders on every webhook, every sync and every SSE nudge. A short cache
 * turns that storm back into one call a minute per API base.
 */
const BALANCE_TTL_MS = 60_000;

/** The Overview's balance card, or the reason it has nothing to show. */
export interface BalanceCard {
  balances: AccountBalance[];
  /** When PayPal last refreshed the figures, per `last_refresh_time`. */
  lastRefreshTime: string | null;
  /** Set when the call failed — the card says so instead of showing zero. */
  error: string | null;
  /** True when the emulator answered, so the card can label it. */
  offline: boolean;
}

const globalForBalances = globalThis as unknown as {
  __paypalEmulatorBalanceCache?: { key: string; at: number; card: BalanceCard };
};

/**
 * The account balances for the Overview (GET /v1/reporting/balances).
 *
 * Never throws: the Overview is the first page PayPal Emulator shows, and an account
 * whose app has no Transaction Search permission — or a sandbox that is
 * simply down — must still get a dashboard. The failure becomes the card's
 * message, which is where a 403 explains itself.
 *
 * `timeoutMs` is deliberately below the client's 15s default: this render
 * blocks on it, and a balance nobody can fetch in four seconds is not worth
 * the whole page waiting.
 */
export async function getBalanceCard(): Promise<BalanceCard> {
  // Balances are fetched per render rather than synced, so the sandbox
  // snapshot (#292) has none stored to show, and it fetches nothing. Said
  // on the card, ahead of the cache: a figure cached from before the
  // snapshot would read as part of it.
  if (sandboxSnapshotActive()) {
    return {
      balances: [],
      lastRefreshTime: null,
      error:
        `Balances are fetched live rather than synced, so the ` +
        `${SNAPSHOT_LABEL.toLowerCase()} has none to show. Click ` +
        `${LEAVE_SNAPSHOT_ACTION} to fetch them.`,
      offline: false,
    };
  }
  const [mode, apiBase] = await Promise.all([getMode(), getApiBase()]);
  const cached = globalForBalances.__paypalEmulatorBalanceCache;
  if (
    cached &&
    cached.key === apiBase &&
    Date.now() - cached.at < BALANCE_TTL_MS
  ) {
    return cached.card;
  }

  let card: BalanceCard;
  try {
    const token = await getPayPalToken();
    const answer = await fetchPayPalBalances(token, { timeoutMs: 4_000 });
    card = {
      balances: answer.balances,
      lastRefreshTime: answer.lastRefreshTime,
      error: null,
      offline: mode === "offline",
    };
  } catch (err) {
    card = {
      balances: [],
      lastRefreshTime: null,
      error: err instanceof Error ? err.message : "Balances are unavailable.",
      offline: mode === "offline",
    };
  }

  globalForBalances.__paypalEmulatorBalanceCache = {
    key: apiBase,
    at: Date.now(),
    card,
  };
  return card;
}

// ─── Payment timelines ───────────────────────────────────────────────────────

/**
 * Build a timeline for a payment from its status + matching webhook events.
 *
 * PayPal's Transaction Search API doesn't include per-event timestamps, so we
 * synthesise the key events from the final status and enrich with any webhook
 * events whose resourceId matches the order/capture ID.
 */
function buildTimeline(
  payment: PaymentRecord,
  allWebhookEvents: WebhookEventSummary[],
): PaymentTimelineEvent[] {
  const events: PaymentTimelineEvent[] = [];

  // Orders v2 rows walk a real create→approve→capture lifecycle; reporting
  // rows are Transaction Search records with only a final status and one
  // timestamp, so their entries must not invent orders-style steps (an
  // "Intent:" line above all).
  const isOrderResource = isOrder(payment);

  // 1. Creation — always present
  events.push(
    isOrderResource
      ? {
          label: "Order created",
          detail: `Intent: ${payment.intent} · ${fmtCurrency(payment.amount, payment.currency)}`,
          timestamp: payment.createdAt,
          type: "info",
        }
      : {
          label: "Transaction recorded",
          // The event code, when PayPal reported one, says WHAT the row
          // records — the honest way to describe a reporting row without
          // inventing an order step.
          detail: [
            fmtCurrency(payment.amount, payment.currency),
            payment.eventCode && `event ${payment.eventCode}`,
          ]
            .filter(Boolean)
            .join(" · "),
          timestamp: payment.createdAt,
          type: "info",
        },
  );

  // 2. Status-derived events (best approximation without per-event timestamps)
  //
  // Reporting rows get REPORTING language only: Transaction Search's status
  // (S/V/P/D) says how the transaction ended, not WHAT the event was — that
  // would take transaction_event_code, which PayPal Emulator does not persist. So a
  // successful reporting row is "completed", never "captured", and a
  // reversed one gets no invented capture step before it.
  if (!isOrderResource) {
    if (payment.status === "COMPLETED") {
      events.push({
        label: "Transaction completed",
        detail: "Reported successful by PayPal (status S)",
        timestamp: payment.createdAt,
        type: "success",
      });
    } else if (payment.status === "REFUNDED") {
      events.push({
        label: "Transaction reversed",
        detail: "Reported reversed by PayPal (status V)",
        timestamp: payment.createdAt,
        type: "error",
      });
    } else if (payment.status === "PARTIALLY_REFUNDED") {
      // Legacy rows only: an old PayPal Emulator version wrote this running total
      // itself, so the amounts are factual — but still no capture step.
      events.push({
        label: "Partially refunded",
        detail: `${fmtCurrency(payment.refundedAmount ?? 0, payment.currency)} of ${fmtCurrency(payment.amount, payment.currency)} refunded so far`,
        timestamp: payment.createdAt,
        type: "error",
      });
    } else if (payment.status === "DECLINED") {
      events.push({
        label: "Transaction denied",
        detail: "Reported denied by PayPal or merchant rules (status D)",
        timestamp: payment.createdAt,
        type: "error",
      });
    } else {
      // PENDING (and the legacy-only PENDING_SETTLEMENT) — just pending.
      events.push({
        label: "Transaction pending",
        detail: "Reported pending by PayPal (settlement or review)",
        timestamp: payment.createdAt,
        type: "info",
      });
    }
  } else if (payment.status === "COMPLETED") {
    events.push({
      label: "Payment captured",
      detail: `${fmtCurrency(payment.amount, payment.currency)} captured`,
      timestamp: payment.createdAt,
      type: "success",
    });
  } else if (payment.status === "REFUNDED") {
    events.push({
      label: "Payment captured",
      detail: `${fmtCurrency(payment.amount, payment.currency)} captured`,
      timestamp: payment.createdAt,
      type: "success",
    });
    events.push({
      label: "Refunded",
      detail: `Full refund of ${fmtCurrency(payment.amount, payment.currency)}`,
      timestamp: payment.createdAt,
      type: "error",
    });
  } else if (payment.status === "PARTIALLY_REFUNDED") {
    events.push({
      label: "Payment captured",
      detail: `${fmtCurrency(payment.amount, payment.currency)} captured`,
      timestamp: payment.createdAt,
      type: "success",
    });
    events.push({
      label: "Partially refunded",
      detail: `${fmtCurrency(payment.refundedAmount ?? 0, payment.currency)} of ${fmtCurrency(payment.amount, payment.currency)} refunded so far`,
      timestamp: payment.createdAt,
      type: "error",
    });
  } else if (payment.status === "PENDING_SETTLEMENT") {
    events.push({
      label: "Capture pending settlement",
      detail:
        "Accepted (201) but the funds have not settled (eCheck-style). Do not fulfill until PAYMENT.CAPTURE.COMPLETED arrives.",
      timestamp: payment.createdAt,
      type: "info",
    });
  } else if (payment.status === "VOIDED") {
    events.push({
      label: "Authorization voided",
      detail: "Voided before capture",
      timestamp: payment.createdAt,
      type: "error",
    });
  } else if (payment.status === "DECLINED") {
    events.push({
      label: "Payment declined",
      detail: "Declined (simulated failure)",
      timestamp: payment.createdAt,
      type: "error",
    });
  } else if (payment.status === "AUTHORIZED") {
    events.push({
      label: "Payment authorized",
      detail: "Funds reserved: capture or void the authorization",
      timestamp: payment.createdAt,
      type: "info",
    });
  } else if (payment.status === "APPROVED") {
    events.push({
      label: "Approved by buyer",
      detail: "Awaiting capture",
      timestamp: payment.createdAt,
      type: "info",
    });
  } else if (payment.status === "PENDING") {
    events.push({
      label: "Awaiting payer approval",
      timestamp: payment.createdAt,
      type: "info",
    });
  }

  // 3. Enrich with matching webhook events received via the tunnel.
  // Capture events reference the order via relatedOrderId, not resourceId.
  const related = allWebhookEvents.filter((e) =>
    paymentIdsNamedBy(e).includes(payment.id),
  );
  for (const we of related) {
    events.push({
      label: "Webhook fired",
      detail: webhookTimelineDetail(we),
      timestamp: we.timestamp,
      type: "webhook",
      href: webhookEventHref(we.id),
    });
  }

  return events.sort(
    (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
  );
}

/**
 * A delivery's detail line on the payment and subscription timelines, which
 * share one renderer (components/dashboard/event-timeline.tsx): the event's
 * own name, how its delivery ended, and the handler's latency when it
 * answered.
 */
function webhookTimelineDetail(we: WebhookEventSummary): string {
  const latency = we.attempts[0]?.latencyMs;
  return `${we.type} → ${we.status}${latency ? ` (${latency}ms)` : ""}`;
}

export interface PaymentsPage {
  payments: PaymentWithTimeline[];
  total: number;
}

/**
 * One page of payments with their timelines, newest first. Timelines are built
 * only for the page's rows — building them for the whole table is
 * O(payments × events) and used to run on every render of the Payments page.
 */
export async function listPaymentsWithTimelinePage(
  page: number,
  pageSize: number,
  filters: PaymentFilters = {},
): Promise<PaymentsPage> {
  const samples = await samplesStandIn(hasSyncedTransactions);
  const offset = (page - 1) * pageSize;

  // The emulator before its seed has run: sample payments with their
  // pre-baked sample timelines.
  if (samples) {
    const q = filters.q?.toLowerCase();
    const filtered = mockPayments.filter((p) => {
      // Matches what paymentWhere() in lib/sync-store matches, so a search
      // behaves the same before and after a sync. A PayPal transaction_id
      // needs no clause of its own here: it is alphanumeric and at most 24
      // characters (Transaction Search, transaction_info.transaction_id),
      // which slug() keeps verbatim, so every reporting row's key starts
      // with it (lib/payment-key.ts, transactionRowKey) and the `p.id`
      // clause answers a transaction_id query too (#364).
      if (
        q &&
        !p.id.toLowerCase().includes(q) &&
        !p.customer.toLowerCase().includes(q) &&
        !(p.customerName ?? "").toLowerCase().includes(q)
      ) {
        return false;
      }
      if (filters.from && p.createdAt < filters.from) return false;
      if (filters.to && p.createdAt >= `${filters.to}T23:59:59.999Z`) {
        return false;
      }
      if (filters.status && p.status !== filters.status) return false;
      if (filters.kind && p.kind !== filters.kind) return false;
      if (filters.currency && p.currency !== filters.currency) return false;
      return true;
    });
    return {
      payments: filtered.slice(offset, offset + pageSize).map((payment) => ({
        ...payment,
        timeline: mockPaymentTimelines[payment.id] ?? [],
      })),
      total: filtered.length,
    };
  }

  // From the store: real timelines from status plus the deliveries that
  // name this page's rows, looked up by id like the payment page's own
  // (#841), so the list and the detail page never disagree. The lookup
  // needs the page's ids, so only the count runs beside it.
  const [{ payments, deliveries }, total] = await Promise.all([
    getPaymentsPage(pageSize, offset, filters).then(async (rows) => ({
      payments: rows,
      deliveries: (await timelineDeliveries(rows.map((p) => p.id))).deliveries,
    })),
    countPayments(filters),
  ]);

  return {
    payments: payments.map((payment) => ({
      ...payment,
      timeline: buildTimeline(payment, deliveries),
    })),
    total,
  };
}

/**
 * The statuses and kinds the Payments page offers as filter chips: what
 * {@link listPaymentsWithTimelinePage} would list unfiltered, so a chip never
 * names a status the table cannot show, before the seed or after it.
 */
export async function listPaymentFacets(): Promise<PaymentFacets> {
  if (await samplesStandIn(hasSyncedTransactions)) {
    return paymentFacetsOf(mockPayments);
  }
  return getPaymentFacets();
}

// ─── Health checks ───────────────────────────────────────────────────────────

/**
 * Recent handler acceptance — genuinely local (reads PayPal Emulator's own event
 * store), so it applies in offline and online mode alike. Returns null only
 * when the store is empty: there is nothing at all to report on.
 *
 * The verdict comes from the shared definition in lib/webhook-health, over
 * the same window as the Overview stat, so the two can never disagree. With
 * seeded samples the only thing on file this check reports that it measured
 * nothing, and PASSES: it exists to surface handler failures, and fixtures
 * are not one. Blaming the developer's handler for sample data was the bug
 * this check had (#30).
 *
 * A forward nothing answered is not a handler failure either (#1181): it
 * warns, names the forward target's host, and links to the target, because
 * the usual cause is an app that is not running yet. Only an answer that
 * was not 2xx fails the check. The host comes from forwardTargetConfig, so
 * this check never dials the target itself.
 */
async function recentDeliveriesCheck(): Promise<HealthCheck | null> {
  const recentEvents = await getEvents().catch(() => []);
  if (recentEvents.length === 0) return null;

  const health = webhookHealth(
    recentEvents.map(outcomeOfStored),
    WEBHOOK_HEALTH_WINDOW,
  );

  const status: HealthStatus =
    health.rejected > 0
      ? "fail"
      : health.noAnswer > 0 || health.refused > 0
        ? "warn"
        : "pass";

  const refused = health.refused
    ? ` · ${health.refused} refused by PayPal Emulator (failed verification)`
    : "";
  const nothingMeasured = health.considered === 0;
  const onlyNoAnswer = health.rejected === 0 && health.noAnswer > 0;
  let detail: string;
  if (health.rejected > 0 && health.noAnswer > 0) {
    detail =
      `${health.rejected} rejected by your handler · ` +
      `${health.noAnswer} got no answer · ` +
      `${health.rate}% of answered deliveries accepted`;
  } else if (health.rejected > 0) {
    detail =
      `${health.rejected} of ${health.answered} forwarded events were ` +
      `rejected by your handler · ${health.rate}% accepted`;
  } else if (onlyNoAnswer) {
    const host = forwardTargetConfig().host ?? "your forward target";
    // Some deliveries answered (all 2xx, or this would be a rejection): say
    // so, or "nothing answered" is false and Health disagrees with the
    // Overview card over the same rows.
    detail =
      health.answered > 0
        ? `${health.noAnswer} of ${health.attempted} forwarded events got ` +
          `no answer from ${host} · your handler accepted the other ` +
          `${health.accepted}${refused}. Start your app, then retry the ` +
          "unanswered deliveries."
        : `${health.noAnswer} of ${health.attempted} forwarded events got ` +
          `no answer from ${host}${refused}. Nothing answered at the ` +
          "forward target: start your app, then retry the delivery.";
  } else if (health.attempted > 0) {
    detail = `Your handler accepted all ${health.attempted} forwarded events${refused}`;
  } else if (!nothingMeasured) {
    detail = `No forward attempts in the last ${health.considered} real deliveries${refused}`;
  } else {
    detail =
      `${NO_REAL_DELIVERIES}: the ${health.skippedSeeded} seeded sample ` +
      "events don't count. Capture an order from the Test Lab to measure " +
      "your handler.";
  }

  const needsAttention = health.rejected > 0 || health.refused > 0;
  return {
    id: "webhook-delivery",
    label: "Recent webhook deliveries",
    description:
      `Of your last ${WEBHOOK_HEALTH_WINDOW} real deliveries, how many your ` +
      "handler accepted, how many got no answer at the forward target, and " +
      "how many PayPal Emulator refused to forward. A delivery that got no " +
      "answer is counted apart, never as a rejection. Seeded sample events " +
      "are never counted.",
    status,
    detail,
    fixUrl: onlyNoAnswer
      ? FORWARD_TARGET_HREF
      : needsAttention
        ? "/dashboard/webhooks"
        : nothingMeasured
          ? "/dashboard/sandbox"
          : undefined,
    fixLabel: onlyNoAnswer
      ? "Check the forward target"
      : needsAttention
        ? "View in Webhooks"
        : nothingMeasured
          ? "Capture an order"
          : undefined,
  };
}

/**
 * The fail-closed forward policy itself — a check, not a statistic. It is the
 * one place that says out loud whether PayPal Emulator is currently relaying payloads
 * it could not authenticate.
 */
async function forwardPolicyCheck(): Promise<HealthCheck> {
  const overrideActive = getUnverifiedForwardOverride();
  const [blocked, held] = await Promise.all([
    countBlockedEvents().catch(() => 0),
    countPendingVerification().catch(() => 0),
  ]);

  // Held deliveries outrank everything else here: they are the state that
  // needs an operator, and PayPal is redelivering them meanwhile.
  if (held > 0 && !overrideActive) {
    return {
      id: "webhook-forward-policy",
      label: "Webhook deliveries awaiting verification",
      description:
        "PayPal Emulator could not reach PayPal to check these signatures, so it is " +
        "holding them rather than judging them.",
      status: "warn",
      detail:
        `${held} ${held === 1 ? "delivery is" : "deliveries are"} held. ` +
        "PayPal was asked to redeliver; you can also re-verify each one from " +
        "the Webhooks page.",
      fixUrl: "/dashboard/webhooks",
      fixLabel: "Re-verify them",
    };
  }

  if (overrideActive) {
    return {
      id: "webhook-forward-policy",
      label: "Webhook forward policy: BYPASSED",
      description:
        "By default PayPal Emulator never forwards a delivery that fails signature " +
        "verification. An environment variable is currently lifting that.",
      status: "warn",
      detail: describeOverride(overrideActive),
      fixUrl: "/docs/webhooks",
      fixLabel: "How the bypass works",
    };
  }

  return {
    id: "webhook-forward-policy",
    label: "Webhook forward policy",
    description:
      "Deliveries that fail signature verification are stored for inspection " +
      "but never forwarded to your app.",
    status: "pass",
    detail:
      blocked > 0
        ? `Fail-closed · ${blocked} stored ${blocked === 1 ? "delivery" : "deliveries"} refused so far`
        : "Fail-closed · no refused deliveries stored",
    fixUrl: blocked > 0 ? "/dashboard/webhooks" : undefined,
    fixLabel: blocked > 0 ? "Inspect them" : undefined,
  };
}

/** Forward-target configuration — local, applies in every mode. */
function forwardUrlCheck(): HealthCheck {
  const forward = forwardUrlSetting();
  return {
    id: "forward-url",
    label: "Webhook forward target",
    description:
      "The forward target tells PayPal Emulator where to forward received PayPal webhooks: your app's handler.",
    status: forward ? "pass" : "warn",
    detail: forward
      ? `Forwarding to: ${forward.url} (${forward.source === "env" ? "set by PAYPAL_EMULATOR_FORWARD_URL" : "set in Settings"})`
      : SET_FORWARD_TARGET_NEXT_STEP,
    // Lands on the Settings field that sets it, not on the tab around it.
    fixUrl: forward ? undefined : FORWARD_TARGET_HREF,
    fixLabel: forward ? undefined : SET_FORWARD_TARGET_ACTION,
  };
}

/**
 * How long Health waits for PayPal's token endpoint. The Health page and the
 * rail badge both await this check, so PayPal's 15-second client default
 * would hold both for that long on a black-holed host; the balances card and
 * the emulator probe in this file are bounded the same way.
 */
const AUTH_CHECK_TIMEOUT_MS = 5_000;

/**
 * "PayPal API authentication": a real token exchange for the active sandbox
 * app every time Health runs, through the same uncached, single-attempt
 * exchange the Test credentials button makes (lib/credential-exchange.ts
 * `exchangeCredentials`).
 *
 * It used to call `getPayPalToken()`, which answers from the process cache
 * for up to a token's lifetime, so after one success the check kept passing
 * with the network down; and it blamed the Client ID and Secret for every
 * failure, so a timeout sent a developer to re-add a working app (#1023). The
 * verdict now follows what PayPal said:
 *
 * - a token: pass;
 * - the pair refused (401 or `invalid_client`): fail, naming the app and
 *   where it is added again;
 * - no answer, or a 5xx: warn, because that is evidence about the network or
 *   PayPal, not about the credentials, with PayPal's sandbox status page;
 * - any other status instead of a token: fail, naming the status rather than
 *   the credentials.
 *
 * Never writes `lastTestOk`: recording a verdict on the profile stays
 * `testCredentials`' job, and Health runs on page loads, the rail badge, MCP
 * and the diagnostics export. For the same reason it writes no API log row
 * (see `exchangeCredentials`).
 */
async function apiAuthCheck(): Promise<HealthCheck> {
  const check = {
    id: "api-auth",
    label: "PayPal API authentication",
    description:
      "Exchanges the selected sandbox app's credentials for a new OAuth access token each time Health runs.",
  };
  const [credentials, mode, apiBase] = await Promise.all([
    resolveCredentials(),
    getMode(),
    getApiBase(),
  ]);
  if (!credentials) {
    return {
      ...check,
      status: "fail",
      detail: NO_SANDBOX_CREDENTIALS_MESSAGE,
      fixUrl: ADD_SANDBOX_APP_HREF,
      fixLabel: "Open sandbox profiles",
    };
  }

  const exchange = await exchangeCredentials({
    clientId: credentials.clientId,
    secret: credentials.secret,
    target: mode,
    record: false,
    timeoutMs: AUTH_CHECK_TIMEOUT_MS,
  });
  if (exchange.error === null) {
    return {
      ...check,
      status: "pass",
      detail: `Token exchange succeeded in ${exchange.durationMs}ms`,
    };
  }

  const app = `"${credentials.label}"`;
  const host = new URL(apiBase).host;
  const failure = exchange.apiError;
  // A refused redirect has no status either, but it names a misconfigured
  // base rather than a missing answer, so it keeps its own diagnosis below.
  const unanswered =
    failure !== null &&
    failure.status === null &&
    failure.reason !== "redirect";

  if (unanswered || exchange.status >= 500) {
    const what = unanswered
      ? `PayPal did not answer the token request on ${host}`
      : `PayPal answered the token request on ${host} with ${exchange.status}, an error on its side`;
    // Two audiences: no answer is logged with the transport's own words, as
    // the credential test logs one; a 5xx body goes under a reference.
    let reference = "";
    if (unanswered) {
      console.error(
        "%s",
        `[paypal-emulator] Health's token exchange for ${app} got no response.`,
        failure,
      );
    } else if (failure) {
      reference = ` ${logRefusal(failure, what)}`;
    }
    return {
      ...check,
      status: "warn",
      detail:
        `${what}, so PayPal Emulator could not check the credentials in ${app}. ` +
        "That is not a verdict on them: check this machine's connection " +
        `and PayPal's sandbox status, then reload this page.${reference}`,
      fixUrl: PAYPAL_SANDBOX_STATUS_URL,
      fixLabel: "PayPal sandbox status",
    };
  }

  if (pairRefused(exchange)) {
    return {
      ...check,
      status: "fail",
      detail: refusedPairMessage(credentials.label, exchange),
      fixUrl: ADD_SANDBOX_APP_HREF,
      fixLabel: "Open sandbox profiles",
    };
  }

  // Anything else PayPal said instead of a token. Not a credential verdict
  // either: the sentence names the status, and the body goes to the terminal.
  const what =
    failure?.status != null
      ? `PayPal answered the token request for ${app} with ${failure.status}`
      : null;
  return {
    ...check,
    status: "fail",
    detail:
      failure && what
        ? `${what} instead of a token, so PayPal Emulator could not confirm this ` +
          "sandbox app can authenticate. Reload this page to check again. " +
          logRefusal(failure, what)
        : (exchange.error ?? "PayPal answered without a token."),
  };
}

/**
 * Run real integration health checks against the current mode.
 * Re-runs on every page load — refresh the page to re-check.
 *
 * Offline gets its own honest set: the emulator's reachability is measured
 * for real, and no check pretends to have talked to PayPal. (Previously the
 * offline fake token made "PayPal API authentication" pass in 0ms and the
 * mode check claimed the sandbox was active.)
 */
export async function getHealthChecks(): Promise<HealthCheck[]> {
  const checks: HealthCheck[] = [];
  const credOk = hasStoredCredentials();

  if (await isOffline()) {
    // 1. Mode — why PayPal Emulator is offline
    checks.push({
      id: "environment",
      label: `${MODE_LABEL.offline} active`,
      description:
        "PayPal Emulator is answering every PayPal API call from its built-in emulator, with sample data. No dashboard call reaches PayPal.",
      status: "pass",
      // The operator's pin is reported first when it is set: it is the one
      // reason adding a sandbox profile will NOT move PayPal Emulator online, so a
      // developer who sees "no profile saved" instead would fix the wrong
      // thing and be surprised.
      detail: pinnedOfflineByEnv()
        ? OFFLINE_PIN_HINT
        : !credOk
          ? "No sandbox app saved: the emulator is the default"
          : `A sandbox app is saved but not in use. Switch with ${MODE_CONTROL_LABEL} in the sidebar, or open the sync menu and click “${SWITCH_AND_SYNC_ACTION}”.`,
    });

    // 2. Emulator reachability — a real token request to the emulator's own
    // OAuth endpoint (the one the recording proxy forwards to), timed honestly.
    let emulatorOk = false;
    let emulatorLatency = 0;
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 3_000);
      const start = Date.now();
      const res = await fetch(`${getMockBaseUrl()}/v1/oauth2/token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          // The emulator requires the Basic header a real exchange carries;
          // offline the pair itself is not checked.
          Authorization: `Basic ${Buffer.from("paypal-emulator-probe:paypal-emulator-probe").toString("base64")}`,
        },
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
      description:
        "Verifies the built-in emulator answers an OAuth token request.",
      status: emulatorOk ? "pass" : "fail",
      detail: emulatorOk
        ? `Token endpoint responded in ${emulatorLatency}ms`
        : "The emulator did not respond. Restart PayPal Emulator and reload this page.",
      fixUrl: emulatorOk ? undefined : "/dashboard/connect",
      fixLabel: emulatorOk ? undefined : "Open Connect",
    });

    // 3. Credentials — optional offline, so absence passes. The emulator
    // authenticates nothing, and the sidebar already treats "no sandbox app"
    // as a supported state; a warning here told a developer on the path the
    // wizard recommends that something was wrong (#1018). The detail still
    // says where to add one. On the sandbox target the same absence fails.
    checks.push({
      id: "credentials",
      label: credOk
        ? "Sandbox app saved (not in use by the emulator)"
        : "No sandbox app (not needed by the emulator)",
      description:
        "Normal emulator work needs no PayPal account. A saved sandbox app only authenticates once the API target is PayPal's sandbox, though SAVING one does verify it with PayPal, in either mode.",
      status: "pass",
      // Under the pin neither of those controls will move: `switchToSandbox`
      // refuses and the sync menu offers "Reload samples". Name the variable
      // instead of a click that cannot work.
      detail: !credOk
        ? NO_SANDBOX_CREDENTIALS_MESSAGE
        : pinnedOfflineByEnv()
          ? OFFLINE_PIN_HINT
          : `Switch with ${MODE_CONTROL_LABEL} in the sidebar, or open the sync menu and click “${SWITCH_AND_SYNC_ACTION}”, to start using it.`,
    });

    // 4–6. Local checks shared with online mode
    const deliveries = await recentDeliveriesCheck();
    if (deliveries) checks.push(deliveries);
    checks.push(forwardUrlCheck());
    checks.push(await forwardPolicyCheck());

    return checks;
  }

  // 1. Credentials
  checks.push({
    id: "credentials",
    label: "Sandbox profile configured",
    description:
      "A saved sandbox profile supplies the client id and secret PayPal Emulator exchanges for a token.",
    status: credOk ? "pass" : "fail",
    detail: credOk
      ? "Active sandbox profile detected · Environment: sandbox"
      : NO_SANDBOX_CREDENTIALS_MESSAGE,
    fixUrl: credOk ? undefined : "/dashboard/settings",
    fixLabel: credOk ? undefined : "Open Settings",
  });

  // 2. Environment. The sandbox snapshot (#292) is the sandbox's own file,
  // read with no network, so it says which of the two it is, and the token
  // check below is not run at all: the snapshot makes no PayPal calls, so the
  // exchange is not made rather than made, refused by the snapshot's own
  // fence and reported as if it said something about the credentials.
  const snapshot = sandboxSnapshotActive();
  checks.push(
    snapshot
      ? {
          id: "environment",
          label: `${SNAPSHOT_LABEL} active`,
          description:
            "PayPal Emulator is showing this sandbox app's last-synced data and makes no PayPal calls, so the checks that need PayPal are not run.",
          status: "pass",
          detail: `Click ${LEAVE_SNAPSHOT_ACTION} to check the PayPal API again.`,
        }
      : {
          id: "environment",
          label: "Sandbox environment active",
          description:
            "Confirms you are running against the sandbox API: safe for development.",
          status: "pass",
          detail: "PayPal sandbox · Safe for development",
        },
  );

  if (!credOk) return checks; // nothing else can be verified without a profile

  // 3. OAuth token / API reachability: a real exchange on every run, never
  // the cached token (see apiAuthCheck).
  if (!snapshot) checks.push(await apiAuthCheck());

  // 4. Webhook endpoints (requires prior sync)
  const hasEndpoints = await hasSyncedWebhookEndpoints().catch(() => false);

  if (hasEndpoints) {
    const endpoints = await getSyncedWebhookEndpoints().catch(() => []);
    const allEvents = endpoints.flatMap((ep) => ep.events);
    const criticalEvents: string[] = [
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      WEBHOOK_EVENTS.CAPTURE_DENIED,
    ];
    // `*` is a real subscription value, not a name to match literally: an
    // endpoint carrying it receives every type. A literal membership test
    // reported such an endpoint as missing the events it was receiving.
    const missing = missingEventTypes(allEvents, criticalEvents);
    const catchAll = allEvents.includes(EVENT_CATCH_ALL);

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
        missing.length > 0
          ? `Missing on registered endpoints: ${missing.join(", ")}`
          : catchAll
            ? `An endpoint subscribes to every event type (${EVENT_CATCH_ALL})`
            : "All critical event types are subscribed",
      fixUrl:
        missing.length > 0
          ? "https://developer.paypal.com/api/rest/webhooks/event-names/"
          : undefined,
      fixLabel: missing.length > 0 ? "View all event names" : undefined,
    });
  } else {
    // In the snapshot, Sync is refused, so the way to these endpoints is
    // leaving first; the same two-step sentence as `emptySyncedDataHint`.
    checks.push({
      id: "webhook-endpoints",
      label: "Webhook endpoints (not synced)",
      description:
        "Sync your PayPal data to verify registered webhook endpoints.",
      status: "warn",
      detail: snapshot
        ? `Click ${LEAVE_SNAPSHOT_ACTION}, then ${SYNC_SANDBOX_ACTION} to check your registered endpoints.`
        : "Click Sync in the header to check your registered endpoints.",
    });
  }

  // 5. Recent webhook delivery success rate (from tunnel proxy events)
  const deliveries = await recentDeliveriesCheck();
  if (deliveries) checks.push(deliveries);

  // 6. Forward URL
  checks.push(forwardUrlCheck());

  // 7. Fail-closed forward policy
  checks.push(await forwardPolicyCheck());

  return checks;
}
