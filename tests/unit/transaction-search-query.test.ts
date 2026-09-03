/**
 * The Transaction Search REQUEST Studio sends, and what it does with the
 * dates that come back. Verified against PayPal's Transaction Search v1
 * reference (GET /v1/reporting/transactions).
 *
 * Three bugs are guarded here:
 *
 * 1. `start_date` / `end_date` sent as `…T10:00:00-0000`. The documented
 *    pattern for both is
 *      ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}
 *       (\.[0-9]+)?([Zz]|[+-][0-9]{2}:[0-9]{2})$
 *    which allows `Z` and offsets WITH a colon — and matches neither `-0000`
 *    nor any other colonless offset.
 *
 * 2. `balance_affecting_records_only` never sent. It defaults to `Y`, which
 *    returns balance-affecting rows only — while Studio's whole row-key
 *    design exists for PayPal's documented case of one transaction id
 *    covering "one balance affecting while the other is non-balance
 *    affecting". Sending `N` is what makes the fee/hold row arrive at all.
 *
 * 3. `transaction_initiation_date` stored verbatim. PayPal reports it "in the
 *    time zone of the account", and the store orders, MIN/MAXes and
 *    date-filters that column as TEXT — so an offset timestamp sorts by its
 *    wall clock, not its instant. It is normalised to UTC at ingest, while
 *    the ROW KEY keeps hashing the raw string so no existing key (or saved
 *    link) moves.
 *
 * The canned responses are SYNTHETIC. Event codes are used as documented
 * labels only (T0006 "Express Checkout payment", T0107 "Payment fee").
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { relative } from "node:path";
import { tmpdir } from "node:os";
import { transactionRowKey } from "@/lib/payment-key";

const hoisted = vi.hoisted(() => ({
  paypalRequest: vi.fn(),
}));

vi.mock("@/lib/paypal-http", () => ({
  paypalRequest: hoisted.paypalRequest,
  // fetchPayPalTransactions narrows on this for its 403 message.
  PayPalApiError: class PayPalApiError extends Error {
    status = 0;
    rawBody() {
      return "";
    }
  },
}));

const dir = mkdtempSync(`${tmpdir()}/studio-txn-search-`);
process.env.STUDIO_DATA_DIR = relative(process.cwd(), dir);

// Imported AFTER the env var is set — lib/db resolves its path at load.
const apiPromise = import("@/lib/paypal-api");
const storePromise = import("@/lib/sync-store");
const dbPromise = import("@/lib/db");

/** PayPal's documented pattern for start_date / end_date, verbatim. */
const RFC3339 =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?([Zz]|[+-][0-9]{2}:[0-9]{2})$/;

/** A synthetic `transaction_details` entry — the fields the mapper reads. */
interface TransactionDetail {
  transaction_info: {
    transaction_id: string;
    transaction_event_code: string;
    transaction_status: string;
    transaction_amount: { value: string; currency_code: string };
    transaction_initiation_date: string;
    transaction_updated_date?: string;
  };
  payer_info: { email_address: string };
}

function detail(over: {
  id: string;
  event?: string;
  /** transaction_initiation_date, exactly as PayPal would send it. */
  initiated: string;
  value?: string;
  updated?: string;
}): TransactionDetail {
  return {
    transaction_info: {
      transaction_id: over.id,
      transaction_event_code: over.event ?? "T0006",
      transaction_status: "S",
      transaction_amount: {
        value: over.value ?? "50.00",
        currency_code: "USD",
      },
      transaction_initiation_date: over.initiated,
      ...(over.updated ? { transaction_updated_date: over.updated } : {}),
    },
    payer_info: { email_address: "buyer@example.com" },
  };
}

function respondWith(details: TransactionDetail[]) {
  hoisted.paypalRequest.mockReset();
  hoisted.paypalRequest.mockResolvedValue({
    data: { transaction_details: details, total_pages: 1 },
    status: 200,
    headers: {},
  });
}

/** The query string of the request the fetcher issued. */
function sentParams(): URLSearchParams {
  const path = String(hoisted.paypalRequest.mock.calls[0][0]);
  return new URLSearchParams(path.slice(path.indexOf("?") + 1));
}

