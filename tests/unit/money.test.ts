/**
 * The shared money vocabulary (lib/money.ts).
 *
 * lib/money holds the one declaration of what Studio accepts as a currency
 * code (#545): the Server Actions, the emulator's 400 rules, the MCP tools,
 * the Transaction Search filters and the catalog all test against its
 * CURRENCY_CODE, so this table is the contract every one of those sites
 * inherits, except the fields sandbox was measured taking "usd" on
 * (Invoicing v2's `detail.currency_code`, PR #259 and #265; the Orders v2
 * amount, breakdown and item money, #741). Those pass the case-blind
 * CURRENCY_CODE_ANY_CASE instead, so the `refuses "usd"` row below does not
 * describe them.
 * Three upper-case letters and nothing more: not a supported currency list,
 * and nothing that is not a string.
 */
import { describe, expect, it } from "vitest";
import { isCurrencyCode } from "@/lib/money";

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
