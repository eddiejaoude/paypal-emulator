import { describe, expect, it } from "vitest";
import {
  fmtCurrencyList,
  fmtDateTimeFull,
  fmtDateTimeMedium,
  fmtDateTimeShort,
  fmtDuration,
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

describe("fmtDuration", () => {
  const START = "2026-09-30T12:00:00.000Z";

  it("switches from milliseconds to seconds at exactly one second", () => {
    expect(fmtDuration(START, "2026-09-30T12:00:00.999Z")).toBe("999ms");
    expect(fmtDuration(START, "2026-09-30T12:00:01.000Z")).toBe("1.0s");
    expect(fmtDuration(START, "2026-09-30T12:00:01.240Z")).toBe("1.2s");
  });

  it("says a run with no end is not finished, in words and never a dash", () => {
    // #578: this lands in a Sync History cell, where a lone dash reads as
    // nothing at all to assistive tech.
    expect(fmtDuration(START, null)).toBe("Not finished");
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

  /**
   * The two timestamps whose rendering differed between engines: the frozen
   * instant the e2e servers run at, and a seeded webhook delivery from the
   * /dashboard/webhooks feed. Node printed "Sep 4, 02:05:38 PM" for the
   * second one while macOS WebKit printed "Sep 4 at 02:05:38 PM" (#133).
   */
  const DIFFERED = ["2026-03-17T14:23:45.000Z", "2026-09-04T13:05:38.000Z"];

  for (const [name, format] of Object.entries(formatters)) {
    it(`${name} emits no non-breaking spaces`, () => {
      const out = format("2025-01-05T14:30:00.000Z");

      expect(out).not.toMatch(/[\u202f\u00a0]/);
      // Still a formatted timestamp, not a stripped one.
      expect(out).toMatch(/(AM|PM)$/);
      expect(out).toContain(" ");
    });
  }

  /**
   * The engine-independent part of the fix. A single Intl.DateTimeFormat
   * asked for a date AND a time delegates the join to CLDR's dateTimeFormat
   * pattern, which macOS WebKit resolves to the `atTime` variant (" at ")
   * where Node and Chromium use ", ". Date-only and time-only skeletons carry
   * no glue pattern, so the expectations below are built from those — the
   * assertion is that the formatter joins them itself, and it holds in any
   * time zone the suite happens to run in.
   */
  const halves = {
    date: new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" }),
    dateWithYear: new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
    }),
    time: new Intl.DateTimeFormat("en-US", {
      hour: "2-digit",
      minute: "2-digit",
    }),
    timeWithSeconds: new Intl.DateTimeFormat("en-US", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }),
  };

  const plain = (s: string) => s.replace(/[\u202f\u00a0]/g, " ");

  const composed = [
    ["fmtDateTimeShort", fmtDateTimeShort, halves.date, halves.time],
    ["fmtDateTimeMedium", fmtDateTimeMedium, halves.dateWithYear, halves.time],
    [
      "fmtTimeWithSeconds",
      fmtTimeWithSeconds,
      halves.date,
      halves.timeWithSeconds,
    ],
    [
      "fmtDateTimeFull",
      fmtDateTimeFull,
      halves.dateWithYear,
      halves.timeWithSeconds,
    ],
  ] as const;

  for (const [name, format, date, time] of composed) {
    it(`${name} joins the date and the time with ", " on every engine`, () => {
      for (const iso of DIFFERED) {
        const at = new Date(iso);
        const expected = plain(`${date.format(at)}, ${time.format(at)}`);

        expect(format(iso)).toBe(expected);
        // CLDR's `atTime` glue, the WebKit spelling that broke hydration.
        expect(format(iso)).not.toContain(" at ");
      }
    });
  }

  it("prints the exact shape both hydrating table pages render", () => {
    // /dashboard/webhooks and /dashboard/requests both render this one, and
    // it is the string React compares across the server and client renders.
    for (const iso of DIFFERED) {
      expect(fmtTimeWithSeconds(iso)).toMatch(
        /^[A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2}:\d{2} (AM|PM)$/,
      );
      expect(fmtDateTimeFull(iso)).toMatch(
        /^[A-Z][a-z]{2} \d{1,2}, \d{4}, \d{2}:\d{2}:\d{2} (AM|PM)$/,
      );
      expect(fmtDateTimeShort(iso)).toMatch(
        /^[A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2} (AM|PM)$/,
      );
      expect(fmtDateTimeMedium(iso)).toMatch(
        /^[A-Z][a-z]{2} \d{1,2}, \d{4}, \d{2}:\d{2} (AM|PM)$/,
      );
    }
  });
});
