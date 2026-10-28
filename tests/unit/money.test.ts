/**
 * The shared money vocabulary (lib/money.ts).
 *
 * lib/money holds the one declaration of what PayPal Emulator accepts as a currency
 * code (#545): the Server Actions, the emulator's 400 rules, the MCP tools,
 * the Transaction Search filters and the catalog all test against its
 * CURRENCY_CODE, so this table is the contract every one of those sites
 * inherits, except the fields sandbox was measured taking "usd" on
 * (Invoicing v2's `detail.currency_code`, PR #259 and #265; the Orders v2
 * breakdown and item money, #741). Those pass the case-blind
 * CURRENCY_CODE_ANY_CASE instead, and the Orders v2 unit's own amount the
 * wider CURRENCY_CODE_ANY_TEXT (#763), so the `refuses "usd"` row below
 * describes none of them.
 * Three upper-case letters and nothing more: not a supported currency list,
 * and nothing that is not a string.
 *
 * It also pins the one currency exponent table (#839): HUF, JPY and TWD take
 * no decimal places, every other code two. currencyExponent, toMinorUnits,
 * fitsCurrencyExponent and formatWireValue are tested here; the catalog and
 * plan wire tests only exercise them through their callers. So are the
 * ISO-4217 list, the codes with no minor unit and the Orders v2 unit
 * amount's 400 pattern (#763), which the find-eligible-methods handler is
 * to reuse (#703).
 */
import { describe, expect, it } from "vitest";
import {
  CURRENCY_CODE_ANY_TEXT,
  currencyExponent,
  fitsCurrencyExponent,
  formatWireValue,
  hasMinorUnit,
  isCurrencyCode,
  isIsoCurrencyCode,
  ISO_CURRENCY_CODES,
  toMinorUnits,
} from "@/lib/money";

describe("isIsoCurrencyCode", () => {
  it("holds the 232 codes sandbox accepted on find-eligible-methods (#703)", () => {
    expect(Object.keys(ISO_CURRENCY_CODES)).toHaveLength(232);
  });

  it.each(["USD", "EUR", "JPY", "INR", "DEM", "XAU", "XXX", "ZWR", "ADP"])(
    "happy path: knows %s",
    (code) => {
      expect(isIsoCurrencyCode(code)).toBe(true);
    },
  );

  it.each(["usd", "Usd", "xau"])("boundary: knows %s in any case", (code) => {
    expect(isIsoCurrencyCode(code)).toBe(true);
  });

  it.each(["XAD", "XYZ", "BTC", "UYW", "xyz", "US1", "", "USDD"])(
    "boundary: does not know %o",
    (code) => {
      expect(isIsoCurrencyCode(code)).toBe(false);
    },
  );
});

describe("hasMinorUnit", () => {
  it.each(["USD", "JPY", "HUF", "EUR"])(
    "happy path: %s has a minor unit, even with an exponent of 0",
    (code) => {
      expect(hasMinorUnit(code)).toBe(true);
    },
  );

  it.each([
    ..."XAG XAU XBA XBB XBC XBD XDR XFO XFU XPD XPT XSU XTS XUA XXX".split(" "),
    "xau",
  ])("boundary: %s has none", (code) => {
    expect(hasMinorUnit(code)).toBe(false);
  });
});

describe("CURRENCY_CODE_ANY_TEXT", () => {
  it.each(["USD", "usd", "us1", "US$", "U D", "XYZ", "€€€"])(
    "happy path: passes %o to the 422 rules",
    (code) => {
      expect(CURRENCY_CODE_ANY_TEXT.test(code)).toBe(true);
    },
  );

  it.each(["   ", "\t\t\t", "", "US", "USDD"])(
    "boundary: refuses %o",
    (code) => {
      expect(CURRENCY_CODE_ANY_TEXT.test(code)).toBe(false);
    },
  );
});

describe("isCurrencyCode", () => {
  it.each(["USD", "EUR", "GBP", "JPY", "HUF"])("accepts %s", (code) => {
    expect(isCurrencyCode(code)).toBe(true);
  });

  it.each(["usd", "Usd", "US", "USDD", "US1", "US ", "", " USD", "US$"])(
    "refuses %o",
    (code) => {
      expect(isCurrencyCode(code)).toBe(false);
    },
  );

  it.each([undefined, null, 840, ["USD"]])("refuses %o", (value) => {
    expect(isCurrencyCode(value)).toBe(false);
  });
});

/**
 * The currency exponent table (#839): PayPal's currency codes page marks HUF,
 * JPY and TWD as taking no decimals, and every other code two.
 */
describe("currencyExponent", () => {
  it.each([
    ["USD", 2],
    ["EUR", 2],
    ["GBP", 2],
    ["JPY", 0],
    ["HUF", 0],
    ["TWD", 0],
  ])("gives %s %i decimal places", (code, exponent) => {
    expect(currencyExponent(code)).toBe(exponent);
  });

  it.each([
    ["jpy", 0],
    ["Huf", 0],
    ["usd", 2],
  ])(
    "boundary: reads the lower-case %s like its upper-case code",
    (code, exponent) => {
      expect(currencyExponent(code)).toBe(exponent);
    },
  );

  it("boundary: gives a code PayPal does not list the default two", () => {
    expect(currencyExponent("XYZ")).toBe(2);
  });
});

describe("toMinorUnits", () => {
  it.each([
    [19.99, "USD", 1999],
    [0.1 + 0.2, "USD", 30],
    [1000, "JPY", 1000],
    [0, "USD", 0],
  ])("counts %s %s as %i minor units", (amount, currency, minor) => {
    expect(toMinorUnits(amount, currency)).toBe(minor);
  });

  it("boundary: a parsed wire value lands on the same count as the typed one", () => {
    expect(toMinorUnits(Number.parseFloat("19.99"), "USD")).toBe(
      toMinorUnits(19.99, "USD"),
    );
    expect(toMinorUnits(Number.parseFloat("1000.00"), "JPY")).toBe(
      toMinorUnits(1000, "JPY"),
    );
  });
});

describe("fitsCurrencyExponent", () => {
  it.each([
    [19.99, "USD"],
    [0.01, "USD"],
    [0, "USD"],
    [1000, "JPY"],
    [0, "JPY"],
  ])("accepts %s %s", (amount, currency) => {
    expect(fitsCurrencyExponent(amount, currency)).toBe(true);
  });

  it.each([
    [19.999, "USD"],
    [0.001, "USD"],
    [1e-7, "USD"],
    [1000.5, "JPY"],
    [0.1, "TWD"],
    [Number.NaN, "USD"],
    [Number.POSITIVE_INFINITY, "USD"],
  ])(
    "boundary: refuses %s %s, finer than the currency holds",
    (amount, currency) => {
      expect(fitsCurrencyExponent(amount, currency)).toBe(false);
    },
  );
});

describe("formatWireValue", () => {
  it.each([
    [19.99, "USD", "19.99"],
    [20, "EUR", "20.00"],
    [1000, "JPY", "1000"],
    [4990, "HUF", "4990"],
    [0, "USD", "0.00"],
    [0, "TWD", "0"],
  ])("writes %s %s as %o", (amount, currency, wire) => {
    expect(formatWireValue(amount, currency)).toBe(wire);
  });
});
