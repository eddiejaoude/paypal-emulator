/**
 * Offline seed — loads PayPal Emulator's sample dataset into SQLite so the whole product
 * works with zero credentials.
 *
 * In offline mode the dashboard reads from the same synced_* tables it uses for
 * real data, and the emulator writes new orders/subscribers into those tables.
 * That means a developer cloning the repo sees a fully populated dashboard and
 * can immediately build against the emulator, watching their own activity land
 * next to the seeded sample data.
 *
 * Re-runs automatically whenever the payments table is empty (e.g. after a
 * data reset), so offline mode is always self-healing, unless the developer
 * asked for an empty store with a `seed=none` reset (setOfflineSeedDeclined).
 * Re-seeding refreshes the SAMPLE rows only — received webhook events and
 * genuinely-recorded API requests survive it.
 *
 * A store that is NOT empty gets the cheaper treatment: the sample rows are
 * re-based onto "now" if they have gone stale (lib/sample-freshness.ts), so a
 * week-old offline.db stops presenting its showcase as week-old history
 * without discarding anything the developer built next to it.
 */

import {
  mockPayments,
  mockPlans,
  mockProducts,
  mockSubscribers,
  mockWebhookEndpoints,
} from "@/lib/mock";
import {
  replacePayments,
  replacePlans,
  replaceProducts,
  replaceWebhookEndpoints,
  upsertSubscribers,
  setSyncMeta,
  setDataSource,
  hasAnyPayments,
  addSyncRun,
  mintSyncRunId,
} from "@/lib/sync-store";
import type { SyncTrigger } from "@/lib/sync-data-types";
import { PAYMENT_SOURCES } from "@/types";
import { addEvents, clearSampleEvents } from "@/lib/webhook-store";
import { addApiLogs, clearSampleApiLogs } from "@/lib/api-log-store";
import { clearDisputes, insertDispute } from "@/lib/dispute-store";
import { clearInvoices, insertInvoice } from "@/lib/invoice-store";
import { clearPayouts, insertPayoutBatch } from "@/lib/payout-store";
import { refreshSampleTimestamps } from "@/lib/sample-freshness";
import { markActivitySeen } from "@/lib/activity-store";
import {
  SAMPLE_CAPTURES,
  SAMPLE_DISPUTES,
  SAMPLE_EMAILS,
  SAMPLE_INVOICES,
  SAMPLE_INVOICE_NUMBERS,
  SAMPLE_INVOICE_PAYMENTS,
  SAMPLE_NAMES,
  SAMPLE_ORDERS,
  SAMPLE_PAYOUT_BATCHES,
  SAMPLE_PAYOUT_ITEMS,
  SAMPLE_PAYOUT_SENDER_BATCH_IDS,
  SAMPLE_PAYOUT_SENDER_ITEM_IDS,
  SAMPLE_PAYOUT_TRANSACTIONS,
} from "@/lib/sample-ids";
import { sampleReceivedEvents } from "@/lib/sample-events";
import { buildSampleApiLogs } from "@/lib/sample-requests";
import { eventBus, REFRESH_UI } from "@/lib/event-bus";
import { isOffline } from "@/lib/env";
import { snapshotRefusal } from "@/lib/mode-copy";
import { firstRunUnanswered, sandboxSnapshotActive } from "@/lib/state-store";
import { nowIso } from "@/lib/now";
import { getDb, OFFLINE_SEED_DECLINED_KEY } from "@/lib/db";

// ─── Seeding ─────────────────────────────────────────────────────────────────

/**
 * Populate every table with the sample dataset and mark each data type as
 * synced so the dashboard reads from the tables (not the static fallback),
 * letting emulator-created records appear alongside the samples.
 *
 * `trigger` is recorded on the run: a "Reload samples" click is `manual`,
 * the self-heal of an empty store (ensureOfflineSeed) is `auto`.
 *
 * Its callers gate it on the mode, and the sandbox snapshot (#292) is gated
 * here as well, because there the current database is the sandbox app's own
 * file: sample rows mixed into webhook-only subscriber rows could never be
 * told apart again (PayPal has no list-subscribers API). A refusal at the
 * one writer holds whichever caller forgets.
 */
