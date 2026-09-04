/**
 * PayPal's sandbox test cards as data, and the four lookups every emulator
 * response goes through (#183).
 *
 * The module had zero references under tests/ or e2e/, so nothing pinned the
 * parts that are easy to get subtly wrong:
 *
 *   • the documented table has to WIN over issuer-prefix inference.
 *     `3636500000000260` is JCB in PayPal's own table, but its `36` prefix
 *     infers DINERS — an emulator that inferred first would report a brand
 *     PayPal does not report for that number.
 *   • the prefix rules are ORDERED, and three of them overlap on `3`
 *     (`3[47]` AMEX, `3[0689]` DINERS, `35` JCB) and four on `5`/`6`.
 *     Reordering them silently changes the answer.
 *   • `cardBrandFor` must never answer "no brand": PayPal sends one for every
 *     card it accepts, so the floor is the literal `UNKNOWN` brand.
 *   • the rejection triggers are exact and case-sensitive — `ccreject-refused`
 *     is a cardholder called that, not a refusal.
 *
 * Sources: https://developer.paypal.com/tools/sandbox/card-testing/ and
 * https://developer.paypal.com/v5/expanded/3d-secure/test-scenarios
 */
import { describe, expect, it } from "vitest";
import {
  cardBrandFor,
  lastDigitsOf,
  rejectionTriggerFor,
  testCardFor,
  REJECTION_TRIGGERS,
  SUCCESS_TEST_CARDS,
  TEST_CARDS,
  THREE_DS_TEST_CARDS,
  type CardBrand,
} from "@/lib/test-cards";
import { at } from "../support/at";

describe("the card tables", () => {
  it("is the two tables concatenated, with no number appearing twice", () => {
    expect(TEST_CARDS).toHaveLength(
      SUCCESS_TEST_CARDS.length + THREE_DS_TEST_CARDS.length,
    );
    // Every helper looks a card up in a by-number map, so a duplicated number
    // would silently drop whichever row was declared first.
    const numbers = TEST_CARDS.map((card) => card.number);
    expect(new Set(numbers).size).toBe(numbers.length);
  });

  it("resolves every documented card by its own number", () => {
    for (const card of TEST_CARDS) {
      expect(testCardFor(card.number)).toEqual(card);
    }
  });

  it("carries a 3D Secure outcome on exactly the 3DS rows", () => {
    // The two tables mean different things to a caller: a plain success card
    // must not come back with an authentication_result to echo.
    for (const card of SUCCESS_TEST_CARDS) {
      expect(card.threeDSecure).toBeUndefined();
    }
    for (const card of THREE_DS_TEST_CARDS) {
      expect(card.threeDSecure).toBeDefined();
    }
  });
});

describe("testCardFor", () => {
  it("matches a number written with spaces or hyphens", () => {
    // A request may send the number formatted; the tables spell it in digits.
    expect(testCardFor("4012 8888 8888 1881")?.brand).toBe("VISA");
    expect(testCardFor("4012-8888-8888-1881")?.brand).toBe("VISA");
  });

  it("answers null for a number PayPal does not document", () => {
    expect(testCardFor("4111111111111111")).toBeNull();
    expect(testCardFor("")).toBeNull();
  });

  it("does not match a documented number by prefix alone", () => {
    // The lookup is exact: a longer or shorter run of the same digits is a
    // different card, not the documented one.
    expect(testCardFor("401288888888188")).toBeNull();
    expect(testCardFor("40128888888818810")).toBeNull();
  });
});