beforeEach(() => {
  hoisted.paypalRequest.mockReset();
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("Transaction Search request parameters", () => {
  it("sends start_date and end_date in the documented format", async () => {
    const { fetchPayPalTransactions } = await apiPromise;
    respondWith([]);

    await fetchPayPalTransactions("TOKEN", 7);

    const params = sentParams();
    const start = params.get("start_date") ?? "";
    const end = params.get("end_date") ?? "";
    expect(start).toMatch(RFC3339);
    expect(end).toMatch(RFC3339);
    // The exact form that was being sent, and is not accepted by the pattern.
    expect(start).not.toContain("-0000");
    expect(end).not.toContain("-0000");
    // Both bounds are real instants, in order.
    expect(Date.parse(start)).toBeLessThan(Date.parse(end));
  });

  it("asks for non-balance-affecting rows too", async () => {
    const { fetchPayPalTransactions } = await apiPromise;
    respondWith([]);

    await fetchPayPalTransactions("TOKEN", 7);

    // Without this the API defaults to "Y" and the fee row of a payment —
    // the second row under one transaction_id — never arrives.
    expect(sentParams().get("balance_affecting_records_only")).toBe("N");
    expect(sentParams().get("fields")).toBe("all");
  });

  it("spans exactly the requested window", async () => {
    const { fetchPayPalTransactions } = await apiPromise;
    respondWith([]);

    await fetchPayPalTransactions("TOKEN", 7);

    const params = sentParams();
    const spanDays =
      (Date.parse(params.get("end_date") ?? "") -
        Date.parse(params.get("start_date") ?? "")) /
      86_400_000;
    expect(spanDays).toBeCloseTo(7, 6);
  });

  it("clamps a wider window to the API maximum instead of 400ing", async () => {
    const { fetchPayPalTransactions, MAX_TRANSACTION_SEARCH_DAYS } =
      await apiPromise;
    respondWith([]);

    // A value an older build could have persisted in sync_days.
    await fetchPayPalTransactions("TOKEN", 90);

    const params = sentParams();
    const spanDays =
      (Date.parse(params.get("end_date") ?? "") -
        Date.parse(params.get("start_date") ?? "")) /
      86_400_000;
    expect(spanDays).toBeCloseTo(MAX_TRANSACTION_SEARCH_DAYS, 6);
  });

  it("never asks for a zero or negative window", async () => {
    const { fetchPayPalTransactions } = await apiPromise;
    respondWith([]);

    await fetchPayPalTransactions("TOKEN", 0);

    const params = sentParams();
    expect(Date.parse(params.get("start_date") ?? "")).toBeLessThan(
      Date.parse(params.get("end_date") ?? ""),
    );
  });
});

// One instant, reported by three accounts in three time zones, plus a later
// instant whose LOCAL clock reads earlier. Sorting the raw strings puts them
// in the wrong order; sorting the normalised ones does not.
const MIXED = [
  detail({
    id: "1IN00000IST00001",
    initiated: "2026-08-01T15:30:00+05:30",
    value: "10.00",
  }), // 10:00Z
  detail({
    id: "2US00000EDT00002",
    initiated: "2026-08-01T06:00:00-04:00",
    value: "20.00",
  }), // 10:00Z
  detail({
    id: "3UTC0000ZULU0003",
    initiated: "2026-08-01T11:00:00Z",
    value: "30.00",
  }), // 11:00Z — latest instant, earliest local clock of the three
];

describe("initiation dates are normalised to UTC at ingest", () => {
  it("stores one comparable UTC form for every account time zone", async () => {
    const { fetchPayPalTransactions } = await apiPromise;
    respondWith(MIXED);

    const rows = await fetchPayPalTransactions("TOKEN", 7);

    expect(rows.map((r) => r.createdAt)).toEqual([
      "2026-08-01T10:00:00.000Z",
      "2026-08-01T10:00:00.000Z",
      "2026-08-01T11:00:00.000Z",
    ]);
    // Milliseconds are always present: "…:00Z" and "…:00.000Z" do NOT compare
    // as their instants do, and the store's date filters are text comparisons.
    for (const row of rows) {
      expect(row.createdAt).toMatch(/T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/);
    }
  });

  it("normalises the updated date the same way", async () => {
    const { fetchPayPalTransactions } = await apiPromise;
    respondWith([
      detail({
        id: "4UP00000DATE0004",
        initiated: "2026-08-01T15:30:00+05:30",
        updated: "2026-08-02T15:30:00+05:30",
      }),
    ]);

    const [row] = await fetchPayPalTransactions("TOKEN", 7);

    expect(row.updatedAt).toBe("2026-08-02T10:00:00.000Z");
  });

  it("orders mixed-offset rows by instant, as text", async () => {
    const { fetchPayPalTransactions } = await apiPromise;
    respondWith(MIXED);

    const rows = await fetchPayPalTransactions("TOKEN", 7);

    const byText = [...rows]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((r) => r.transactionId);
    const byInstant = [...rows]
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .map((r) => r.transactionId);
    expect(byText).toEqual(byInstant);

    // The bug this pins: the RAW strings sort the newest row LAST.
    const raws = MIXED.map((d) => d.transaction_info);
    const rawNewestFirst = [...raws]
      .sort((a, b) =>
        b.transaction_initiation_date.localeCompare(
          a.transaction_initiation_date,
        ),
      )
      .map((t) => t.transaction_id);
    expect(rawNewestFirst[0]).not.toBe(byInstant[0]);
  });

  it("pages newest-first out of the store, across time zones", async () => {
    const { fetchPayPalTransactions } = await apiPromise;
    const store = await storePromise;
    const { withDbEnv } = await dbPromise;
    respondWith(MIXED);

    const rows = await fetchPayPalTransactions("TOKEN", 7);
    const paged = await withDbEnv("sandbox", async () => {
      await store.replacePayments(rows);
      return store.getPaymentsPage(10, 0);
    });

    expect(paged).toHaveLength(3);
    // 11:00Z is the newest instant even though its local clock reads earliest.
    expect(paged[0].kind === "transaction" && paged[0].transactionId).toBe(
      "3UTC0000ZULU0003",
    );
    expect(paged.map((r) => r.createdAt)).toEqual([
      "2026-08-01T11:00:00.000Z",
      "2026-08-01T10:00:00.000Z",
      "2026-08-01T10:00:00.000Z",
    ]);
  });

  it("date-filters by instant, not by the account's wall clock", async () => {
    const { fetchPayPalTransactions } = await apiPromise;
    const store = await storePromise;
    const { withDbEnv } = await dbPromise;
    respondWith([
      // Last second of the UTC day: in range, and the case a same-day
      // "…T23:59:59.999Z" cutoff would drop as text ("Z" sorts after ".").
      detail({ id: "5EDGE0000UTC0005", initiated: "2026-08-01T23:59:59Z" }),
      // Local clock says 2 August, the instant is 1 August 23:30Z — in range,
      // though the raw string would have been filtered out.
      detail({
        id: "6IST00000LATE006",
        initiated: "2026-08-02T05:00:00+05:30",
      }),
      // Local clock says 1 August, the instant is 2 August 01:30Z — out of
      // range, though the raw string would have been kept.
      detail({
        id: "7EST00000OVER007",
        initiated: "2026-08-01T20:30:00-05:00",
      }),
    ]);

    const rows = await fetchPayPalTransactions("TOKEN", 7);
    const inRange = await withDbEnv("sandbox", async () => {
      await store.replacePayments(rows);
      return store.getPaymentsPage(10, 0, {
        from: "2026-08-01",
        to: "2026-08-01",
      });
    });

    expect(
      inRange
        .map((r) => (r.kind === "transaction" ? r.transactionId : r.id))
        .sort(),
    ).toEqual(["5EDGE0000UTC0005", "6IST00000LATE006"]);
  });
});

describe("the inclusive to-date bound", () => {
  it("includes the last second of the day whatever its sub-second form", async () => {
    const store = await storePromise;
    const { withDbEnv } = await dbPromise;

    // Rows written by the emulator and the sample set carry second precision
    // ("…:59Z"); a synced row carries milliseconds ("…:59.000Z"). Both are
    // inside 1 August, but as TEXT "…:59Z" sorts AFTER "…:59.999Z" — so a
    // same-day cutoff would keep one and drop the other.
    const rows = ["2026-08-01T23:59:59Z", "2026-08-01T23:59:59.000Z"].map(
      (createdAt, i) => ({
        kind: "transaction" as const,
        id: `precision-${i}`,
        transactionId: `8PREC000000000${i}`,
        eventCode: "T0006",
        status: "COMPLETED" as const,
        amount: 10,
        currency: "USD",
        customer: "precision@example.com",
        createdAt,
      }),
    );

    const inRange = await withDbEnv("sandbox", async () => {
      await store.replacePayments(rows);
      return store.getPaymentsPage(10, 0, { to: "2026-08-01" });
    });

    expect(inRange.map((r) => r.id).sort()).toEqual([
      "precision-0",
      "precision-1",
    ]);
  });

  it("excludes the first instant of the next day", async () => {
    const store = await storePromise;
    const { withDbEnv } = await dbPromise;

    const rows = [
      {
        kind: "transaction" as const,
        id: "next-day",
        transactionId: "9NEXT00000DAY001",
        eventCode: "T0006",
        status: "COMPLETED" as const,
        amount: 10,
        currency: "USD",
        customer: "precision@example.com",
        createdAt: "2026-08-02T00:00:00.000Z",
      },
    ];

    const inRange = await withDbEnv("sandbox", async () => {
      await store.replacePayments(rows);
      return store.getPaymentsPage(10, 0, { to: "2026-08-01" });
    });

    expect(inRange).toEqual([]);
  });
});

describe("row keys survive the normalisation", () => {
  it("hashes the RAW initiation date, not the normalised one", async () => {
    const { fetchPayPalTransactions } = await apiPromise;
    const raw = "2026-08-01T15:30:00+05:30";
    respondWith([
      detail({ id: "7KEY00000RAW0007", event: "T0006", initiated: raw }),
    ]);

    const [row] = await fetchPayPalTransactions("TOKEN", 7);

    // The key a pre-normalisation Studio minted — and therefore every
    // /dashboard/payments/<key> link anyone saved.
    expect(row.id).toBe(
      transactionRowKey({
        transactionId: "7KEY00000RAW0007",
        eventCode: "T0006",
        initiationDate: raw,
      }),
    );
    // Had the key followed the stored value, it would have moved to this one.
    expect(row.id).not.toBe(
      transactionRowKey({
        transactionId: "7KEY00000RAW0007",
        eventCode: "T0006",
        initiationDate: row.createdAt,
      }),
    );
  });

  it("still separates two rows PayPal initiated at different times", async () => {
    const { fetchPayPalTransactions } = await apiPromise;
    respondWith([
      detail({
        id: "8KEY00000TWO0008",
        event: "T0006",
        initiated: "2026-08-01T15:30:00+05:30",
      }),
      detail({
        id: "8KEY00000TWO0008",
        event: "T0006",
        initiated: "2026-08-01T16:30:00+05:30",
      }),
    ]);

    const rows = await fetchPayPalTransactions("TOKEN", 7);

    // Different initiation dates, so different base keys — no ~2 suffix.
    expect(new Set(rows.map((r) => r.id)).size).toBe(2);
    expect(rows.every((r) => !r.id.endsWith("~2"))).toBe(true);
  });

  it("does not leak the raw date onto the keyed row", async () => {
    const { fetchPayPalTransactions } = await apiPromise;
    respondWith([
      detail({
        id: "9KEY00000CLEAN09",
        initiated: "2026-08-01T15:30:00+05:30",
      }),
    ]);

    const [row] = await fetchPayPalTransactions("TOKEN", 7);

    // It is a keying input, not row data — storage must never see it.
    expect(row).not.toHaveProperty("initiationDateRaw");
    expect(row).not.toHaveProperty("sourceFingerprint");
  });
});