export async function seedOfflineData(trigger: SyncTrigger): Promise<void> {
  if (sandboxSnapshotActive()) {
    throw new Error(snapshotRefusal("Loading sample data"));
  }
  // Loading the samples is the developer's answer to "keep it empty": a
  // "Reload samples" click or a plain reset both end that choice.
  await setOfflineSeedDeclined(false);
  const startedAt = nowIso();

  // "Reload samples" genuinely means everything, orders the developer
  // created included, so this call owns every source. The clear is INSIDE
  // replacePayments rather than a step before it: that function upserts the
  // sample rows it keeps, which leaves their `first_seen_at` alone, and
  // clearing the table first would stamp all 21 sample rows as ingested now
  // and have the Activity badge announce them as new on every reseed.
  await replacePayments(mockPayments, "emulator", PAYMENT_SOURCES);
  await setSyncMeta("transactions", mockPayments.length);

  // The catalog before the plans that bill for it, the order a real
  // integration has to use: the emulator's plan create validates product_id
  // against this table, so a seed that wrote the plans first would be
  // describing a catalog it had not built yet.
  await replaceProducts(mockProducts);

  await replacePlans(mockPlans);
  await setSyncMeta("plans", mockPlans.length);

  await replaceWebhookEndpoints(mockWebhookEndpoints);
  await setSyncMeta("webhook_endpoints", mockWebhookEndpoints.length);

  await upsertSubscribers(mockSubscribers);

  // Only the previous SAMPLES are cleared — deliveries PayPal Emulator actually
  // received stay. This runs on every offline "Reload samples", and the event
  // feed is the record of what arrived: wiping it would throw away tunnel and
  // poll deliveries PayPal can never re-send, the fixtures developers pull
  // from them, and the handler-coverage evidence built on them.
  await clearSampleEvents();
  const sampleEvents = sampleReceivedEvents();
  await addEvents(sampleEvents);
  await setSyncMeta("webhook_events", sampleEvents.length);

  // Sample recorded requests, so the API Requests page (and its inline
  // error explainer) demonstrates itself. Only the previous SAMPLES are
  // cleared first — requests the developer's app genuinely recorded stay.
  await clearSampleApiLogs();
  await addApiLogs(buildSampleApiLogs());

  // Sample disputes: one awaiting a response against the captured sample
  // order, and one resolved in the buyer's favour — which is WHY the seeded
  // parkRefunded order shows as REFUNDED.
  await clearDisputes();
  const dayMs = 86_400_000;
  await insertDispute({
    id: SAMPLE_DISPUTES.needsResponse,
    transactionId: SAMPLE_CAPTURES.chenCaptured,
    orderId: SAMPLE_ORDERS.chenCaptured,
    reason: "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
    status: "WAITING_FOR_SELLER_RESPONSE",
    lifeCycleStage: "INQUIRY",
    amount: 149.99,
    currency: "USD",
    customer: SAMPLE_EMAILS.chen,
    createdAt: new Date(Date.now() - dayMs).toISOString(),
    updatedAt: new Date(Date.now() - dayMs).toISOString(),
  });
  await insertDispute({
    id: SAMPLE_DISPUTES.buyerWon,
    transactionId: SAMPLE_CAPTURES.parkRefunded,
    orderId: SAMPLE_ORDERS.parkRefunded,
    reason: "MERCHANDISE_OR_SERVICE_NOT_AS_DESCRIBED",
    status: "RESOLVED",
    lifeCycleStage: "CHARGEBACK",
    outcome: "RESOLVED_BUYER_FAVOUR",
    amount: 89.0,
    currency: "USD",
    customer: SAMPLE_EMAILS.park,
    createdAt: new Date(Date.now() - 6 * dayMs).toISOString(),
    updatedAt: new Date(Date.now() - 5 * dayMs).toISOString(),
  });
  // A dispute the seller won — the payment stays captured, so all three
  // resolution chips (needs response / buyer won / seller won) are visible.
  await insertDispute({
    id: SAMPLE_DISPUTES.sellerWon,
    transactionId: SAMPLE_CAPTURES.bianchiCaptured,
    orderId: SAMPLE_ORDERS.bianchiCaptured,
    reason: "INCORRECT_AMOUNT",
    status: "RESOLVED",
    lifeCycleStage: "CHARGEBACK",
    outcome: "RESOLVED_SELLER_FAVOUR",
    amount: 59.0,
    currency: "USD",
    customer: SAMPLE_EMAILS.bianchi,
    createdAt: new Date(Date.now() - 4 * dayMs).toISOString(),
    updatedAt: new Date(Date.now() - 3 * dayMs).toISOString(),
  });

  // Sample invoices: one per status the Invoices page can show, so the live
  // actions (send a draft, record a payment, cancel a sent invoice) are all
  // one click from a fresh install.
  await clearInvoices();
  await seedSampleInvoices(dayMs);

  // Sample payout batches: one per batch status, including a SUCCESS batch
  // holding an UNCLAIMED item — the one item state that has an action on it.
  await clearPayouts();
  await seedSamplePayouts(dayMs);

  await addSyncRun({
    id: mintSyncRunId("seed"),
    startedAt,
    finishedAt: nowIso(),
    success: true,
    error: null,
    counts: {
      transactions: mockPayments.length,
      plans: mockPlans.length,
      webhook_endpoints: mockWebhookEndpoints.length,
      webhook_events: sampleReceivedEvents().length,
    },
    kind: "mock_load",
    trigger,
  }).catch(() => undefined);

  // Mark the store as holding sample data. Without this, a developer who
  // played offline and then added credentials would see the seeded rows
  // presented as freshly-synced real data (seeding stamps sync_meta), and the
  // first real sync couldn't tell it needs to purge the sample subscribers
  // and events. "mock" keeps PayPal Emulator in offline mode — with the explicit
  // "Sync real data" CTA — until the developer pulls their live data.
  //
  // NOT while the first-run question is still open, though. On a fresh clone
  // this write is indistinguishable from the developer answering it: the
  // Overview's balance card fetches the emulator, the emulator seeds on its
  // first request, and App Router renders that page in parallel with the
  // layout that is redirecting it to the wizard — so the very request that
  // sent a new developer to /setup recorded "offline, sample data" for them,
  // and a reload walked straight past the gate. Skipping it costs nothing:
  // with zero stored profiles and nothing pinned, `envForDataSource(null)`
  // already resolves to offline, so the rows are served from offline.db
  // either way, and the provenance concern above only bites once a profile
  // exists — by which point a data source has been chosen.
  if (!firstRunUnanswered()) await setDataSource("mock");

  // The sample dataset is not news. Every row above was just written, so its
  // ingest time is now and the Activity badge would open a fresh install
  // reading "12 new" — about data that shipped with the install, and that a
  // "Reload samples" click deliberately rewrote (#146). A real sync is the
  // opposite case and is left to count: those rows are genuinely new.
  await markActivitySeen();

  eventBus.emit(REFRESH_UI);
}

