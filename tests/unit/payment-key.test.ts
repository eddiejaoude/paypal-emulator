/**
 * Row-key stability (lib/payment-key.ts) — pinned to the byte.
 *
 * A row key is the `/dashboard/payments/<key>` URL and the primary key of the
 * payments mirror. Every constant in the module — the `~` part separator, the
 * `\u001f` tuple separator, the `NA`/`UNKNOWN` stand-ins, the FNV seeds, the
 * 32-char slug cap, the `-` replacement for non-URL-safe characters — is
 * therefore load-bearing: change any one and every saved link and every
 * stored row moves. transaction-identity.test.ts proves the key's
 * PROPERTIES (immutable inputs only, idempotent replay); this file pins its
 * VALUES, so an accidental change to any of those constants is a red test,
 * not a silent re-key.
 *
 * Also here: the exact-duplicate pass compares every mapped field of a row
 * authored without a source fingerprint. Two rows that differ in any one of
 * them are two rows, never one.
 */
import { describe, expect, it } from "vitest";
import { SAMPLE_TRANSACTIONS } from "@/lib/sample-ids";
import { at } from "../support/at";

import {
  orderRowKey,
  toUtcIso,
  transactionRowKey,
  withRowKey,
  withRowKeys,
  type UnkeyedTransaction,
} from "@/lib/payment-key";

const KEY_SHAPE =
  /^[A-Za-z0-9._-]{1,32}~[A-Za-z0-9._-]{1,32}~[0-9a-f]{16}(~\d+)?$/;

describe("transactionRowKey — golden values", () => {
  it("a fully-identified reporting row", () => {
    expect(
      transactionRowKey({
        transactionId: SAMPLE_TRANSACTIONS.completed,
        eventCode: "T0006",
        initiationDate: "2026-08-01T10:00:00+05:30",
        referenceType: "ODR",
        referenceId: SAMPLE_TRANSACTIONS.referencedOrder,
      }),
    ).toBe(`${SAMPLE_TRANSACTIONS.completed}~T0006~a8177c9d833ce1aa`);
  });

  it("a row with only a transaction id — NA stands in for the event code", () => {
    expect(
      transactionRowKey({ transactionId: SAMPLE_TRANSACTIONS.completed }),
    ).toBe(`${SAMPLE_TRANSACTIONS.completed}~NA~fa48ec7da016d4c6`);
    // An empty event code is the same absence.
    expect(
      transactionRowKey({
        transactionId: SAMPLE_TRANSACTIONS.completed,
        eventCode: "",
      }),
    ).toBe(`${SAMPLE_TRANSACTIONS.completed}~NA~fa48ec7da016d4c6`);
  });

  it("a row with no transaction id — UNKNOWN stands in", () => {
    expect(transactionRowKey({ transactionId: "", eventCode: "T0006" })).toBe(
      "UNKNOWN~T0006~286dc8c03d0be00f",
    );
    // Only an EMPTY id takes the fallback; symbols still leave a visible mark.
    expect(
      transactionRowKey({ transactionId: "///", eventCode: "T0006" }).split(
        "~",
      )[0],
    ).toBe("---");
  });

  it("non-URL-safe characters collapse to `-` in the visible part; the hash still sees them", () => {
    expect(
      transactionRowKey({ transactionId: "a/b c+d", eventCode: "T 0006" }),
    ).toBe("a-b-c-d~T-0006~b9d4a5eac89ae311");
    // Two ids that sanitise alike keep distinct keys.
    const a = transactionRowKey({ transactionId: "a/b" });
    const b = transactionRowKey({ transactionId: "a+b" });
    expect(a.split("~")[0]).toBe(b.split("~")[0]);
    expect(a).not.toBe(b);
  });

  it("caps the visible id at 32 characters", () => {
    expect(
      transactionRowKey({
        transactionId: "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcd",
        eventCode: "T0006",
      }),
    ).toBe("ABCDEFGHIJKLMNOPQRSTUVWXYZ012345~T0006~a172b99c7b2ab30f");
  });

  it("zero-pads both halves of the hash to 8 hex chars", () => {
    // Inputs whose high / low 32-bit halves fall below 0x10000000.
    expect(transactionRowKey({ transactionId: "LZ17" })).toBe(
      "LZ17~NA~0c7a8a5afead4f3f",
    );
    expect(transactionRowKey({ transactionId: "LZ13" })).toBe(
      "LZ13~NA~dcfb4c66041eb1cb",
    );
    for (let i = 0; i < 500; i++) {
      expect(transactionRowKey({ transactionId: `LZ${i}` })).toMatch(KEY_SHAPE);
    }
  });

  it("appends the occurrence only above 1", () => {
    expect(
      transactionRowKey({ transactionId: SAMPLE_TRANSACTIONS.completed }, 1),
    ).toBe(`${SAMPLE_TRANSACTIONS.completed}~NA~fa48ec7da016d4c6`);
    expect(
      transactionRowKey({ transactionId: SAMPLE_TRANSACTIONS.completed }, 3),
    ).toBe(`${SAMPLE_TRANSACTIONS.completed}~NA~fa48ec7da016d4c6~3`);
  });

  it("keeps the tuple's field boundaries — a value cannot leak into its neighbour", () => {
    // Same transaction id and event code (so the same visible parts); the
    // date and reference type differ only in where the boundary falls. With a
    // degenerate separator these two would hash alike.
    const a = transactionRowKey({
      transactionId: "T",
      eventCode: "T0006",
      initiationDate: "2026-01-01X",
      referenceType: "",
    });
    const b = transactionRowKey({
      transactionId: "T",
      eventCode: "T0006",
      initiationDate: "2026-01-01",
      referenceType: "X",
    });
    expect(a.split("~").slice(0, 2)).toEqual(b.split("~").slice(0, 2));
    expect(a).not.toBe(b);
  });

  it("treats an absent field and an empty field as the same identity", () => {
    // Fixtures omit fields; API rows may carry "" — both must land on the
    // same row so a fixture-seeded row is found by a later sync.
    expect(transactionRowKey({ transactionId: "T1" })).toBe(
      transactionRowKey({
        transactionId: "T1",
        eventCode: "",
        initiationDate: "",
        referenceType: "",
        referenceId: "",
      }),
    );
  });
});

