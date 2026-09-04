/**
 * The SYNC path's row keying — fetchPayPalTransactions end to end, with only
 * the HTTP layer mocked.
 *
 * The unit tests in transaction-identity.test.ts pin the key function itself.
 * These pin the thing that actually calls it: keying has to happen ONCE over
 * the whole paginated response, because
 *
 *   - occurrence numbering is only consistent if it sees every row, and
 *   - a paging overlap puts the two copies of one row on DIFFERENT pages, so
 *     per-page reconciliation would never see them together.
 *
 * The canned responses are SYNTHETIC. Two rows under one transaction_id is a
 * case PayPal documents ("The response can list two transactions with the
 * same ID"); the particular event-code pairs are illustrative, not a claim
 * about which codes co-occur. Event codes are used as documented labels only
 * (T0006 "Express Checkout payment", T0107 "Payment fee").
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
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

const apiPromise = import("@/lib/paypal-api");

/** One `transaction_details` entry, with the fields the mapper reads. */
function detail(over: {
  id: string;
  event: string;
  status?: string;
  value?: string;
  initiated?: string;
  updated?: string;
  /** Fills `transaction_subject`, a field Studio does NOT map. */
  subject?: string;
}) {
  return {
    transaction_info: {
      transaction_id: over.id,
      transaction_event_code: over.event,
      transaction_status: over.status ?? "S",
      transaction_amount: {
        value: over.value ?? "50.00",
        currency_code: "USD",
      },
      transaction_initiation_date: over.initiated ?? "2026-08-01T10:00:00+0000",
      transaction_updated_date: over.updated ?? "2026-08-01T10:00:00+0000",
      ...(over.subject ? { transaction_subject: over.subject } : {}),
    },
    payer_info: { email_address: "buyer@example.com" },
  };
}

/** Queue one response per page; the fetcher follows `total_pages`. */
function respondWithPages(pages: ReturnType<typeof detail>[][]) {
  hoisted.paypalRequest.mockReset();
  pages.forEach((transaction_details) => {
    hoisted.paypalRequest.mockResolvedValueOnce({
      data: { transaction_details, total_pages: pages.length },
      status: 200,
      headers: {},
    });
  });
}

beforeEach(() => {
  hoisted.paypalRequest.mockReset();
});