/** A date with no time, `days` ago — the form every invoice date takes. */
function dateDaysAgo(days: number, dayMs: number): string {
  return new Date(Date.now() - days * dayMs).toISOString().slice(0, 10);
}

/**
 * The five sample invoices — one per status, told as one merchant's week:
 * a draft still being written, an invoice sent and waiting, one a client paid
 * a deposit against, one settled in full, and one withdrawn after sending.
 *
 * Their recipients are sample buyers who already own payments, so the
 * Customers page groups an invoice under the same person as their orders.
 */
async function seedSampleInvoices(dayMs: number): Promise<void> {
  const at = (days: number) =>
    new Date(Date.now() - days * dayMs).toISOString();

  await insertInvoice({
    id: SAMPLE_INVOICES.draft,
    number: SAMPLE_INVOICE_NUMBERS.draft,
    status: "DRAFT",
    currency: "USD",
    recipient: SAMPLE_EMAILS.acme,
    recipientName: SAMPLE_NAMES.acme,
    items: [
      { name: "Platform integration: March", quantity: 12, unitAmount: 150 },
    ],
    amount: 1800,
    paidAmount: 0,
    payments: [],
    note: "Hours logged against the March sprint.",
    invoiceDate: dateDaysAgo(1, dayMs),
    dueDate: dateDaysAgo(-29, dayMs),
    createdAt: at(1),
    updatedAt: at(1),
  });

  await insertInvoice({
    id: SAMPLE_INVOICES.sent,
    number: SAMPLE_INVOICE_NUMBERS.sent,
    status: "SENT",
    currency: "USD",
    recipient: SAMPLE_EMAILS.chen,
    items: [{ name: "Annual support plan", quantity: 1, unitAmount: 480 }],
    amount: 480,
    paidAmount: 0,
    payments: [],
    invoiceDate: dateDaysAgo(4, dayMs),
    dueDate: dateDaysAgo(-26, dayMs),
    createdAt: at(4),
    updatedAt: at(4),
  });

  await insertInvoice({
    id: SAMPLE_INVOICES.partiallyPaid,
    number: SAMPLE_INVOICE_NUMBERS.partiallyPaid,
    status: "PARTIALLY_PAID",
    currency: "EUR",
    recipient: SAMPLE_EMAILS.bianchi,
    items: [{ name: "Website redesign", quantity: 1, unitAmount: 2400 }],
    amount: 2400,
    paidAmount: 800,
    payments: [
      {
        id: SAMPLE_INVOICE_PAYMENTS.deposit,
        type: "EXTERNAL",
        method: "BANK_TRANSFER",
        amount: 800,
        date: dateDaysAgo(5, dayMs),
        note: "Deposit, paid on signature.",
      },
    ],
    invoiceDate: dateDaysAgo(9, dayMs),
    dueDate: dateDaysAgo(-21, dayMs),
    createdAt: at(9),
    updatedAt: at(5),
  });

  await insertInvoice({
    id: SAMPLE_INVOICES.paid,
    number: SAMPLE_INVOICE_NUMBERS.paid,
    status: "PAID",
    currency: "USD",
    recipient: SAMPLE_EMAILS.kozlov,
    items: [{ name: "Onboarding workshop", quantity: 2, unitAmount: 325 }],
    amount: 650,
    paidAmount: 650,
    payments: [
      {
        id: SAMPLE_INVOICE_PAYMENTS.settled,
        type: "PAYPAL",
        method: "PAYPAL",
        amount: 650,
        date: dateDaysAgo(11, dayMs),
      },
    ],
    invoiceDate: dateDaysAgo(14, dayMs),
    dueDate: dateDaysAgo(-16, dayMs),
    createdAt: at(14),
    updatedAt: at(11),
  });

  await insertInvoice({
    id: SAMPLE_INVOICES.cancelled,
    number: SAMPLE_INVOICE_NUMBERS.cancelled,
    status: "CANCELLED",
    currency: "USD",
    recipient: SAMPLE_EMAILS.wright,
    items: [{ name: "Discovery call", quantity: 1, unitAmount: 120 }],
    amount: 120,
    paidAmount: 0,
    payments: [],
    note: `Withdrawn: the engagement was scoped into ${SAMPLE_INVOICE_NUMBERS.draft} instead.`,
    invoiceDate: dateDaysAgo(18, dayMs),
    dueDate: dateDaysAgo(-12, dayMs),
    createdAt: at(18),
    updatedAt: at(17),
  });
}

