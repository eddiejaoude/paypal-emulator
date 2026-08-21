import { describe, expect, it } from "vitest";
import { fmtCurrencyList } from "@/lib/format";

describe("fmtCurrencyList", () => {
  it("renders one amount per currency, never a cross-currency sum", () => {
    const out = fmtCurrencyList([
      { currency: "USD", total: 1234 },
      { currency: "EUR", total: 56 },
    ]);
    expect(out).toContain("1,234");
    expect(out).toContain("56");
    expect(out).toContain(" + ");
  });

  it("renders a zero in the fallback currency for an empty list", () => {
    expect(fmtCurrencyList([])).toBe("$0.00");
  });
});
