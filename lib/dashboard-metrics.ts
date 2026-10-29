/**
 * One definition per dashboard number, and the wording that says it out loud.
 *
 * The bug this module exists to stop (#4) is a label that disagrees with the
 * query behind it. Two examples that were on screen:
 *   - "Gross Revenue … Captured payments, all time" over `synced_transactions`,
 *     a table every sync REPLACES with a rolling `sync_days` window. Narrow the
 *     window and the "all time" figure shrinks.
 *   - "Total syncs … All time" over `getSyncRuns(100)` — the newest hundred
 *     rows, counted client-side.
 *
 * So every label here is DERIVED from the same inputs the query uses: the
 * window from `sync_days`, the timestamp from `sync_meta`, the counts from
 * SQL over the whole table. A label cannot drift from its figure the way two
 * hand-written strings do.
 *
 * The functions are pure and take `now`, so the strings on screen are exactly
 * the strings the unit tests assert.
 */

import { MAX_TRANSACTION_SEARCH_DAYS } from "@/lib/paypal-api";
import { WEBHOOK_HEALTH_WINDOW } from "@/lib/webhook-health";
import { fmtCurrency, fmtRelativeTime } from "@/lib/format";
import type { CurrencyBreakdown } from "@/types";

/** The window PayPal Emulator syncs when `sync_days` has never been set. */
export const DEFAULT_SYNC_DAYS = 7;

/**
 * The window a stored `sync_days` value actually produces, in days.
 *
 * Clamped to MAX_TRANSACTION_SEARCH_DAYS because that is what
 * fetchPayPalTransactions clamps to: a config value of 90 (an older build
 * allowed one) fetches 31 days, so a label reading "Last 90 days" would be
 * the same class of lie this module exists to prevent. Junk, zero and
 * negative values fall back to the default the sync itself uses.
 */
export function parseSyncDays(raw: string | number | null | undefined): number {
  const n =
    typeof raw === "number" ? Math.floor(raw) : Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_SYNC_DAYS;
  return Math.min(n, MAX_TRANSACTION_SEARCH_DAYS);
}

/**
 * What the payment figures on screen actually cover.
 *
 * `kind` is decided by the database file being read, not by a flag: offline
 * mode reads offline.db, whose payment rows are the seeded samples plus
 * anything the emulator created — never a Transaction Search window. Sandbox
 * reads a table a sync replaced with `days` days of reporting rows.
 *
 * `days` is carried in every case: in offline mode it is still the window the
 * NEXT real sync will fetch, which is what the disclosure promises.
 */
export interface PaymentDataScope {
  /** "empty" — nothing synced or seeded yet, so the sample headline shows. */
  kind: "empty" | "samples" | "sync";
  /** The configured sync window in days (already clamped). */
  days: number;
  /** `sync_meta.last_synced` for transactions, or null if never. */
  at: string | null;
}

/** "last 7 days" — the window phrase every surface shares. */
export function windowPhrase(days: number): string {
  return `last ${days} ${days === 1 ? "day" : "days"}`;
}

/**
 * The one-line scope a money card carries instead of "all time":
 *   "Last 7 days · synced 2h ago" | "Sample data · loaded 5m ago"
 */
export function paymentScopeLabel(
  scope: PaymentDataScope,
  now: number = Date.now(),
): string {
  if (scope.kind === "empty") return "No payment data yet";
  const age = fmtRelativeTime(scope.at, now).toLowerCase();
  if (scope.kind === "samples") {
    return scope.at ? `Sample data · loaded ${age}` : "Sample data";
  }
  return scope.at
    ? `Last ${scope.days} days · synced ${age}`
    : `Last ${scope.days} days · not synced yet`;
}

/**
 * The sentence under "How these are calculated" that names the window in
 * full. Every branch states the configured window, including offline mode,
 * where it is the window a real sync would fetch — that is the only place the
 * number is actionable before a sync exists.
 */