describe("cardBrandFor", () => {
  it("reports the documented brand for a documented number", () => {
    for (const card of TEST_CARDS) {
      expect(cardBrandFor(card.number)).toBe(card.brand);
    }
  });

  it("prefers the documented brand over what the prefix would infer", () => {
    // PayPal's table calls 3636500000000260 JCB. The `36` prefix infers
    // DINERS, which is what an unlisted 36xx number gets.
    expect(testCardFor("3636500000000260")?.brand).toBe("JCB");
    expect(cardBrandFor("3636500000000260")).toBe("JCB");
    expect(cardBrandFor("3636509999999999")).toBe("DINERS");
  });

  it.each<[string, CardBrand]>([
    // One unlisted number per rule, in the order the rules are tried. The
    // overlapping ones are the point: 34/37 must beat 3[0689], 35 must not be
    // read as DINERS, and 62 must not be read as DISCOVER.
    ["4111111111111111", "VISA"],
    ["341111111111111", "AMEX"],
    ["371111111111111", "AMEX"],
    ["30111111111111", "DINERS"],
    ["36111111111111", "DINERS"],
    ["38111111111111", "DINERS"],
    ["39111111111111", "DINERS"],
    ["3511111111111111", "JCB"],
    ["6011111111111111", "DISCOVER"],
    ["6411111111111111", "DISCOVER"],
    ["6511111111111111", "DISCOVER"],
    ["6211111111111111", "CHINA_UNION_PAY"],
    ["5111111111111111", "MASTERCARD"],
    ["5511111111111111", "MASTERCARD"],
    ["2221111111111111", "MASTERCARD"],
    ["2711111111111111", "MASTERCARD"],
    ["5011111111111111", "MAESTRO"],
    ["5611111111111111", "MAESTRO"],
    ["5911111111111111", "MAESTRO"],
    ["6311111111111111", "MAESTRO"],
    ["6711111111111111", "MAESTRO"],
  ])("infers %s as %s from its issuer prefix", (number, brand) => {
    expect(cardBrandFor(number)).toBe(brand);
  });

  it("falls back to the UNKNOWN brand rather than no brand", () => {
    // Never undefined: an absent field would teach an integration to expect
    // something production always sends.
    expect(cardBrandFor("9999999999999999")).toBe("UNKNOWN");
    expect(cardBrandFor("1234567890123456")).toBe("UNKNOWN");
    expect(cardBrandFor("")).toBe("UNKNOWN");
  });

  it("ignores formatting when inferring from the prefix", () => {
    expect(cardBrandFor("4111 1111 1111 1111")).toBe("VISA");
  });
});

describe("lastDigitsOf", () => {
  it("keeps the four digits PayPal echoes back, and no separators", () => {
    expect(lastDigitsOf("4012 8888 8888 1881")).toBe("1881");
    expect(lastDigitsOf("371449635398431")).toBe("8431");
  });

  it("returns everything it has when there are fewer than four digits", () => {
    expect(lastDigitsOf("881")).toBe("881");
    expect(lastDigitsOf("")).toBe("");
  });

  it("never leaks a digit beyond the last four", () => {
    const number = "4012888888881881";
    const shown = lastDigitsOf(number);
    expect(shown).toHaveLength(4);
    expect(number.endsWith(shown)).toBe(true);
    expect(number.startsWith(shown)).toBe(false);
  });
});

describe("rejectionTriggerFor", () => {
  it("finds the trigger whichever field carries it", () => {
    // PayPal reads it from the card's name OR its first address line.
    expect(rejectionTriggerFor(["CCREJECT-REFUSED"])?.responseCode).toBe(
      "0500",
    );
    expect(rejectionTriggerFor([undefined, "CCREJECT-EC"])?.responseCode).toBe(
      "5400",
    );
  });

  it("resolves every documented trigger to its own response code", () => {
    for (const entry of REJECTION_TRIGGERS) {
      expect(rejectionTriggerFor([entry.trigger])).toEqual(entry);
    }
  });

  it("takes the first field that carries a trigger", () => {
    const found = rejectionTriggerFor(["CCREJECT-IF", "CCREJECT-LS"]);
    expect(found?.description).toBe("INSUFFICIENT_FUNDS");
  });

  it("skips empty and absent fields instead of matching on them", () => {
    // "" is a real value a request sends for an omitted address line; it must
    // not be treated as a candidate.
    expect(rejectionTriggerFor([undefined, "", "CCREJECT-SF"])?.trigger).toBe(
      "CCREJECT-SF",
    );
    expect(rejectionTriggerFor([])).toBeNull();
    expect(rejectionTriggerFor([undefined, ""])).toBeNull();
  });

  it("matches exactly and case-sensitively", () => {
    const trigger = at(REJECTION_TRIGGERS, 0).trigger;
    expect(rejectionTriggerFor([trigger.toLowerCase()])).toBeNull();
    expect(rejectionTriggerFor([` ${trigger}`])).toBeNull();
    expect(rejectionTriggerFor([`Mr ${trigger}`])).toBeNull();
  });

  it("answers null for an ordinary cardholder name", () => {
    expect(rejectionTriggerFor(["Ada Lovelace"])).toBeNull();
  });
});
