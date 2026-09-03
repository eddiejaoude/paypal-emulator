/**
 * The labels themselves are the contract here: #4 was a dashboard whose
 * wording disagreed with its queries — "all time" over a table every sync
 * replaces with a rolling window, and "All time · Total syncs" read off the
 * newest hundred rows.
 *
 * So these tests assert the exact strings that reach the screen, and the two
 * SQL reads they are derived from, over: no data at all, the window
 * boundaries (including PayPal's 31-day maximum), mixed currencies, and
 * refunds.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  DEFAULT_SYNC_DAYS,
  METRIC_DEFINITIONS,
  currencyBreakdownLine,
  parseSyncDays,
  paymentScopeDetail,
  paymentScopeLabel,
  revenueSubtitle,
  revenueTooltip,
  snapshotHeading,
  syncRunTotalLabel,
  syncSuccessLabel,
  syncWindowNote,
  windowPhrase,
  type PaymentDataScope,
} from "@/lib/dashboard-metrics";
import { fmtRelativeTime } from "@/lib/format";
import { MAX_TRANSACTION_SEARCH_DAYS } from "@/lib/paypal-api";
import type { CurrencyBreakdown, PaymentTransaction } from "@/types";
import type { SyncRun } from "@/lib/sync-store";

const dir = mkdtempSync(`${tmpdir()}/studio-metrics-`);
process.env.STUDIO_DATA_DIR = dir;

// Import AFTER the env var is set — lib/db resolves its path at module load.
const storePromise = import("@/lib/sync-store");

const NOW = Date.parse("2026-09-03T12:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function iso(msAgo: number): string {
  return new Date(NOW - msAgo).toISOString();
}

function scope(over: Partial<PaymentDataScope> = {}): PaymentDataScope {
  return { kind: "sync", days: 7, at: iso(2 * HOUR), ...over };
}

function breakdown(over: Partial<CurrencyBreakdown> = {}): CurrencyBreakdown {
  return { currency: "USD", gross: 0, refunded: 0, fees: 0, net: 0, ...over };
}

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

// ─── The window itself ───────────────────────────────────────────────────────

describe("parseSyncDays", () => {
  it("reads a stored window", () => {
    expect(parseSyncDays("14")).toBe(14);
    expect(parseSyncDays(14)).toBe(14);
  });

  it("falls back to the sync's own default for anything unusable", () => {
    for (const raw of ["", " ", "abc", "0", "-3", null, undefined, NaN]) {
      expect(parseSyncDays(raw as string | number | null)).toBe(
        DEFAULT_SYNC_DAYS,
      );
    }
  });

  it("clamps to the window PayPal will actually serve", () => {
    // A value an older build could have persisted. fetchPayPalTransactions
    // clamps the request to 31 days, so a label reading "last 90 days" would
    // describe a fetch that never happens.
    expect(parseSyncDays("90")).toBe(MAX_TRANSACTION_SEARCH_DAYS);
    expect(parseSyncDays(MAX_TRANSACTION_SEARCH_DAYS)).toBe(
      MAX_TRANSACTION_SEARCH_DAYS,
    );
    expect(parseSyncDays(MAX_TRANSACTION_SEARCH_DAYS + 1)).toBe(
      MAX_TRANSACTION_SEARCH_DAYS,
    );
  });

  it("takes whole days only", () => {
    expect(parseSyncDays("7.9")).toBe(7);
    expect(parseSyncDays(30.9)).toBe(30);
  });
});

describe("windowPhrase", () => {
  it("agrees in number with the window", () => {
    expect(windowPhrase(1)).toBe("last 1 day");
    expect(windowPhrase(7)).toBe("last 7 days");
    expect(windowPhrase(30)).toBe("last 30 days");
  });
});

describe("fmtRelativeTime", () => {
  it("crosses each unit boundary at the right point", () => {
    expect(fmtRelativeTime(iso(30_000), NOW)).toBe("Just now");
    expect(fmtRelativeTime(iso(59 * MINUTE), NOW)).toBe("59m ago");
    expect(fmtRelativeTime(iso(HOUR), NOW)).toBe("1h ago");
    expect(fmtRelativeTime(iso(23 * HOUR), NOW)).toBe("23h ago");
    expect(fmtRelativeTime(iso(DAY), NOW)).toBe("1d ago");
    expect(fmtRelativeTime(iso(30 * DAY), NOW)).toBe("30d ago");
  });

  it("says Never rather than inventing an age", () => {
    expect(fmtRelativeTime(null, NOW)).toBe("Never");
  });
});

// ─── What the money cards say they cover ─────────────────────────────────────

describe("paymentScopeLabel", () => {
  it("states the window and its age, never 'all time'", () => {
    expect(paymentScopeLabel(scope({ days: 7, at: iso(2 * HOUR) }), NOW)).toBe(
      "Last 7 days · synced 2h ago",
    );
    expect(paymentScopeLabel(scope({ days: 30, at: iso(30 * DAY) }), NOW)).toBe(
      "Last 30 days · synced 30d ago",
    );
  });

  it("admits a window that has never been fetched", () => {
    expect(paymentScopeLabel(scope({ days: 14, at: null }), NOW)).toBe(
      "Last 14 days · not synced yet",
    );
  });

  it("calls offline rows sample data instead of a date window", () => {
    expect(
      paymentScopeLabel(scope({ kind: "samples", at: iso(5 * MINUTE) }), NOW),
    ).toBe("Sample data · loaded 5m ago");
    expect(paymentScopeLabel(scope({ kind: "samples", at: null }), NOW)).toBe(
      "Sample data",
    );
  });

  it("says so when there is no payment data at all", () => {
    expect(paymentScopeLabel(scope({ kind: "empty", at: null }), NOW)).toBe(
      "No payment data yet",
    );
  });
});

describe("paymentScopeDetail", () => {
  it("names the configured window whatever the data source is", () => {
    for (const kind of ["empty", "samples", "sync"] as const) {
      expect(paymentScopeDetail(scope({ kind, days: 14 }))).toContain(
        "last 14 days",
      );
      // Every branch points at where the window is changed, so the number on
      // screen is actionable.
      expect(paymentScopeDetail(scope({ kind }))).toContain(
        "Settings → Sync window",
      );
    }
  });

  it("spells out that a synced window is not an all-time total", () => {
    const detail = paymentScopeDetail(scope({ kind: "sync" }));
    expect(detail).toContain("not an all-time total");
    expect(detail).toContain("replaces the table");
  });

  it("does not describe offline sample rows as a date window", () => {
    expect(paymentScopeDetail(scope({ kind: "samples" }))).toContain(
      "not a date window",
    );
  });
});

// ─── Currencies, refunds and the arithmetic on screen ────────────────────────

describe("revenueSubtitle", () => {
  it("reports refunds and net when one currency has them", () => {
    expect(
      revenueSubtitle([
        breakdown({ gross: 235, refunded: 45, fees: 4.5, net: 185.5 }),
      ]),
    ).toBe("$45.00 refunded · net $185.50");
  });

  it("describes what gross is when there is nothing refunded", () => {
    const sub = revenueSubtitle([breakdown({ gross: 150, net: 150 })]);
    expect(sub).toBe("Captured, including any refunded later");
    // The old subtitle claimed a period the query never had.
    expect(sub).not.toContain("all time");
  });

  it("lists other currencies instead of summing them", () => {
    const sub = revenueSubtitle([
      breakdown({ currency: "USD", gross: 235, net: 235 }),
      breakdown({ currency: "EUR", gross: 40, net: 40 }),
      breakdown({ currency: "GBP", gross: 10, net: 10 }),
    ]);
    expect(sub).toBe("+ €40.00 + £10.00 — currencies kept separate");
    // 235 + 40 + 10 = 285 must appear nowhere.
    expect(sub).not.toContain("285");
  });

  it("handles empty data without printing a zero total", () => {
    expect(revenueSubtitle([])).toBe("No captured payments");
  });
});

describe("currencyBreakdownLine", () => {
  it("shows gross, refunds, fees and net in the card's own currency", () => {
    expect(
      currencyBreakdownLine(
        breakdown({ gross: 235, refunded: 45, fees: 4.5, net: 185.5 }),
      ),
    ).toBe("USD: gross $235.00 − refunds $45.00 − fees $4.50 = net $185.50");
    expect(
      currencyBreakdownLine(breakdown({ currency: "EUR", gross: 40, net: 40 })),
    ).toBe("EUR: gross €40.00 − refunds €0.00 − fees €0.00 = net €40.00");
  });
});

describe("revenueTooltip", () => {
  it("carries the definition, every currency's arithmetic, and the window", () => {
    const tip = revenueTooltip(
      [
        breakdown({ gross: 235, refunded: 45, fees: 4.5, net: 185.5 }),
        breakdown({ currency: "EUR", gross: 40, net: 40 }),
      ],
      scope({ days: 7 }),
    );
    expect(tip).toContain(METRIC_DEFINITIONS.grossRevenue);
    expect(tip).toContain("USD: gross $235.00");
    expect(tip).toContain("EUR: gross €40.00");
    expect(tip).toContain("last 7 days");
  });

  it("still explains the figure when there is no revenue at all", () => {
    const tip = revenueTooltip([], scope({ kind: "empty", at: null }));
    expect(tip).toContain(METRIC_DEFINITIONS.grossRevenue);
    expect(tip).toContain("Nothing has been synced or seeded yet");
  });
});

describe("METRIC_DEFINITIONS", () => {
  it("only claims 'all time' for the figure a sync never replaces", () => {
    expect(METRIC_DEFINITIONS.activeSubscriptions).toContain("all time");
    expect(METRIC_DEFINITIONS.grossRevenue).not.toContain("all time");
    expect(METRIC_DEFINITIONS.completedPayments).not.toContain("all time");
  });
});

// ─── Sync History's counters ─────────────────────────────────────────────────

describe("syncRunTotalLabel", () => {
  it("claims all time only when every run is listed", () => {
    expect(
      syncRunTotalLabel({ total: 12, succeeded: 12, failed: 0 }, 100),
    ).toBe("All time · every run recorded");
  });

  it("says how many of them the table below actually shows", () => {
    expect(
      syncRunTotalLabel({ total: 240, succeeded: 200, failed: 40 }, 100),
    ).toBe("All time · newest 100 listed below");
  });
});

describe("syncSuccessLabel", () => {
  it("reports the rate and the run count it is over", () => {
    expect(syncSuccessLabel({ total: 12, succeeded: 10, failed: 2 })).toBe(
      "83% of 12 runs, all time",
    );
    expect(syncSuccessLabel({ total: 1, succeeded: 1, failed: 0 })).toBe(
      "100% of 1 run, all time",
    );
  });

  it("does not print 0% before there is anything to measure", () => {
    expect(syncSuccessLabel({ total: 0, succeeded: 0, failed: 0 })).toBe(
      "No runs yet",
    );
  });
});

describe("syncWindowNote", () => {
  it("describes stored rows once a sync produced them", () => {
    const note = syncWindowNote(scope({ kind: "sync", days: 30 }));
    expect(note).toContain("stored transaction rows cover the last 30 days");
    expect(note).toContain("not an all-time total");
  });

  it("describes what a sync WOULD fetch before one has run", () => {
    for (const kind of ["samples", "empty"] as const) {
      const note = syncWindowNote(scope({ kind, days: 14 }));
      expect(note).toContain("Each transaction sync fetches the last 14 days");
      // The seeded rows are not that window, so it must not say they are.
      expect(note).not.toContain("rows cover");
    }
  });
});

describe("snapshotHeading", () => {
  it("names the window only for genuinely windowed rows", () => {
    expect(snapshotHeading(scope({ kind: "sync", days: 7 }))).toBe(
      "Current snapshot · transactions cover the last 7 days",
    );
    expect(snapshotHeading(scope({ kind: "samples" }))).toBe(
      "Current snapshot · seeded sample rows, not a date window",
    );
    expect(snapshotHeading(scope({ kind: "empty", at: null }))).toBe(
      "Current snapshot",
    );
  });
});

/**
 * A Transaction Search reporting row, in the same shape the store's own
 * currency tests use (tests/unit/aggregates.test.ts): `id` is Studio's row
 * key, set by hand so assertions can name rows readably.
 */
