/**
 * Money arithmetic and vocabulary shared by the dashboard, the Server Actions,
 * the emulator, the MCP tools and the catalog.
 *
 * Amounts are stored as REAL, so any sum or difference of them is binary
 * floating point: 149.99 + 89.00 + 59.00 lands a fraction of a cent off. Every
 * figure computed in JS is therefore rounded back to the currency's minor
 * units before anyone stores, compares or publishes it.
 *
 * This is a floor, not a fix for the representation: storing minor units as
 * INTEGER is the real answer, and it is a migration of every amount column
 * and every writer. What this guarantees is narrower and worth having on its
 * own: no unrounded float reaches a caller.
 *
 * Deliberately free of imports, so a module on either side of the
 * server/client boundary (the emulator's wire builders included) can use it
 * without pulling in the store, and so can the pure MCP modules, whose lint
 * rule allows it as a leaf (eslint.config.mjs).
 */

/**
 * Round a money figure to two decimal places: the most minor units any
 * currency PayPal Emulator handles carries (see {@link currencyExponent}), so the
 * result is never finer than PayPal can hold.
 *
 * The one place that knowledge lives (#526), so a caller can never publish
 * `189.99999999999997`.
 */
export function roundMinorUnits(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * The currencies whose PayPal exponent is not the default two decimal
 * places. PayPal's currency codes page marks HUF, JPY and TWD "This currency
 * does not support decimals. If you pass a decimal amount, an error occurs."
 * (https://developer.paypal.com/api/rest/reference/currency-codes/, note 1),
 * and every other code it lists takes two. Sandbox answers 422
 * DECIMALS_NOT_SUPPORTED to a JPY `"12.3"` on Orders v2 (#811), to a JPY
 * `"10.5"` capture refund (#912) and to a JPY `"10.5"` authorization
 * capture (#968).
 */
const CURRENCY_EXPONENT: Readonly<Record<string, number>> = {
  HUF: 0,
  JPY: 0,
  TWD: 0,
};

/** Two decimal places: every currency PayPal lists outside the table above. */
const DEFAULT_CURRENCY_EXPONENT = 2;

/**
 * How many decimal places PayPal allows in an amount of this currency: 0 for
 * HUF, JPY and TWD, 2 for every other code (#839). Case blind, because some
 * PayPal fields take a lower-case code (see CURRENCY_CODE_ANY_CASE) and
 * `"jpy"` is still yen.
 *
 * The one exponent table: the catalog's parse rule, the plan wire values,
 * the catalog diff's price comparison and the emulator's
 * DECIMALS_NOT_SUPPORTED rule on Orders v2, the capture refund and the
 * authorization capture (`zeroExponentDecimals` in
 * lib/emulator/order-amount.ts) all read it, and so should any other site
 * that needs a currency's precision. A code with no minor unit at all
 * (`XAU`) answers the default here, because there is no exponent to give
 * it; {@link hasMinorUnit} says which those are, and no amount in one is
 * valid.
 */
export function currencyExponent(currency: string): number {
  return CURRENCY_EXPONENT[currency.toUpperCase()] ?? DEFAULT_CURRENCY_EXPONENT;
}

/**
 * The ISO-4217 codes with no minor unit at all: precious metals, bond
 * units, SDRs, the testing code and "no currency". Exactly the codes whose
 * `java.util.Currency.getDefaultFractionDigits()` is -1 on OpenJDK, whose
 * code list is sandbox's (ISO_CURRENCY_CODES below).
 */
const NO_MINOR_UNIT: Readonly<Record<string, true>> = Object.fromEntries(
  "XAG XAU XBA XBB XBC XBD XDR XFO XFU XPD XPT XSU XTS XUA XXX"
    .split(" ")
    .map((code) => [code, true]),
);

/**
 * False for a code with no minor unit (NO_MINOR_UNIT above), which PayPal
 * takes no amount in: sandbox refuses `XAU` and `XXX` `"10"`, a value with
 * no decimals at all, with DECIMALS_NOT_SUPPORTED on Orders v2 create (#763,
 * credentialed, 2026-10-02). The other 13 are read the same way by
 * inference from the `java.util.Currency` set, not measured. Case blind,
 * like {@link currencyExponent}.
 */
export function hasMinorUnit(currency: string): boolean {
  return NO_MINOR_UNIT[currency.toUpperCase()] !== true;
}

/**
 * An amount as an integer count of the currency's minor units: cents for
 * USD, yen for JPY. Rounded half away from zero for positive amounts
 * (`Math.round`), once, here, so two amounts are compared by the same rule
 * everywhere: `toMinorUnits(19.99, "USD")` is 1999 whether the 19.99 was
 * typed or parsed back from PayPal's `"19.99"`.
 */
export function toMinorUnits(amount: number, currency: string): number {
  return Math.round(amount * 10 ** currencyExponent(currency));
}

/**
 * True when the amount is finite and has no more decimal places than the
 * currency allows, so PayPal can hold it exactly: 19.99 USD and 1000 JPY
 * are, 19.999 USD and 1000.5 JPY are not. Tested by a round trip through
 * minor units rather than by counting digits, because `String(1e-7)` is
 * `"1e-7"`. NaN never round-trips; Infinity does, so it is refused by name.
 */
export function fitsCurrencyExponent(
  amount: number,
  currency: string,
): boolean {
  const scale = 10 ** currencyExponent(currency);
  return (
    Number.isFinite(amount) && Math.round(amount * scale) / scale === amount
  );
}

/**
 * The `value` string PayPal's money object carries for this amount: two
 * decimals for USD (`"19.99"`), none for JPY (`"1000"`). Callers pass an
 * amount {@link fitsCurrencyExponent} accepts; a finer one is rounded by
 * `toFixed`, which is the drift #839 is about.
 */
export function formatWireValue(amount: number, currency: string): string {
  return amount.toFixed(currencyExponent(currency));
}

/**
 * ISO-4217 as PayPal wants it: three upper-case letters.
 *
 * The one declaration of what PayPal Emulator accepts as a currency code (#545). The
 * Server Actions, the emulator's 400 rules (and the 422 find-eligible-methods
 * answers, #619), the MCP tools (which also advertise it as a JSON Schema
 * `pattern`), the Transaction Search filters and the catalog all test
 * against this instance, so a change to the rule lands everywhere at once,
 * with the measured exceptions that pass CURRENCY_CODE_ANY_CASE or
 * CURRENCY_CODE_ANY_TEXT below instead. No `g` flag, so the instance is
 * stateless and safe to share.
 */
export const CURRENCY_CODE = /^[A-Z]{3}$/;

/**
 * Three letters in either case: the 400 rule for the PayPal fields sandbox
 * was measured taking a lower-case code on, and nowhere else.
 *
 *   - Invoicing v2 `detail.currency_code`: 201 to `"usd"` (PR #259, #265).
 *   - Orders v2 `amount.breakdown.*`, `items[].unit_amount` and
 *     `items[].tax`: 201 to `"usd"` and `"Usd"`, on create and on a patched
 *     amount, every one read back upper-cased (#741, 2026-10-02). The unit's
 *     own `amount` takes case too, under the wider CURRENCY_CODE_ANY_TEXT.
 *
 * Subscriptions v1 answers `"usd"` INVALID_PARAMETER_VALUE (#228), and an
 * Orders v2 `shipping.options[].amount` answers it 422 (#741, #799), so case is a
 * rule per field, never a global one. A digit, a symbol or a blank stays
 * refused everywhere this pattern is the rule.
 */
export const CURRENCY_CODE_ANY_CASE = /^[A-Za-z]{3}$/;

/**
 * Any three characters but three blanks: the 400 rule for an Orders v2 unit's
 * own `amount.currency_code`. Sandbox passes a digit, a symbol or a space
 * inside (`us1`, `US$`, `U D`) through its 400 rules there and refuses each
 * at 422 INVALID_CURRENCY_CODE, as it does a well-formed code outside
 * ISO_CURRENCY_CODES (#763, credentialed, 2026-10-02). Three blanks answered
 * 500 INTERNAL_SERVICE_ERROR with no details, which the emulator answers
 * with this rule's 400 instead: a 500 tells a client to retry a request that
 * can never succeed.
 */
export const CURRENCY_CODE_ANY_TEXT = /^(?!\s{3}$)[\s\S]{3}$/;

/**
 * The ISO-4217 codes PayPal knows, upper case: every code sandbox's
 * `POST /v2/payments/find-eligible-methods` answered 200 to, out of 234
 * candidates (#703, credentialed, 2026-10-02). That is exactly OpenJDK 26's
 * `java.util.Currency.getAvailableCurrencies()` minus `XAD`, historical
 * codes (`DEM`, `FRF`) and funds and metals (`XAU`, `XXX`) included, so it
 * is the set to extend if PayPal's runtime moves to a newer JDK. `XYZ`,
 * `BTC`, `UYW` and `XAD` are outside it.
 *
 * Orders v2 create refuses a code outside it with 422 INVALID_CURRENCY_CODE
 * (#763). Whether PayPal TAKES a code in it is a separate, per-account
 * question (`ORDERS_CURRENCIES` in lib/emulator/order-amount.ts).
 */
export const ISO_CURRENCY_CODES: Readonly<Record<string, true>> =
  Object.fromEntries(
    `ADP AED AFA AFN ALL AMD ANG AOA ARS ATS AUD AWG AYM AZM AZN BAM BBD BDT BEF
  BGL BGN BHD BIF BMD BND BOB BOV BRL BSD BTN BWP BYB BYN BYR BZD CAD CDF CHE
  CHF CHW CLF CLP CNY COP COU CRC CSD CUC CUP CVE CYP CZK DEM DJF DKK DOP DZD
  EEK EGP ERN ESP ETB EUR FIM FJD FKP FRF GBP GEL GHC GHS GIP GMD GNF GRD GTQ
  GWP GYD HKD HNL HRK HTG HUF IDR IEP ILS INR IQD IRR ISK ITL JMD JOD JPY KES
  KGS KHR KMF KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LTL LUF LVL LYD MAD MDL
  MGA MGF MKD MMK MNT MOP MRO MRU MTL MUR MVR MWK MXN MXV MYR MZM MZN NAD NGN
  NIO NLG NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PTE PYG QAR ROL RON RSD RUB
  RUR RWF SAR SBD SCR SDD SDG SEK SGD SHP SIT SKK SLE SLL SOS SRD SRG SSP STD
  STN SVC SYP SZL THB TJS TMM TMT TND TOP TPE TRL TRY TTD TWD TZS UAH UGX USD
  USN USS UYI UYU UZS VEB VED VEF VES VND VUV WST XAF XAG XAU XBA XBB XBC XBD
  XCD XCG XDR XFO XFU XOF XPD XPF XPT XSU XTS XUA XXX YER YUM ZAR ZMK ZMW ZWD
  ZWG ZWL ZWN ZWR`
      .split(/\s+/)
      .map((code) => [code, true]),
  );

/**
 * True when PayPal knows this ISO-4217 code (ISO_CURRENCY_CODES above). Case
 * blind, like {@link currencyExponent}: Orders v2 takes `"usd"` (#741), so
 * `"xyz"` is refused for the code it names, not for its case.
 */
export function isIsoCurrencyCode(code: string): boolean {
  return ISO_CURRENCY_CODES[code.toUpperCase()] === true;
}

/**
 * A three-letter upper-case currency code. Not a supported-currency list:
 * PayPal's own `currency_code` schema is three characters and nothing more,
 * the set differs per API and per account, and refusing a code PayPal accepts
 * would be worse than forwarding one it rejects with its own message.
 */
export function isCurrencyCode(value: unknown): value is string {
  return typeof value === "string" && CURRENCY_CODE.test(value);
}

/** An amount and its currency, which never travel apart. */
export interface Money {
  amount: number;
  currency: string;
}

/**
 * A PayPal money object as the wire carries it:
 * `{ "value": "9.99", "currency_code": "EUR" }`. Unvalidated, because a
 * delivered body or an API answer reaches its reader as parsed JSON, so
 * either half may be missing or of the wrong type.
 */
export interface WireMoney {
  value?: unknown;
  currency_code?: unknown;
}

/**
 * The money a wire object states, or null when either half is missing or
 * unreadable. The value must be text holding a finite number and the
 * currency a code {@link isCurrencyCode} accepts: a `currency_code` with no
 * `value` is not zero of that currency, and a value with no currency is not
 * USD.
 */
export function parseWireMoney(money: WireMoney | undefined): Money | null {
  const currency = money?.currency_code;
  if (typeof money?.value !== "string" || !isCurrencyCode(currency)) {
    return null;
  }
  const amount = Number.parseFloat(money.value);
  if (!Number.isFinite(amount)) return null;
  return { amount, currency };
}
