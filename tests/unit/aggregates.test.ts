/**
 * Currency-safety regression tests for the SQL aggregates, run against a real
 * throwaway SQLite database (STUDIO_DATA_DIR set before the store loads).
 *
 * The bugs these guard against:
 *   - revenue summed across different currencies into one number
 *   - the total labeled with whatever currency the newest row happened to be
 *   - any COMPLETED reporting row counted as revenue regardless of sign
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { relative } from "node:path";
import { tmpdir } from "node:os";
import type { Order } from "@/types";

const dir = mkdtempSync(`${tmpdir()}/studio-unit-`);
// lib/db.ts joins STUDIO_DATA_DIR onto cwd, so hand it a relative path.
process.env.STUDIO_DATA_DIR = relative(process.cwd(), dir);

// Import AFTER the env var is set — lib/db resolves its path at module load.
const storePromise = import("@/lib/sync-store");

function tx(partial: Partial<Order> & Pick<Order, "id" | "amount">): Order {
  return {
    status: "COMPLETED",
    currency: "USD",
    customer: "buyer@example.com",
    createdAt: "2026-08-01T00:00:00Z",
    intent: "CAPTURE",
    ...partial,
  };
}

beforeAll(async () => {
  const store = await storePromise;
  await store.replaceTransactions([
    tx({ id: "USD-1", amount: 100, fee: -3 }),
    tx({ id: "USD-2", amount: 50, fee: -1.5 }),
    tx({ id: "USD-REFUNDED", amount: 25, fee: -1, status: "REFUNDED" }),
    // The reversal's own reporting row: negative, must not double-count
    tx({ id: "USD-REVERSAL", amount: -25, fee: 1 }),
    tx({ id: "USD-DENIED", amount: 10, status: "DECLINED" }),
    tx({ id: "USD-PENDING", amount: 5, status: "PENDING" }),
    // Partial refund: $60 captured, $20 refunded so far
    tx({
      id: "USD-PARTIAL",
      amount: 60,
      status: "PARTIALLY_REFUNDED",
      refundedAmount: 20,
    }),
    // eCheck still settling: money NOT arrived — excluded from every figure
    tx({ id: "USD-SETTLING", amount: 15, status: "PENDING_SETTLEMENT" }),
    // A second currency — newest row, exposing the old "label the total with
    // the latest row's currency" bug
    tx({
      id: "EUR-1",
      amount: 40,
      currency: "EUR",
      createdAt: "2026-08-20T00:00:00Z",
    }),
  ]);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("getTransactionAggregates", () => {
  it("never sums different currencies together", async () => {
    const store = await storePromise;
    const { revenue } = await store.getTransactionAggregates();

    const currencies = revenue.map((r) => r.currency).sort();
    expect(currencies).toEqual(["EUR", "USD"]);

    const usd = revenue.find((r) => r.currency === "USD")!;
    const eur = revenue.find((r) => r.currency === "EUR")!;
    // USD gross = completed (100 + 50) + later-refunded capture (25)
    // + partially-refunded capture (60); the EUR 40 must not leak in,
    // and the unsettled eCheck (15) counts nowhere.
    expect(usd.gross).toBe(235);
    expect(eur.gross).toBe(40);
  });

  it("models refunds without double-counting the reversal row", async () => {
    const store = await storePromise;
    const { revenue } = await store.getTransactionAggregates();
    const usd = revenue.find((r) => r.currency === "USD")!;

    // Full refund counts its capture amount (25); the partial counts only
    // its running refunded total (20), never the whole capture.
    expect(usd.refunded).toBe(45);
    // fees: 3 + 1.5 + 1 deducted, 1 reversed by the refund
    expect(usd.fees).toBeCloseTo(4.5);
    expect(usd.net).toBeCloseTo(235 - 45 - 4.5);
  });

  it("counts only currently-completed positive payments", async () => {
    const store = await storePromise;
    const { completedPayments } = await store.getTransactionAggregates();
    // USD-1, USD-2, EUR-1 — not the refunded, partially refunded, denied,
    // pending, unsettled, or negative rows
    expect(completedPayments).toBe(3);
  });

  it("excludes denied and pending rows from every money figure", async () => {
    const store = await storePromise;
    const { revenue } = await store.getTransactionAggregates();
    const usd = revenue.find((r) => r.currency === "USD")!;
    // 10 (denied), 5 (pending), and 15 (unsettled eCheck) appear nowhere
    expect(usd.gross).toBe(235);
  });
});

describe("customer summaries", () => {
  it("keeps per-customer spend separated by currency", async () => {
    const store = await storePromise;
    const page = await store.getCustomerSummariesPage(10, 0);
    const buyer = page.find((c) => c.email === "buyer@example.com")!;

    expect(buyer.spend).toEqual([
      // 100 + 50 completed, plus the kept 40 of the partially-refunded 60
      { currency: "USD", total: 190 },
      { currency: "EUR", total: 40 },
    ]);
    expect(buyer.orderCount).toBe(9);
    expect(buyer.completedOrderCount).toBe(3);
  });
});