/**
 * The four sample payout batches — one per batch status, so the Payouts page
 * shows the whole lifecycle at once and both time-travel buttons (process a
 * PENDING batch, complete a PROCESSING one) have something to act on.
 *
 * The SUCCESS batch deliberately holds one succeeded item and one UNCLAIMED
 * one: PayPal's own note on the SUCCESS status is "check the status of each
 * item for any holds or unclaimed transactions", and the unclaimed item is
 * the only item state with an action of its own (cancel → RETURNED).
 */
async function seedSamplePayouts(dayMs: number): Promise<void> {
  const at = (days: number) =>
    new Date(Date.now() - days * dayMs).toISOString();

  await insertPayoutBatch({
    id: SAMPLE_PAYOUT_BATCHES.pending,
    status: "PENDING",
    senderBatchId: SAMPLE_PAYOUT_SENDER_BATCH_IDS.pending,
    emailSubject: "You have money from Acme Marketplace",
    amount: 240,
    currency: "USD",
    fees: 0,
    items: [
      {
        id: SAMPLE_PAYOUT_ITEMS.pendingFirst,
        batchId: SAMPLE_PAYOUT_BATCHES.pending,
        status: "PENDING",
        amount: 240,
        currency: "USD",
        receiver: SAMPLE_EMAILS.wu,
        recipientType: "EMAIL",
        senderItemId: SAMPLE_PAYOUT_SENDER_ITEM_IDS.pendingFirst,
        note: "March creator payout",
        createdAt: at(0.2),
        updatedAt: at(0.2),
      },
    ],
    createdAt: at(0.2),
    updatedAt: at(0.2),
  });

  await insertPayoutBatch({
    id: SAMPLE_PAYOUT_BATCHES.processing,
    status: "PROCESSING",
    senderBatchId: SAMPLE_PAYOUT_SENDER_BATCH_IDS.processing,
    amount: 75.5,
    currency: "USD",
    fees: 1.51,
    items: [
      {
        id: SAMPLE_PAYOUT_ITEMS.processingFirst,
        batchId: SAMPLE_PAYOUT_BATCHES.processing,
        status: "PENDING",
        amount: 75.5,
        currency: "USD",
        receiver: SAMPLE_EMAILS.noor,
        recipientType: "EMAIL",
        senderItemId: SAMPLE_PAYOUT_SENDER_ITEM_IDS.processingFirst,
        createdAt: at(1),
        updatedAt: at(1),
      },
    ],
    createdAt: at(1),
    updatedAt: at(1),
  });

  await insertPayoutBatch({
    id: SAMPLE_PAYOUT_BATCHES.success,
    status: "SUCCESS",
    senderBatchId: SAMPLE_PAYOUT_SENDER_BATCH_IDS.success,
    emailSubject: "Your February earnings",
    amount: 430.49,
    currency: "USD",
    fees: 8.61,
    items: [
      {
        id: SAMPLE_PAYOUT_ITEMS.succeeded,
        batchId: SAMPLE_PAYOUT_BATCHES.success,
        status: "SUCCESS",
        amount: 380,
        currency: "USD",
        receiver: SAMPLE_EMAILS.fischer,
        recipientType: "EMAIL",
        senderItemId: SAMPLE_PAYOUT_SENDER_ITEM_IDS.succeeded,
        transactionId: SAMPLE_PAYOUT_TRANSACTIONS.succeeded,
        createdAt: at(6),
        updatedAt: at(6),
      },
      {
        // .49 — the magic amount that leaves a payout item UNCLAIMED, so the
        // row demonstrates the rule the docs teach.
        id: SAMPLE_PAYOUT_ITEMS.unclaimed,
        batchId: SAMPLE_PAYOUT_BATCHES.success,
        status: "UNCLAIMED",
        amount: 50.49,
        currency: "USD",
        receiver: SAMPLE_EMAILS.hassan,
        recipientType: "EMAIL",
        senderItemId: SAMPLE_PAYOUT_SENDER_ITEM_IDS.unclaimed,
        errorName: "RECEIVER_UNREGISTERED",
        createdAt: at(6),
        updatedAt: at(6),
      },
    ],
    createdAt: at(6),
    updatedAt: at(6),
    completedAt: at(6),
  });

  await insertPayoutBatch({
    id: SAMPLE_PAYOUT_BATCHES.denied,
    status: "DENIED",
    senderBatchId: SAMPLE_PAYOUT_SENDER_BATCH_IDS.denied,
    // .19 — the magic amount PayPal's preliminary checks refuse outright, so
    // nothing in this batch ever processed and its fee stayed zero.
    amount: 90.19,
    currency: "USD",
    fees: 0,
    items: [
      {
        id: SAMPLE_PAYOUT_ITEMS.denied,
        batchId: SAMPLE_PAYOUT_BATCHES.denied,
        status: "PENDING",
        amount: 90.19,
        currency: "USD",
        receiver: SAMPLE_EMAILS.obi,
        recipientType: "EMAIL",
        senderItemId: SAMPLE_PAYOUT_SENDER_ITEM_IDS.denied,
        createdAt: at(8),
        updatedAt: at(8),
      },
    ],
    createdAt: at(8),
    updatedAt: at(8),
    completedAt: at(8),
  });
}

