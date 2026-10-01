/**
 * The shared money vocabulary (lib/money.ts).
 *
 * lib/money holds the one declaration of what Studio accepts as a currency
 * code (#545): the Server Actions, the emulator's 400 rules, the MCP tools,
 * the Transaction Search filters and the catalog all test against its
 * CURRENCY_CODE, so this table is the contract every one of those sites
 * inherits, except Invoicing v2's `detail.currency_code`. That one rule
 * passes its own case-insensitive INVOICE_CURRENCY_CODE
 * (lib/emulator/handlers/invoicing.ts), measured accepting "usd" in sandbox
 * (PR #259, #265), so the `refuses "usd"` row below does not describe it.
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
