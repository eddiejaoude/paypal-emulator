import { describe, expect, it } from "vitest";
import {
  fmtCurrencyList,
  fmtDateTimeFull,
  fmtDateTimeMedium,
  fmtDateTimeShort,
  fmtTimeWithSeconds,
} from "@/lib/format";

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

describe("the timestamp formatters", () => {
  /**
   * ICU 72 moved the separator before AM/PM to U+202F and engines disagree
   * about when they adopted it: Node and Chromium emit the narrow no-break
   * space, WebKit emits a plain one. The same timestamp is formatted on the
   * server and again during hydration, so that invisible character is a text
   * mismatch — React #418 on three dashboard pages in Safari, which is what
   * the WebKit project found (#80). Every formatter must therefore emit plain
   * ASCII spaces, whatever ICU hands back.
   */
  const formatters = {
    fmtDateTimeShort,
    fmtDateTimeMedium,
    fmtTimeWithSeconds,
    fmtDateTimeFull,
  };

  for (const [name, format] of Object.entries(formatters)) {
    it(`${name} emits no non-breaking spaces`, () => {
      const out = format("2025-01-05T14:30:00.000Z");

      expect(out).not.toMatch(/[\u202f\u00a0]/);
      // Still a formatted timestamp, not a stripped one.
      expect(out).toMatch(/(AM|PM)$/);
      expect(out).toContain(" ");
    });
  }
});