/**
 * The freshness re-base runs ONCE per process, memoized like the database
 * open itself (lib/db.ts): samples can only go stale while PayPal Emulator is DOWN, so
 * re-probing on every emulator request would pay a query for an answer that
 * cannot change while the process lives.
 */
let sampleFreshness: Promise<void> | null = null;

/**
 * Seed the sample dataset if we're offline and the store is empty — and if it
 * is NOT empty, re-base the sample rows a previous boot left behind onto
 * "now" (#104). Cheap to call on every dashboard load and on the first
 * emulator request.
 *
 * Whoever needs the rows must AWAIT this before reading them, and a caller in
 * a sibling render segment does not count: instrumentation.ts calls it at
 * boot and resetAllData right after emptying the store, precisely because
 * `app/dashboard/layout.tsx` calling it cannot order the page it wraps (#274).
 */
export async function ensureOfflineSeed(): Promise<void> {
  if (!(await isOffline())) return;
  // Emptiness probe, not a table load — this runs on every emulator request.
  if (!(await hasAnyPayments().catch(() => true))) {
    // Empty on purpose (`seed=none` on the reset): the developer asked for
    // nothing, so this request, the next render and the next boot all leave
    // it that way.
    if (await offlineSeedDeclined()) return;
    await seedOfflineData("auto");
    // Rows written seconds ago; nothing to re-base, now or later this process.
    sampleFreshness ??= Promise.resolve();
    return;
  }
  sampleFreshness ??= refreshStaleSamples();
  await sampleFreshness;
}