export function paymentScopeDetail(scope: PaymentDataScope): string {
  const phrase = windowPhrase(scope.days);
  if (scope.kind === "sync") {
    return (
      `Covers PayPal Transaction Search rows from the ${phrase}. Every sync ` +
      `replaces the table, so rows outside the window are dropped: this is ` +
      `not an all-time total. Change the window in Settings → Sync window.`
    );
  }
  if (scope.kind === "samples") {
    return (
      `These are offline mode's seeded sample rows plus anything the emulator ` +
      `created, not a date window. A real sync fetches the ${phrase} and ` +
      `replaces them. Change the window in Settings → Sync window.`
    );
  }
  return (
    `Nothing has been synced or seeded yet, so these are sample figures. A ` +
    `sync fetches the ${phrase} of PayPal Transaction Search rows. Change ` +
    `the window in Settings → Sync window.`
  );
}

/**
 * What each Overview figure counts, in the words its info button shows. Kept
 * next to the labels so a definition and the wording that summarises it
 * cannot be changed apart.
 *
 * Every money definition also says where the payments PayPal Emulator has seen but
 * PayPal has not reported go, because #323 made those rows listed but
 * uncounted (getPaymentAggregates sums LEDGER_PAYMENT_SOURCES only): a
 * captured payment on the Payments page over a zero on the Overview is
 * correct, and indistinguishable from a bug unless the figure says so.
 */
export const METRIC_DEFINITIONS = {
  grossRevenue:
    "Gross revenue: every payment successfully captured, including ones " +
    "refunded later. One figure per currency. Different currencies are " +
    "never added together. Payments PayPal Emulator observed before PayPal reported " +
    "them are listed on the Payments page and are not added into this total.",
  refunds:
    "Refunds: captures PayPal reports as reversed, plus the refunded portion " +
    "of partially-refunded ones. The reversal's own negative row is not " +
    "counted again. A payment PayPal Emulator observed before PayPal reported it has " +
    "no reported refund, so it is listed on the Payments page and counts " +
    "nothing here.",
  fees:
    "PayPal fees: fees kept by PayPal on these rows. Known only for synced " +
    "Transaction Search rows. The offline emulator records no fee. A " +
    "payment PayPal Emulator observed before PayPal reported it has no reported fee " +
    "either, so it is listed on the Payments page and adds nothing to this " +
    "figure.",
  net:
    "Net: gross revenue minus refunds minus PayPal fees. Payments PayPal Emulator " +
    "observed before PayPal reported them are listed on the Payments page " +
    "and are in none of those three figures, so they move net only once " +
    "PayPal reports them.",
  completedPayments:
    "Payment rows whose status is COMPLETED right now. A payment refunded " +
    "later drops out of this count, while its capture stays in gross " +
    "revenue. A payment PayPal Emulator observed before PayPal reported it is listed " +
    "on the Payments page and is not counted here, even while its status " +
    "already reads COMPLETED.",
  activeSubscriptions:
    "Subscribers currently in ACTIVE status, across every plan. Built from " +
    "BILLING.SUBSCRIPTION.* webhook deliveries, which a sync never replaces, " +
    "so this figure is all time.",
  // The fourth Overview card's definition. It used to exist only as prose in
  // the page's disclosure, which is exactly the drift this module prevents:
  // the card itself had nothing to show behind its info button.
  handlerAcceptance:
    `Handler acceptance: the share of PayPal Emulator's last ${WEBHOOK_HEALTH_WINDOW} ` +
    "real webhook deliveries your handler answered that it accepted. A " +
    "forward that got no answer at all, because nothing was listening at " +
    "the forward target, is counted apart as no answer and never as a " +
    "rejection. Seeded sample events never count towards it.",
} as const;

/**
 * "USD: gross $235.00 − refunds $45.00 − fees $4.50 = net $185.50" — the
 * arithmetic behind one currency's card, spelled out. Shown in the tooltip
 * and in the page's disclosure, so the four definitions are checkable against
 * the number on screen rather than taken on trust.
 */