describe("orderRowKey / toUtcIso", () => {
  it("an order's key is its id, untouched", () => {
    expect(orderRowKey(SAMPLE_TRANSACTIONS.referencedOrder)).toBe(
      SAMPLE_TRANSACTIONS.referencedOrder,
    );
  });

  it("normalises any parseable timestamp to fixed-width UTC", () => {
    expect(toUtcIso("2026-08-01T10:00:00+05:30")).toBe(
      "2026-08-01T04:30:00.000Z",
    );
    expect(toUtcIso("2026-08-01T04:30:00Z")).toBe("2026-08-01T04:30:00.000Z");
    expect(toUtcIso("2026-08-01T04:30:00.999Z")).toBe(
      "2026-08-01T04:30:00.999Z",
    );
  });

  it("passes an unparseable value through rather than inventing a date", () => {
    expect(toUtcIso("not a date")).toBe("not a date");
    expect(toUtcIso("")).toBe("");
  });
});

/** A synthetic reporting row without a source fingerprint. */
function row(overrides: Partial<UnkeyedTransaction> = {}): UnkeyedTransaction {
  return {
    kind: "transaction",
    transactionId: "8XY44556ZZ7788990",
    eventCode: "T0006",
    status: "COMPLETED",
    amount: 25,
    currency: "USD",
    customer: "buyer@example.com",
    createdAt: "2026-08-01T10:00:00.000Z",
    ...overrides,
  };
}

describe("withRowKeys — the exact-duplicate pass sees every mapped field", () => {
  it("drops a byte-identical repeat", () => {
    expect(withRowKeys([row(), row()])).toHaveLength(1);
  });

  it.each([
    ["fee", { fee: -1.03 }, { fee: -0.99 }],
    ["fee present vs absent", { fee: -1.03 }, {}],
    ["refundedAmount", { refundedAmount: 5 }, { refundedAmount: 10 }],
    ["refundedAmount present vs absent", { refundedAmount: 5 }, {}],
    [
      "customerName",
      { customerName: "A. Buyer" },
      { customerName: "B. Buyer" },
    ],
    ["customerName present vs absent", { customerName: "A. Buyer" }, {}],
    [
      "updatedAt",
      { updatedAt: "2026-08-01T10:00:00.000Z" },
      { updatedAt: "2026-08-02T10:00:00.000Z" },
    ],
    [
      "updatedAt present vs absent",
      { updatedAt: "2026-08-01T10:00:00.000Z" },
      {},
    ],
    [
      "status",
      { status: "PENDING" as const },
      { status: "COMPLETED" as const },
    ],
    ["amount", { amount: 25 }, { amount: 25.01 }],
    ["currency", { currency: "USD" }, { currency: "EUR" }],
    ["customer", { customer: "a@example.com" }, { customer: "b@example.com" }],
  ])(
    "keeps both rows when only %s differs (same identity → occurrence suffix)",
    (_label, first, second) => {
      const keyed = withRowKeys([row(first), row(second)]);
      expect(keyed).toHaveLength(2);
      expect(at(keyed, 0).id).toMatch(KEY_SHAPE);
      expect(at(keyed, 1).id).toBe(`${at(keyed, 0).id}~2`);
    },
  );

  it.each([
    [
      "paypalReferenceId",
      { paypalReferenceId: "A" },
      { paypalReferenceId: "B" },
    ],
    ["paypalReferenceId present vs absent", { paypalReferenceId: "A" }, {}],
    [
      "paypalReferenceType",
      { paypalReferenceType: "ODR" },
      { paypalReferenceType: "TXN" },
    ],
    [
      "paypalReferenceType present vs absent",
      { paypalReferenceType: "ODR" },
      {},
    ],
  ])(
    "keeps both rows when only %s differs (different identity → different keys)",
    (_label, first, second) => {
      const keyed = withRowKeys([row(first), row(second)]);
      expect(keyed).toHaveLength(2);
      expect(at(keyed, 0).id.split("~")[2]).not.toBe(
        at(keyed, 1).id.split("~")[2],
      );
      expect(at(keyed, 0).id).not.toMatch(/~\d+$/);
      expect(at(keyed, 1).id).not.toMatch(/~\d+$/);
    },
  );

  it("strips the sourceFingerprint and initiationDateRaw from the keyed row", () => {
    const [keyed] = withRowKeys([
      row({
        sourceFingerprint: '{"transaction_info":{}}',
        initiationDateRaw: "2026-08-01T15:30:00+05:30",
      }),
    ]);
    expect(keyed).not.toHaveProperty("sourceFingerprint");
    expect(keyed).not.toHaveProperty("initiationDateRaw");
  });

  it("withRowKey(row) is withRowKeys([row])[0]", () => {
    expect(withRowKey(row())).toEqual(withRowKeys([row()])[0]);
  });
});
