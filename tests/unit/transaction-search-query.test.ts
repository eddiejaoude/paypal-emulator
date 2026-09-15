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
 * The canned responses are SYNTHETIC, but their DATE FORMS are not invented:
 * the fixtures use the offset forms PayPal's own response examples carry —
 * `+0000` and `-0700`, no colon — alongside `+05:30` and `Z`, so the strings
 * being normalised are the strings real rows arrive with. (The colon rule in
 * point 1 is about the REQUEST parameters, which are a separate contract.)
 * Event codes are used as documented labels only (T0006 "Express Checkout
 * payment", T0107 "Payment fee").
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { tempDataDir, TEST_PROFILE_ID } from "../support/temp-data-dir";
import type { DbEnv } from "@/lib/state-store";
import type { PaymentTransaction } from "@/types";
import { toUtcIso, transactionRowKey } from "@/lib/payment-key";
import { at } from "../support/at";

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

tempDataDir("txn-search");

// Sandbox rows live in one PROFILE's file, so explicit routing names it.
const SANDBOX_ENV: DbEnv = { sandbox: TEST_PROFILE_ID };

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
    fee_amount?: { value: string; currency_code: string };
  };
  payer_info?: {
    email_address?: string;
    payer_name?: { given_name?: string; surname?: string };
  };
}

function detail(over: {
  id: string;
  event?: string;
  /** transaction_initiation_date, exactly as PayPal would send it. */
  initiated: string;
  value?: string;
  updated?: string;
  fee?: string;
  payer?: TransactionDetail["payer_info"];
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
      ...(over.fee !== undefined
        ? { fee_amount: { value: over.fee, currency_code: "USD" } }
        : {}),
    },
    ...("payer" in over
      ? { payer_info: over.payer }
      : { payer_info: { email_address: "buyer@example.com" } }),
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
  const path = String(at(hoisted.paypalRequest.mock.calls, 0)[0]);
  return new URLSearchParams(path.slice(path.indexOf("?") + 1));
}