/**
 * Record, or forget, that the developer asked for an empty offline store
 * (`seed=none` on `POST /api/paypal-emulator/reset` or MCP `reset_data`).
 * Writes the current database, so only call it offline; the reset action is
 * the one caller that sets it, and `seedOfflineData()` clears it.
 */
export async function setOfflineSeedDeclined(declined: boolean): Promise<void> {
  const db = await getDb();
  await db.execute(
    declined
      ? {
          sql: `INSERT INTO paypal_emulator_config (key, value) VALUES (?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          args: [OFFLINE_SEED_DECLINED_KEY, nowIso()],
        }
      : {
          sql: `DELETE FROM paypal_emulator_config WHERE key = ?`,
          args: [OFFLINE_SEED_DECLINED_KEY],
        },
  );
}

/** Whether {@link setOfflineSeedDeclined} is in force for the current file. */
export async function offlineSeedDeclined(): Promise<boolean> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT 1 FROM paypal_emulator_config WHERE key = ? LIMIT 1`,
    args: [OFFLINE_SEED_DECLINED_KEY],
  });
  return result.rows.length > 0;
}

/**
 * Re-date the seeded samples if they have gone stale, before the caller reads
 * them — so the first render of the process already shows the shifted rows
 * and no UI refresh has to be broadcast for them.
 *
 * A failure here is swallowed for the same reason the sync-run record above
 * is: this is presentation bookkeeping over data that is already usable, and
 * a dashboard that refuses to load because it could not re-date a fixture
 * would be the worse bug.
 */
async function refreshStaleSamples(): Promise<void> {
  await refreshSampleTimestamps().catch(() => 0);
}
