import { describe, expect, it } from "vitest";
import { mapTransactionStatus } from "@/lib/transaction-status";

describe("mapTransactionStatus", () => {
  it("maps PayPal Transaction Search's documented codes", () => {
    expect(mapTransactionStatus("S")).toBe("COMPLETED");
    expect(mapTransactionStatus("P")).toBe("PENDING");
    expect(mapTransactionStatus("D")).toBe("DECLINED");
    expect(mapTransactionStatus("V")).toBe("REFUNDED");
  });

  it("regression: D (denied) must not fall through to PENDING", () => {
    // The old map had no D entry, so denied transactions rendered as pending.
    expect(mapTransactionStatus("D")).not.toBe("PENDING");
  });

  it("regression: V means reversed/refunded, not voided", () => {
    expect(mapTransactionStatus("V")).not.toBe("VOIDED");
  });

  it("falls back to PENDING for unknown codes", () => {
    expect(mapTransactionStatus("")).toBe("PENDING");
    expect(mapTransactionStatus("X")).toBe("PENDING");
    // F and T were invented codes the old map claimed existed
    expect(mapTransactionStatus("F")).toBe("PENDING");
    expect(mapTransactionStatus("T")).toBe("PENDING");
  });

  // The map is an object literal, so a bare index found Object's own members:
  // "toString" came back as a function, not a TransactionStatus (#719).
  it.each(["constructor", "toString", "__proto__", "hasOwnProperty"])(
    "boundary: %s, a key every object inherits, is an unknown code",
    (code) => {
      expect(mapTransactionStatus(code)).toBe("PENDING");
    },
  );
});