beforeEach(() => {
  hoisted.paypalRequest.mockReset();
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

describe("the optional filters PayPal applies for us", () => {
  it.each([
    {
      boundary: "a status filter is sent as transaction_status",
      filters: { status: "S" },
      sent: [["transaction_status", "S"]],
    },
    {
      boundary: "a type filter is sent as transaction_type",
      filters: { type: "T0006" },
      sent: [["transaction_type", "T0006"]],
    },
    {
      boundary: "a currency filter is sent as transaction_currency",
      filters: { currency: "GBP" },
      sent: [["transaction_currency", "GBP"]],
    },
  ])("$boundary", async ({ filters, sent }) => {
    const { fetchPayPalTransactions } = await apiPromise;
    respondWith([]);

    await fetchPayPalTransactions("TOKEN", 7, filters);

    const params = sentParams();
    for (const [name, value] of sent)
      expect(params.get(String(name))).toBe(value);
  });

  it("sends no filter parameter at all when none was chosen", async () => {
    // PayPal reads `transaction_status=` as a status code of zero
    // characters and answers 400, so an unset filter must be absent rather
    // than empty.
    const { fetchPayPalTransactions } = await apiPromise;
    respondWith([]);

    await fetchPayPalTransactions("TOKEN", 7, {});

    const params = sentParams();
    expect(params.has("transaction_status")).toBe(false);
    expect(params.has("transaction_type")).toBe(false);
    expect(params.has("transaction_currency")).toBe(false);
  });
});

describe("who a transaction row belongs to", () => {
  /** The one row PayPal answered with, mapped. */
  async function rowFor(
    payer: TransactionDetail["payer_info"],
  ): Promise<PaymentTransaction> {
    const { fetchPayPalTransactions } = await apiPromise;
    respondWith([
      detail({
        id: "9PAYER0000000001",
        initiated: "2026-08-01T11:00:00Z",
        payer,
      }),
    ]);
    return at(await fetchPayPalTransactions("TOKEN", 7), 0);
  }

  it("keys the customer on the email address, which is what a subscriber joins on", async () => {
    const row = await rowFor({
      email_address: "buyer@example.com",
      payer_name: { given_name: "Ada", surname: "Lovelace" },
    });

    // The name is display only: keying on it would split one person into two
    // customers the moment PayPal reports the email without it.
    expect(row.customer).toBe("buyer@example.com");
    expect(row.customerName).toBe("Ada Lovelace");
  });

  it("falls back to the name when PayPal reported no email", async () => {
    const row = await rowFor({
      payer_name: { given_name: "Ada", surname: "Lovelace" },
    });

    expect(row.customer).toBe("Ada Lovelace");
  });

  it("says Unknown rather than an empty customer when PayPal reported neither", async () => {
    const row = await rowFor(undefined);

    expect(row.customer).toBe("Unknown");
    expect(row.customerName).toBeUndefined();
  });

  it.each([
    {
      boundary: "a surname with no given name",
      payer_name: { surname: "Lovelace" },
      name: "Lovelace",
    },
    {
      boundary: "a given name with no surname",
      payer_name: { given_name: "Ada" },
      name: "Ada",
    },
    {
      boundary: "a payer_name with neither half",
      payer_name: {},
      name: undefined,
    },
  ])(
    "trims $boundary instead of leaving the gap in",
    async ({ payer_name, name }) => {
      const row = await rowFor({ payer_name });

      expect(row.customerName).toBe(name);
    },
  );
});

describe("the money on a transaction row", () => {
  /** The one row PayPal answered with, for a given fee_amount value. */
  async function rowWithFee(fee?: string): Promise<PaymentTransaction> {
    const { fetchPayPalTransactions } = await apiPromise;
    respondWith([
      detail({
        id: "9FEE000000000001",
        initiated: "2026-08-01T11:00:00Z",
        ...(fee === undefined ? {} : { fee }),
      }),
    ]);
    return at(await fetchPayPalTransactions("TOKEN", 7), 0);
  }

  it("carries the fee PayPal charged, as a number", async () => {
    expect((await rowWithFee("-1.75")).fee).toBe(-1.75);
  });

  it.each([
    { boundary: "no fee_amount at all", fee: undefined },
    // `parseFloat("")` is NaN, and a NaN in a fee column poisons every total
    // computed from it while looking like a number to the type checker.
    { boundary: "a fee_amount PayPal sent with no digits", fee: "" },
  ])("leaves the fee unknown for $boundary", async ({ fee }) => {
    expect((await rowWithFee(fee)).fee).toBeUndefined();
  });

  it("leaves updatedAt unset until PayPal restates the transaction", async () => {
    const { fetchPayPalTransactions } = await apiPromise;
    respondWith([
      detail({ id: "9UPD000000000001", initiated: "2026-08-01T11:00:00Z" }),
    ]);

    const row = at(await fetchPayPalTransactions("TOKEN", 7), 0);

    expect(row.updatedAt).toBeUndefined();
  });
});

/**
 * The written forms PayPal's Transaction Search reference actually uses for
 * `transaction_initiation_date` / `transaction_updated_date`, mapped to what
 * the store must hold. The first two are lifted from its response examples —
 * offsets with NO colon; the third is the colonful form the field
 * description allows; the fourth is plain `Z`.
 */
const DOCUMENTED_FORMS: Record<string, string> = {
  "2014-07-01T00:00:00+0000": "2014-07-01T00:00:00.000Z",
  "2014-07-11T04:00:00-0700": "2014-07-11T11:00:00.000Z",
  "2026-08-01T15:30:00+05:30": "2026-08-01T10:00:00.000Z",
  "2026-08-01T11:00:00Z": "2026-08-01T11:00:00.000Z",
};

describe("toUtcIso", () => {
  it("converts every offset form PayPal reports", () => {
    for (const [raw, utc] of Object.entries(DOCUMENTED_FORMS)) {
      expect(toUtcIso(raw)).toBe(utc);
      // And it genuinely converted: an unparseable value comes back verbatim
      // by design, so a runtime that stopped parsing one of these forms would
      // silently store the raw offset string and break ordering with nothing
      // failing. That is what this asserts against.
      expect(toUtcIso(raw)).not.toBe(raw);
    }
  });

  it("is idempotent — normalising a normalised value changes nothing", () => {
    for (const utc of Object.values(DOCUMENTED_FORMS)) {
      expect(toUtcIso(utc)).toBe(utc);
    }
  });

  it("passes a value it cannot parse through untouched", () => {
    // Better to show what PayPal sent than to store "Invalid Date".
    expect(toUtcIso("whenever")).toBe("whenever");
    expect(toUtcIso("")).toBe("");
  });
});

// One instant, reported by four accounts in four time zones, plus a later
// instant whose LOCAL clock reads earlier. Sorting the raw strings puts them
// in the wrong order; sorting the normalised ones does not.
//
// Three of the four offsets are written WITHOUT the colon — `+0000`, `-0700`
// — because that is the form PayPal's Transaction Search response examples
// use for `transaction_initiation_date` (the request parameters are the ones
// that must carry a colon). The colonful `+05:30` case stays: PayPal's own
// field description allows it, and a half-hour zone is where wall-clock
// ordering goes wrong most visibly.
const MIXED = [
  detail({
    id: "1IN00000IST00001",
    initiated: "2026-08-01T15:30:00+05:30",
    value: "10.00",
  }), // 10:00Z
  detail({
    id: "2US00000MST00002",
    initiated: "2026-08-01T03:00:00-0700",
    value: "20.00",
  }), // 10:00Z
  detail({
    id: "3ZERO0000OFF0003",
    initiated: "2026-08-01T10:00:00+0000",
    value: "30.00",
  }), // 10:00Z
  detail({
    id: "4UTC0000ZULU0004",
    initiated: "2026-08-01T11:00:00Z",
    value: "40.00",
  }), // 11:00Z — latest instant, earliest local clock of the four
];

describe("initiation dates are normalised to UTC at ingest", () => {
  it("stores one comparable UTC form for every account time zone", async () => {
    const { fetchPayPalTransactions } = await apiPromise;
    respondWith(MIXED);

    const rows = await fetchPayPalTransactions("TOKEN", 7);

    // Four written forms, one comparable value — and each one demonstrably
    // CHANGED, so a runtime that stopped parsing an offset could not slip by
    // on toUtcIso's pass-through.
    expect(rows.map((r) => r.createdAt)).toEqual([
      "2026-08-01T10:00:00.000Z",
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
        id: "5UP00000DATE0005",
        // The no-colon form PayPal's response examples use.
        initiated: "2026-08-01T03:00:00-0700",
        updated: "2026-08-02T03:00:00-0700",
      }),
    ]);

    const row = at(await fetchPayPalTransactions("TOKEN", 7), 0);

    expect(row.createdAt).toBe("2026-08-01T10:00:00.000Z");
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
    const paged = await withDbEnv(SANDBOX_ENV, async () => {
      await store.replacePayments(rows, "reporting", ["reporting"]);
      return store.getPaymentsPage(10, 0);
    });

    expect(paged).toHaveLength(4);
    // 11:00Z is the newest instant even though its local clock reads earliest.
    const newest = at(paged, 0);
    expect(newest.kind === "transaction" && newest.transactionId).toBe(
      "4UTC0000ZULU0004",
    );
    expect(paged.map((r) => r.createdAt)).toEqual([
      "2026-08-01T11:00:00.000Z",
      "2026-08-01T10:00:00.000Z",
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
    const inRange = await withDbEnv(SANDBOX_ENV, async () => {
      await store.replacePayments(rows, "reporting", ["reporting"]);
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

    const inRange = await withDbEnv(SANDBOX_ENV, async () => {
      await store.replacePayments(rows, "reporting", ["reporting"]);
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

    const inRange = await withDbEnv(SANDBOX_ENV, async () => {
      await store.replacePayments(rows, "reporting", ["reporting"]);
      return store.getPaymentsPage(10, 0, { to: "2026-08-01" });
    });

    expect(inRange).toEqual([]);
  });
});

describe("row keys survive the normalisation", () => {
  it("hashes the RAW initiation date, not the normalised one", async () => {
    const { fetchPayPalTransactions } = await apiPromise;
    // The form PayPal's response examples emit, so the key being pinned is
    // the one real rows already carry.
    const raw = "2026-08-01T03:00:00-0700";
    respondWith([
      detail({ id: "7KEY00000RAW0007", event: "T0006", initiated: raw }),
    ]);

    const row = at(await fetchPayPalTransactions("TOKEN", 7), 0);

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