export function currencyBreakdownLine(b: CurrencyBreakdown): string {
  return (
    `${b.currency}: gross ${fmtCurrency(b.gross, b.currency)} ` +
    `− refunds ${fmtCurrency(b.refunded, b.currency)} ` +
    `− fees ${fmtCurrency(b.fees, b.currency)} ` +
    `= net ${fmtCurrency(b.net, b.currency)}`
  );
}

/**
 * The Gross Revenue card's tooltip: the definition, then this currency's
 * arithmetic, then what the figure covers.
 */
export function revenueTooltip(
  revenue: readonly CurrencyBreakdown[],
  scope: PaymentDataScope,
): string {
  const lines = [METRIC_DEFINITIONS.grossRevenue];
  for (const b of revenue) lines.push(currencyBreakdownLine(b));
  lines.push(paymentScopeDetail(scope));
  return lines.join("\n\n");
}

/**
 * The Gross Revenue card's subtitle. It says what the figure IS — never how
 * far back it goes; the scope line above the grid owns that, once, for every
 * money card.
 *
 * With more than one currency the other totals are listed, never summed.
 */
export function revenueSubtitle(revenue: readonly CurrencyBreakdown[]): string {
  // Destructured rather than indexed: the head is what both branches below
  // read, and `!only` is the same test as `revenue.length === 0` while also
  // telling the compiler the value is present.
  const [only, ...rest] = revenue;
  if (!only) return "No captured payments";
  if (rest.length > 0) {
    const others = rest
      .map((r) => fmtCurrency(r.gross, r.currency))
      .join(" + ");
    return `+ ${others}, currencies kept separate`;
  }
  return only.refunded > 0
    ? `${fmtCurrency(only.refunded, only.currency)} refunded · net ${fmtCurrency(only.net, only.currency)}`
    : "Captured, including any refunded later";
}

/**
 * Sync History's header sentence. Says what the STORED rows cover once a
 * sync has produced them, and what a sync would fetch before that — offline
 * mode's seeded rows are not a date window, so it must not claim they are.
 */
export function syncWindowNote(scope: PaymentDataScope): string {
  const phrase = windowPhrase(scope.days);
  if (scope.kind === "sync") {
    return (
      `The stored transaction rows cover the ${phrase}: each sync replaces ` +
      `them, so the Overview's revenue is that window and not an all-time ` +
      `total.`
    );
  }
  return (
    `Each transaction sync fetches the ${phrase} and replaces the stored ` +
    `rows, so revenue then covers that window rather than all time.`
  );
}

/**
 * Heading over Sync History's per-type record counts. Only the synced case
 * gets to name a date window.
 */
export function snapshotHeading(scope: PaymentDataScope): string {
  if (scope.kind === "sync") {
    return `Current snapshot · transactions cover the ${windowPhrase(scope.days)}`;
  }
  if (scope.kind === "samples") {
    return "Current snapshot · seeded sample rows, not a date window";
  }
  return "Current snapshot";
}

/**
 * Sync History's run counters. `total` is every run ever recorded (a SQL
 * COUNT over the whole table), which is what makes "all time" honest there;
 * the page passes how many rows it actually lists.
 */
export interface SyncRunTotals {
  total: number;
  succeeded: number;
  failed: number;
}

/** "All time · every run recorded" | "All time · newest 100 listed below" */
export function syncRunTotalLabel(
  totals: SyncRunTotals,
  shown: number,
): string {
  if (totals.total <= shown) return "All time · every run recorded";
  return `All time · newest ${shown} listed below`;
}

/** "83% of 12 runs, all time" — the rate and exactly what it is over. */
export function syncSuccessLabel(totals: SyncRunTotals): string {
  if (totals.total === 0) return "No runs yet";
  const pct = Math.round((totals.succeeded / totals.total) * 100);
  return `${pct}% of ${totals.total} ${totals.total === 1 ? "run" : "runs"}, all time`;
}
