import { describe, expect, it } from "vitest";
import {
  classifyComparable,
  comparableTransaction,
  transactionsInComparisonScope,
} from "@/lib/sandbox-comparison";
import type { PaymentTransaction } from "@/types";

const CHECKED_AT = "2026-10-05T12:00:00.000Z";

function transaction(
  id: string,
  overrides: Partial<PaymentTransaction> = {},
): PaymentTransaction {
  return {
    id,
    kind: "transaction",
    transactionId: `TXN-${id}`,
    eventCode: "T0006",
    status: "COMPLETED",
    amount: 10,
    currency: "USD",
    customer: "buyer@example.com",
    createdAt: "2026-10-04T12:00:00.000Z",
    ...overrides,
  };
}

const comparable = (item: PaymentTransaction) => comparableTransaction(item);

describe("sandbox comparison classification", () => {
  it("classifies empty and equal collections as in sync", () => {
    expect(classifyComparable([], []).state).toBe("in-sync");
    const item = comparable(transaction("one"));
    expect(classifyComparable([item], [item])).toMatchObject({
      state: "in-sync",
      localCount: 1,
      remoteCount: 1,
    });
  });

  it("classifies one and many remote additions as local behind", () => {
    const first = comparable(transaction("one"));
    const second = comparable(transaction("two"));
    expect(classifyComparable([], [first]).state).toBe("local-behind");
    expect(classifyComparable([], [first, second])).toMatchObject({
      state: "local-behind",
      remoteOnly: 2,
    });
  });

  it("classifies one and many missing remote rows as local only", () => {
    const first = comparable(transaction("one"));
    const second = comparable(transaction("two"));
    expect(classifyComparable([first], []).state).toBe("local-only");
    expect(classifyComparable([first, second], [])).toMatchObject({
      state: "local-only",
      localOnly: 2,
    });
  });

  it("classifies the same stable id with changed comparable fields as different", () => {
    const local = comparable(transaction("one"));
    const remote = comparable(transaction("one", { amount: 11 }));
    expect(classifyComparable([local], [remote])).toMatchObject({
      state: "different",
      different: 1,
    });
  });

  it("classifies simultaneous local-only and remote-only identities as different", () => {
    const local = comparable(transaction("local"));
    const remote = comparable(transaction("remote"));
    expect(classifyComparable([local], [remote]).state).toBe("different");
  });
});

describe("transaction comparison scope", () => {
  it("excludes an out-of-window transaction before comparison", () => {
    const rows = transactionsInComparisonScope(
      [
        transaction("inside"),
        transaction("outside", { createdAt: "2026-09-01T12:00:00.000Z" }),
      ],
      { days: 7, filters: {}, checkedAt: CHECKED_AT },
    );
    expect(rows.map((row) => row.id)).toEqual(["inside"]);
  });

  it("applies the same status, type, and currency filters as Transaction Search", () => {
    const rows = transactionsInComparisonScope(
      [
        transaction("match"),
        transaction("status", { status: "PENDING" }),
        transaction("type", { eventCode: "T1107" }),
        transaction("currency", { currency: "EUR" }),
      ],
      {
        days: 7,
        filters: { status: "S", type: "T0006", currency: "USD" },
        checkedAt: CHECKED_AT,
      },
    );
    expect(rows.map((row) => row.id)).toEqual(["match"]);
  });

  it.each(["X", "toString"])(
    "keeps no local rows for the undocumented status code %s",
    (status) => {
      const rows = transactionsInComparisonScope(
        [
          transaction("completed"),
          transaction("pending", { status: "PENDING" }),
        ],
        { days: 7, filters: { status }, checkedAt: CHECKED_AT },
      );
      expect(rows).toEqual([]);
    },
  );
});