function tx(
  partial: Partial<PaymentTransaction> &
    Pick<PaymentTransaction, "id" | "amount">,
): PaymentTransaction {
  return {
    kind: "transaction",
    status: "COMPLETED",
    currency: "USD",
    customer: "buyer@example.com",
    createdAt: "2026-09-01T00:00:00Z",
    transactionId: partial.id,
    ...partial,
  };
}

function run(id: string, success: boolean): SyncRun {
  return {
    id,
    startedAt: `2026-09-0${id.at(-1)}T00:00:00Z`,
    finishedAt: `2026-09-0${id.at(-1)}T00:00:02Z`,
    success,
    error: success ? null : "PayPal 500",
    counts: { transactions: 3 },
    kind: "sync",
  };
}

describe("getSyncRunTotals", () => {
  beforeAll(async () => {
    const store = await storePromise;
    for (const r of [
      run("run-1", true),
      run("run-2", true),
      run("run-3", false),
    ]) {
      await store.addSyncRun(r);
    }
  });

  it("counts every recorded run, not the page the table lists", async () => {
    const store = await storePromise;
    const totals = await store.getSyncRunTotals();
    expect(totals).toEqual({ total: 3, succeeded: 2, failed: 1 });

    // The bug the SQL count replaced: the page derived its "all time" total
    // from the rows it had fetched, so a limit smaller than the table
    // undercounted it silently.
    const listed = await store.getSyncRuns(2);
    expect(listed).toHaveLength(2);
    expect(syncRunTotalLabel(totals, listed.length)).toBe(
      "All time · newest 2 listed below",
    );
  });
});