describe("fetchPayPalTransactions row keys", () => {
  it("keeps two rows that share a transaction id, across a page boundary", async () => {
    const { fetchPayPalTransactions } = await apiPromise;
    // The pair is deliberately SPLIT across pages: keying per page would let
    // each copy think it was the first occurrence of its identity.
    respondWithPages([
      [detail({ id: "8XY44556ZZ7788990", event: "T0006", value: "120.00" })],
      [detail({ id: "8XY44556ZZ7788990", event: "T0107", value: "-4.08" })],
    ]);

    const rows = await fetchPayPalTransactions("TOKEN", 31);

    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.id)).size).toBe(2);
    expect(rows.map((r) => r.transactionId)).toEqual([
      "8XY44556ZZ7788990",
      "8XY44556ZZ7788990",
    ]);
    expect(rows.map((r) => r.eventCode)).toEqual(["T0006", "T0107"]);
  });

  it("drops a row a paging overlap returned twice", async () => {
    const { fetchPayPalTransactions } = await apiPromise;
    const repeated = detail({ id: "1AA00000BB1111111", event: "T0006" });
    respondWithPages([
      [repeated, detail({ id: "2BB00000CC2222222", event: "T0006" })],
      // Transaction Search can re-serve a row on the next page when the
      // account's data shifts mid-fetch.
      [repeated, detail({ id: "3CC00000DD3333333", event: "T0006" })],
    ]);

    const rows = await fetchPayPalTransactions("TOKEN", 31);

    expect(rows.map((r) => r.transactionId)).toEqual([
      "1AA00000BB1111111",
      "2BB00000CC2222222",
      "3CC00000DD3333333",
    ]);
  });

  it("keeps two rows that differ only in a field Studio does not map", async () => {
    const { fetchPayPalTransactions } = await apiPromise;
    // Identical in every field Studio maps — id, event code, status, amount,
    // dates, payer — but distinct at source. Judging repeats on the mapped
    // subset would silently merge them; the source fingerprint keeps them
    // apart.
    respondWithPages([
      [
        detail({ id: "6EE00000FF5555555", event: "T0006", subject: "Rent A" }),
        detail({ id: "6EE00000FF5555555", event: "T0006", subject: "Rent B" }),
      ],
    ]);

    const rows = await fetchPayPalTransactions("TOKEN", 31);

    expect(rows).toHaveLength(2);
    expect(at(rows, 1).id).toBe(`${at(rows, 0).id}~2`);
    // The fingerprint is reconciliation input, not row data — it must never
    // ride along into storage (raw archives JSON.stringify the row).
    expect(rows[0]).not.toHaveProperty("sourceFingerprint");
  });

  it("numbers rows the immutable fields cannot separate", async () => {
    const { fetchPayPalTransactions } = await apiPromise;
    // Same id, same event code, same initiation date, no reference pair —
    // nothing documented tells them apart, but the amounts differ, so they
    // are two rows and must not be merged.
    respondWithPages([
      [
        detail({ id: "4DD00000EE4444444", event: "T0006", value: "10.00" }),
        detail({ id: "4DD00000EE4444444", event: "T0006", value: "25.00" }),
      ],
    ]);

    const rows = await fetchPayPalTransactions("TOKEN", 31);

    expect(rows).toHaveLength(2);
    expect(at(rows, 1).id).toBe(`${at(rows, 0).id}~2`);
    expect(rows.map((r) => r.amount)).toEqual([10, 25]);
  });

  it("gives a row the same key after its status and updated date change", async () => {
    const { fetchPayPalTransactions } = await apiPromise;

    // Sync 1: PayPal reports the row pending, updated at 10:00.
    respondWithPages([
      [
        detail({
          id: "7LC00000CYCLE0001",
          event: "T0006",
          status: "P",
          initiated: "2026-08-06T08:00:00+0000",
          updated: "2026-08-06T08:00:00+0000",
        }),
      ],
    ]);
    const pending = at(await fetchPayPalTransactions("TOKEN", 31), 0);

    // Sync 2: the same row, now successful and restated a day later.
    respondWithPages([
      [
        detail({
          id: "7LC00000CYCLE0001",
          event: "T0006",
          status: "S",
          initiated: "2026-08-06T08:00:00+0000",
          updated: "2026-08-07T11:30:00+0000",
        }),
      ],
    ]);
    const settled = at(await fetchPayPalTransactions("TOKEN", 31), 0);

    expect(pending.status).toBe("PENDING");
    expect(settled.status).toBe("COMPLETED");
    // The point of the whole design: an update is an update, not a new row.
    expect(settled.id).toBe(pending.id);
    // The mutable date is still stored — just not keyed on, and normalised
    // to UTC at ingest like every reporting timestamp (see
    // transaction-search-query.test.ts).
    expect(settled.updatedAt).toBe("2026-08-07T11:30:00.000Z");
  });

  it("is idempotent — the same response keys identically every time", async () => {
    const { fetchPayPalTransactions } = await apiPromise;
    const pages = [
      [
        detail({ id: "8XY44556ZZ7788990", event: "T0006", value: "120.00" }),
        detail({ id: "8XY44556ZZ7788990", event: "T0107", value: "-4.08" }),
      ],
    ];

    respondWithPages(pages);
    const first = await fetchPayPalTransactions("TOKEN", 31);
    respondWithPages(pages);
    const second = await fetchPayPalTransactions("TOKEN", 31);

    expect(second).toEqual(first);
  });
});