describe("labels over real aggregates", () => {
  beforeAll(async () => {
    const store = await storePromise;
    await store.replacePayments([
      tx({ id: "USD-1", amount: 100, fee: -3 }),
      tx({ id: "USD-REFUNDED", amount: 25, fee: -1, status: "REFUNDED" }),
      tx({ id: "EUR-1", amount: 40, currency: "EUR" }),
    ]);
  });

  it("never cross-sums currencies into the subtitle or the tooltip", async () => {
    const store = await storePromise;
    const { revenue } = await store.getPaymentAggregates();

    // Largest gross first: USD 125 (100 captured + 25 later refunded), EUR 40.
    expect(revenue.map((r) => r.currency)).toEqual(["USD", "EUR"]);
    expect(revenue[0].gross).toBe(125);
    expect(revenue[0].refunded).toBe(25);
    expect(revenue[1].gross).toBe(40);

    const sub = revenueSubtitle(revenue);
    // The other currency is listed, and 125 + 40 = 165 appears nowhere.
    expect(sub).toContain("€40.00");
    expect(sub).not.toContain("165");

    const tip = revenueTooltip(revenue, scope({ days: 7 }));
    expect(tip).toContain("USD: gross $125.00 − refunds $25.00");
    expect(tip).toContain("EUR: gross €40.00");
  });

  it("has no money figure left to describe once the rows are gone", async () => {
    const store = await storePromise;
    await store.replacePayments([]);
    const { revenue, completedPayments } = await store.getPaymentAggregates();
    expect(revenue).toEqual([]);
    expect(completedPayments).toBe(0);
    expect(revenueSubtitle(revenue)).toBe("No captured payments");
  });
});
