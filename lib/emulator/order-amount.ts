/**
 * The money rules PayPal applies to a purchase unit — `amount.breakdown` and
 * `items[]`.
 *
 * These are the most common 422s a real Orders v2 integration hits, and the
 * emulator used to accept every one of them: a breakdown whose parts did not
 * add up, items whose line totals did not match `item_total`, a mix of
 * currencies inside one order. An integration built against that ships to
 * sandbox and 422s on its first real order.
 *
 * Three levels, in PayPal's own order:
 *
 *   1. `amountSyntaxDetails` — the 400 `INVALID_REQUEST` rules: a money value
 *      that is not a money string, a currency code that is not three
 *      letters, an item with no name / quantity / unit_amount.
 *   2. `invalidCurrencyIssues` — the 422 for a unit's currency code PayPal
 *      does not know, read as sent.
 *   3. `amountIssues` — the 422 `UNPROCESSABLE_ENTITY` rules: the sums, the
 *      precision, the currency consistency. They read a unit that
 *      `withUpperCaseCurrencies` has passed through, so `usd` and `USD` are
 *      one currency to them, as they are to sandbox. Once they all pass,
 *      `unsupportedCurrencyIssue` asks whether the account takes the code.
 *
 * All of them are shared by create and by PATCH, so a breakdown that create
 * refuses is a breakdown PATCH refuses too.
 *
 * Issue names and wording: https://developer.paypal.com/api/orders/v2/error-messages
 * Field set: https://developer.paypal.com/docs/api/orders/v2/#definition-amount_breakdown
 */

import {
  currencyCode,
  matches,
  moneyValue,
  required,
  SHAPE_NAMED_ISSUES,
  type ValidationDetail,
} from "@/lib/emulator/validate";
import {
  CURRENCY_CODE_ANY_CASE,
  currencyExponent,
  hasMinorUnit,
  isIsoCurrencyCode,
} from "@/lib/money";
import {
  asObject,
  type Json,
  type UnprocessableDetail,
} from "@/lib/emulator/wire";

/**
 * PayPal's money `value` pattern — an optionally signed integer or decimal
 * fraction, with the number of decimals left to the currency. Negative is
 * SYNTACTICALLY valid (a fee reversal uses it); a negative order amount is
 * refused at 422, as PayPal does: CANNOT_BE_ZERO_OR_NEGATIVE on the unit's
 * own total, CANNOT_BE_NEGATIVE on a breakdown part or item (`bounded` in
 * `amountIssues`).
 * https://developer.paypal.com/docs/api/orders/v2/#definition-money
 */
export const MONEY_VALUE = /^((-?[0-9]+)|(-?([0-9]+)?[.][0-9]+))$/;

/** PayPal's item quantity: a whole number, no leading zero. */
const ITEM_QUANTITY = /^[1-9][0-9]{0,9}$/;

// `items[].category` is not checked here: the pre-dispatch OpenAPI gate
// (lib/emulator/openapi) validates it against the enum in PayPal's own
// document and reports INVALID_PARAMETER_VALUE, which is what PayPal answers
// an enum violation with. A second hand rule would only add a weaker issue
// name for the same field.

/** Every `amount.breakdown` component, in the order PayPal documents them. */
const BREAKDOWN_FIELDS = [
  "item_total",
  "shipping",
  "handling",
  "tax_total",
  "insurance",
  "shipping_discount",
  "discount",
] as const;

/** The components PayPal SUBTRACTS from the total. */
const BREAKDOWN_DEDUCTIONS: Record<string, true> = {
  shipping_discount: true,
  discount: true,
};

/**
 * PayPal's ceiling, 999999999999999.99, written as hundredths. It stays a
 * digit string because it is above Number.MAX_SAFE_INTEGER: as a number it
 * rounds to 1e17, and so does every value within a cent above it (#853).
 */
const MAX_HUNDREDTHS = "99999999999999999";

/**
 * True when a money string is above PayPal's ceiling, "Should be less than
 * or equal to 999999999999999.99". Compared exactly as integers: the digits
 * with the dot removed, both sides scaled to the value's own places (at
 * least two), so "1000000000000000.00" is over and "999999999999999.9" is
 * not. A negative value is never over, and anything that is not a money
 * string is the 400 rules' to report, so it is never over either.
 */
function exceedsCeiling(money: unknown): boolean {
  const value = asObject(money).value;
  if (typeof value !== "string" || !MONEY_VALUE.test(value)) return false;
  const [whole = "", fraction = ""] = value.split(".");
  const places = Math.max(2, fraction.length);
  const scaled = BigInt(`${whole}${fraction.padEnd(places, "0")}`);
  return scaled > BigInt(MAX_HUNDREDTHS + "0".repeat(places - 2));
}

/**
 * The codes Orders v2 create TAKES, where sandbox's other ISO-4217 codes
 * answer 422 CURRENCY_NOT_SUPPORTED. Measured credentialed on 2026-10-02
 * with the contract app's account (#763): these 24 were created, and
 * `CNY`, `INR`, `ZAR`, `AED`, `KRW` and `DEM` were refused. They are every
 * code PayPal's currency codes page lists but `CNY`; why `CNY` is refused
 * where `MYR` and `BRL`, which carry similar notes on that page, are taken
 * is not known. The set is that account's, not every account's: PayPal
 * decides it per merchant, and the emulator has one merchant.
 * https://developer.paypal.com/api/rest/reference/currency-codes/
 */
const ORDERS_CURRENCIES: Readonly<Record<string, true>> = Object.fromEntries(
  `AUD BRL CAD CHF CZK DKK EUR GBP HKD HUF ILS JPY MXN MYR NOK NZD PHP PLN RUB
  SEK SGD THB TWD USD`
    .split(/\s+/)
    .map((code) => [code, true]),
);

/** Sandbox's wording for both currency refusals points at the same page. */
const CURRENCY_CODES_PAGE =
  "Please refer https://developer.paypal.com/docs/integration/direct/rest/currency-codes/ " +
  "for list of supported currency codes.";

/**
 * A money field's value in minor units, or null when it is absent or not a
 * money string (the 400 rules report that; the 422 rules skip it).
 */
function minorUnits(money: unknown): number | null {
  const value = asObject(money).value;
  if (typeof value !== "string" || !MONEY_VALUE.test(value)) return null;
  return Math.round(Number(value) * 100);
}

/**
 * How many decimal places a money string carries, read from the value as
 * sent, before anything rounds it. Orders v2's DECIMAL_PRECISION rule below
 * and the capture refund's (`handleRefundCapture` in
 * lib/emulator/handlers/payments.ts) both count with it.
 */
export function decimals(money: unknown): number {
  const value = asObject(money).value;
  if (typeof value !== "string") return 0;
  const dot = value.indexOf(".");
  return dot === -1 ? 0 : value.length - dot - 1;
}

/**
 * True when a money value's currency takes no decimals and the value carries
 * decimals sandbox refuses with DECIMALS_NOT_SUPPORTED: a non-zero decimal
 * digit, or three or more places even when every one is zero. HUF, JPY and
 * TWD are the codes PayPal's currency codes page says "does not support
 * decimals" (`currencyExponent` in lib/money.ts); the code is read in either
 * case. Read from the value as sent, after the floor has been ruled out: a
 * value below it reports that alone.
 *
 * Measured credentialed on 2026-10-02 and 2026-10-09 (#811) on Orders v2
 * create, where JPY "12.3", "0.5", "12.345", "12.000" and "0.000001" were
 * each refused and "12.0" and "12.00" were created, and on 2026-10-09 (#912)
 * on the capture refund, where JPY "10.5", "0.001", "10.000", HUF and TWD
 * "10.5" and "10.000" were each refused and JPY "10.0" and "10.00" refunded.
 * Orders v2, the capture refund and the authorization capture share this
 * half of the rule; Orders v2 and the authorization capture add the
 * trailing-zero half below, which the refund route does not have.
 *
 * https://developer.paypal.com/api/rest/reference/currency-codes/
 */
export function zeroExponentDecimals(money: unknown): boolean {
  const { value, currency_code: code } = asObject(money);
  if (typeof value !== "string" || typeof code !== "string") return false;
  if (currencyExponent(code) !== 0) return false;
  const fraction = value.split(".")[1] ?? "";
  return fraction.length > 2 || /[1-9]/.test(fraction);
}

/**
 * True when sandbox refuses a money value's decimal places on Orders v2 or
 * the authorization capture with DECIMALS_NOT_SUPPORTED rather than
 * DECIMAL_PRECISION. Read from the value as sent and the money object's own
 * currency, after the floor has been ruled out: a value below it reports
 * that alone. Three rules, measured credentialed on Orders v2 create on
 * 2026-10-02 and 2026-10-09 (#811, #763); the authorization capture's
 * measured rows (#968, `readCaptureRequest` in
 * lib/emulator/handlers/payments.ts) fit the last two, and that route's
 * refusals carry Orders v2's descriptions. The no-minor-unit rule there is
 * inferred from Orders v2, not measured on that route:
 *
 *   - A currency with no minor unit (`hasMinorUnit` in lib/money.ts): every
 *     value. Measured for `XAU` and `XXX` `"10"`.
 *   - A currency that takes no decimals: `zeroExponentDecimals` above.
 *   - Every other currency: exactly three places, the last one zero, with a
 *     non-zero whole part. USD "12.340", "1.000", "9.990", "10.050",
 *     "01.230" and EUR "12.340" were refused with this issue, while "0.010",
 *     "0.990", ".120", "12.345", "12.3400" and "12.340000" answered
 *     DECIMAL_PRECISION. PayPal documents no reason for the line; this
 *     reproduces where sandbox draws it.
 */
export function decimalsNotSupported(money: unknown): boolean {
  const { value, currency_code: code } = asObject(money);
  if (typeof value !== "string" || typeof code !== "string") return false;
  if (!hasMinorUnit(code)) return true;
  if (currencyExponent(code) === 0) return zeroExponentDecimals(money);
  const [whole = "", fraction = ""] = value.replace(/^-/, "").split(".");
  return fraction.length === 3 && fraction.endsWith("0") && /[1-9]/.test(whole);
}

/**
 * The 400 rules for one money object: a value that is a money string and a
 * currency code of three letters. Absent money objects are skipped — whether
 * a component is required is the caller's rule, not this one's.
 *
 * Both fields are DOMAINS, so each reports once for every way of being
 * wrong: absent is MISSING_REQUIRED_PARAMETER and anything present that is
 * not a member — `""`, `"   "`, `US1`, `USDD`, a number — is refused.
 * Case is not a rule here: sandbox takes `usd` on every breakdown component
 * and on an item's `unit_amount` and `tax`, and reads it back upper-cased
 * (#741, credentialed).
 */
function moneySyntax(
  field: string,
  money: unknown,
): Array<ValidationDetail | null> {
  if (money === undefined || money === null) return [];
  const amount = asObject(money);
  return [
    moneyValue(
      `${field}/value`,
      amount.value,
      MONEY_VALUE,
      'The money amount, as a numeric string, e.g. "25.00".',
      SHAPE_NAMED_ISSUES,
    ),
    currencyCode(
      `${field}/currency_code`,
      amount.currency_code,
      'The three-character ISO-4217 currency code, e.g. "USD".',
      SHAPE_NAMED_ISSUES,
      CURRENCY_CODE_ANY_CASE,
    ),
  ];
}

/**
 * The 400 `INVALID_REQUEST` rules for a purchase unit's breakdown and items.
 * `at` is the unit's own address, exactly as PayPal writes it:
 * `/purchase_units/@reference_id=='default'`.
 */
export function amountSyntaxDetails(
  unit: Json,
  at: string,
): Array<ValidationDetail | null> {
  const breakdown = asObject(unit.amount).breakdown;
  const details: Array<ValidationDetail | null> = [];

  if (breakdown !== undefined && breakdown !== null) {
    const parts = asObject(breakdown);
    for (const name of BREAKDOWN_FIELDS) {
      details.push(
        ...moneySyntax(`${at}/amount/breakdown/${name}`, parts[name]),
      );
    }
  }

  const items = Array.isArray(unit.items) ? unit.items : [];
  items.forEach((raw, index) => {
    const item = asObject(raw);
    const field = `${at}/items/${index}`;
    details.push(
      required(`${field}/name`, item.name, "The item name is required."),
      required(
        `${field}/quantity`,
        item.quantity,
        "The item quantity is required.",
      ),
      matches(
        `${field}/quantity`,
        item.quantity,
        ITEM_QUANTITY,
        'The quantity must be a whole number as a string, e.g. "2".',
      ),
      required(
        `${field}/unit_amount`,
        item.unit_amount,
        "The item price per unit is required.",
      ),
      ...moneySyntax(`${field}/unit_amount`, item.unit_amount),
      ...moneySyntax(`${field}/tax`, item.tax),
    );
  });

  return details;
}

/** A money object with its currency code upper-cased, when it has one. */
function upperCased(money: unknown): unknown {
  const code = asObject(money).currency_code;
  return typeof code === "string"
    ? { ...asObject(money), currency_code: code.toUpperCase() }
    : money;
}

/**
 * A copy of a purchase unit with the currency code of its amount, every
 * breakdown component and every item's `unit_amount` and `tax` upper-cased.
 *
 * Sandbox takes those codes in either case and reads every one of them back
 * upper-cased, on create and on a patched amount: `"usd"` and `"Usd"` both
 * create an order whose GET says `"USD"`, and a unit in `"USD"` beside one
 * in `"usd"` is one currency, not MULTI_CURRENCY_ORDER (#741, credentialed,
 * 2026-10-02). So the 422 rules and the stored order read this copy, never
 * the request. Run it after the 400 rules, so a refusal echoes the value as
 * it was sent. `shipping.options[].amount` is not touched: sandbox refuses
 * a lower-case code there (#799).
 */
export function withUpperCaseCurrencies(unit: Json): Json {
  const copy: Json = { ...unit };
  if (unit.amount !== undefined && unit.amount !== null) {
    const amount: Json = { ...asObject(upperCased(unit.amount)) };
    if (amount.breakdown !== undefined && amount.breakdown !== null) {
      const parts: Json = { ...asObject(amount.breakdown) };
      for (const name of BREAKDOWN_FIELDS) {
        if (parts[name] !== undefined) parts[name] = upperCased(parts[name]);
      }
      amount.breakdown = parts;
    }
    copy.amount = amount;
  }
  if (Array.isArray(unit.items)) {
    copy.items = unit.items.map((raw: unknown) => {
      const item: Json = { ...asObject(raw) };
      for (const name of ["unit_amount", "tax"]) {
        if (item[name] !== undefined) item[name] = upperCased(item[name]);
      }
      return item;
    });
  }
  return copy;
}

/**
 * The 422 for a unit whose `amount.currency_code` is not a code PayPal knows
 * (`isIsoCurrencyCode` in lib/money.ts): INVALID_CURRENCY_CODE on the code,
 * echoed as sent. Read from the request, after the 400 rules and before
 * `withUpperCaseCurrencies`, so `"xyz"` is echoed `"xyz"`.
 *
 * Measured credentialed on 2026-10-02 (#763): `XYZ`, `BTC` and `UYW`, and
 * `us1`, `US$` and `U D`, which this field's 400 rule passes
 * (CURRENCY_CODE_ANY_TEXT in lib/money.ts), each answered this one detail
 * with `field`, `value`, `issue` and `description` recorded and no
 * `location`, the four keys sandbox sends on every Orders v2 amount 422
 * (ORDER_AMOUNT_DETAIL_DRIFT in lib/emulator/known-drift.ts).
 *
 * It is asked before `amountIssues`, which is an inference rather than a
 * measurement: the decimals a value may carry are its currency's, so a
 * code that names none leaves those rules nothing to read.
 *
 * Only the unit's own amount was measured. A breakdown or item code keeps
 * its 400 rule and, past it, meets MULTI_CURRENCY_ORDER beside a code the
 * unit's amount does not share.
 */
export function invalidCurrencyIssues(
  unit: Json,
  at: string,
): UnprocessableDetail[] {
  const code = asObject(unit.amount).currency_code;
  if (typeof code !== "string" || isIsoCurrencyCode(code)) return [];
  return [
    {
      field: `${at}/amount/currency_code`,
      value: code,
      issue: "INVALID_CURRENCY_CODE",
      description: `Currency code is invalid. ${CURRENCY_CODES_PAGE}`,
    },
  ];
}

/**
 * The 422 for an order in a code PayPal knows and this merchant does not
 * take (ORDERS_CURRENCIES above): CURRENCY_NOT_SUPPORTED, one detail with
 * no `field`, as sandbox sends it for `INR`, `ZAR`, `AED`, `KRW`, `DEM` and
 * `CNY` (#763, credentialed, 2026-10-02).
 *
 * Asked only once every other money rule has passed: sandbox answered
 * `XAU` `"10"` with DECIMALS_NOT_SUPPORTED alone, though `XAU` is not a
 * code this merchant takes, so the amount rules answer first. Reads a unit
 * `withUpperCaseCurrencies` has passed through; that unit's own
 * `amount.currency_code` is the order's, because create refuses a second
 * purchase unit (#861).
 */
export function unsupportedCurrencyIssue(
  unit: Json,
): UnprocessableDetail | null {
  const code = asObject(unit.amount).currency_code;
  if (typeof code !== "string" || ORDERS_CURRENCIES[code] === true) {
    return null;
  }
  return {
    issue: "CURRENCY_NOT_SUPPORTED",
    description: `Currency code is not currently supported. ${CURRENCY_CODES_PAGE}`,
  };
}

/**
 * The 422 `UNPROCESSABLE_ENTITY` rules for a purchase unit's breakdown and
 * items: the sums PayPal recomputes, the decimal places each currency takes,
 * and the single currency it requires across the whole order.
 *
 * Returns every failing rule, not the first: PayPal reports an items/tax
 * mismatch and the resulting AMOUNT_MISMATCH together, and an integration
 * that fixes one at a time round-trips for every line of its cart.
 */
export function amountIssues(unit: Json, at: string): UnprocessableDetail[] {
  const issues: UnprocessableDetail[] = [];
  const amount = asObject(unit.amount);
  const currency = amount.currency_code;
  const items = Array.isArray(unit.items) ? unit.items : [];
  const hasBreakdown =
    amount.breakdown !== undefined && amount.breakdown !== null;
  const parts = asObject(amount.breakdown);

  // ── One currency for the whole order ──────────────────────────────────────
  const foreign = (field: string, money: unknown): void => {
    if (money === undefined || money === null) return;
    const code = asObject(money).currency_code;
    if (typeof code !== "string" || typeof currency !== "string") return;
    if (code === currency) return;
    issues.push({
      field: `${field}/currency_code`,
      location: "body",
      issue: "MULTI_CURRENCY_ORDER",
      description:
        "Multiple differing values of currency_code are not supported. " +
        "Entire Order request must have the same currency_code.",
    });
  };

  // ── The currency's decimals, no negatives, under PayPal's ceiling ─────────
  // `zeroAllowed` is false for the unit's own total only: PayPal refuses an
  // order for nothing, but a zero shipping, handling or discount component is
  // exactly what its own PATCH example sends.
  //
  // A value below the floor reports that alone, never a decimals issue
  // beside it, and the floor reads the value as sent, not rounded to cents.
  // Measured credentialed on 2026-10-02 (#748): the total "-5.001", "0.000"
  // and "-0.001" each answered CANNOT_BE_ZERO_OR_NEGATIVE alone, a
  // breakdown discount "-5.001" CANNOT_BE_NEGATIVE alone, and the total
  // "0.001" DECIMAL_PRECISION. JPY "-5.5", "0.0" and "0.000" answered the
  // floor alone too (2026-10-09, #811).
  //
  // Past the floor, DECIMALS_NOT_SUPPORTED wins over DECIMAL_PRECISION:
  // sandbox answered JPY "12.345" and USD "12.340" with it alone (#811).
  //
  // The ceiling comes last and alone too. Measured credentialed on
  // 2026-10-28 (#853): the total "1000000000000000.00", "1000000000000000",
  // "1000000000000000.01", "1000000000000000.1" and JPY "1000000000000000"
  // each answered MAX_VALUE_EXCEEDED, "-1000000000000000.00"
  // CANNOT_BE_ZERO_OR_NEGATIVE alone, and "1000000000000000.001"
  // DECIMAL_PRECISION alone.
  const bounded = (
    field: string,
    money: unknown,
    zeroAllowed: boolean,
  ): void => {
    if (money === undefined || money === null) return;
    if (minorUnits(money) === null) return;
    const exact = Number(asObject(money).value);
    if (exact < 0 || (!zeroAllowed && exact === 0)) {
      issues.push({
        field: `${field}/value`,
        location: "body",
        issue: zeroAllowed
          ? "CANNOT_BE_NEGATIVE"
          : "CANNOT_BE_ZERO_OR_NEGATIVE",
        description: zeroAllowed
          ? "Must be greater than or equal to 0. If the currency supports " +
            "decimals, only two decimal place precision is supported."
          : "Must be greater than zero. If the currency supports decimals, " +
            "only two decimal place precision is supported.",
      });
    } else if (decimalsNotSupported(money)) {
      issues.push({
        field: `${field}/value`,
        location: "body",
        issue: "DECIMALS_NOT_SUPPORTED",
        description:
          "Currency does not support decimals. Please refer to " +
          "https://developer.paypal.com/docs/integration/direct/rest/currency-codes/ " +
          "for more information.",
      });
    } else if (decimals(money) > 2) {
      issues.push({
        field: `${field}/value`,
        location: "body",
        issue: "DECIMAL_PRECISION",
        description:
          "If the currency supports decimals, only two decimal place " +
          "precision is supported.",
      });
    } else if (exceedsCeiling(money)) {
      issues.push({
        field: `${field}/value`,
        location: "body",
        issue: "MAX_VALUE_EXCEEDED",
        description: "Should be less than or equal to 999999999999999.99.",
      });
    }
  };

  bounded(
    `${at}/amount`,
    amount.value === undefined ? undefined : amount,
    false,
  );

  for (const name of BREAKDOWN_FIELDS) {
    const field = `${at}/amount/breakdown/${name}`;
    bounded(field, parts[name], true);
    foreign(field, parts[name]);
  }

  items.forEach((raw, index) => {
    const item = asObject(raw);
    const field = `${at}/items/${index}`;
    bounded(`${field}/unit_amount`, item.unit_amount, true);
    bounded(`${field}/tax`, item.tax, true);
    foreign(`${field}/unit_amount`, item.unit_amount);
    foreign(`${field}/tax`, item.tax);
  });

  // ── The line-item sums ────────────────────────────────────────────────────
  let itemTotal = 0;
  let taxTotal = 0;
  let pricedItems = 0;
  let taxedItems = 0;
  for (const raw of items) {
    const item = asObject(raw);
    const quantity =
      typeof item.quantity === "string" && ITEM_QUANTITY.test(item.quantity)
        ? Number(item.quantity)
        : 1;
    const unit = minorUnits(item.unit_amount);
    if (unit !== null) {
      itemTotal += unit * quantity;
      pricedItems += 1;
    }
    const tax = minorUnits(item.tax);
    if (tax !== null) {
      taxTotal += tax * quantity;
      taxedItems += 1;
    }
  }

  const declaredItemTotal = minorUnits(parts.item_total);
  const declaredTaxTotal = minorUnits(parts.tax_total);

  if (pricedItems > 0 && declaredItemTotal === null) {
    issues.push({
      field: `${at}/amount/breakdown/item_total`,
      location: "body",
      issue: "ITEM_TOTAL_REQUIRED",
      description:
        "If item details are specified (items.unit_amount and " +
        "items.quantity) corresponding amount.breakdown.item_total is required.",
    });
  } else if (
    // Only a unit that DECLARES items has a line-item sum to disagree with.
    // An `item_total` on its own is just how the total is composed, and
    // PayPal's own replace-amount example sends exactly that.
    pricedItems > 0 &&
    declaredItemTotal !== null &&
    declaredItemTotal !== itemTotal
  ) {
    issues.push({
      field: `${at}/amount/breakdown/item_total`,
      location: "body",
      issue: "ITEM_TOTAL_MISMATCH",
      description:
        "Should equal sum of (unit_amount * quantity) across all items for " +
        "a given purchase_unit.",
    });
  }

  if (taxedItems > 0 && declaredTaxTotal === null) {
    issues.push({
      field: `${at}/amount/breakdown/tax_total`,
      location: "body",
      issue: "TAX_TOTAL_REQUIRED",
      description:
        "If item details are specified (items.tax_total and items.quantity) " +
        "corresponding amount.breakdown.tax_total is required.",
    });
  } else if (
    taxedItems > 0 &&
    declaredTaxTotal !== null &&
    declaredTaxTotal !== taxTotal
  ) {
    issues.push({
      field: `${at}/amount/breakdown/tax_total`,
      location: "body",
      issue: "TAX_TOTAL_MISMATCH",
      description:
        "Should equal sum of (tax * quantity) across all items for a given " +
        "purchase_unit.",
    });
  }

  // ── The breakdown sum ─────────────────────────────────────────────────────
  const total = minorUnits(amount);
  if (hasBreakdown && total !== null) {
    let summed = 0;
    for (const name of BREAKDOWN_FIELDS) {
      const part = minorUnits(parts[name]);
      if (part === null) continue;
      summed += BREAKDOWN_DEDUCTIONS[name] ? -part : part;
    }
    if (summed !== total) {
      issues.push({
        field: `${at}/amount/value`,
        location: "body",
        issue: "AMOUNT_MISMATCH",
        description:
          "Should equal item_total + tax_total + shipping + handling + " +
          "insurance - shipping_discount - discount.",
      });
    }
  }

  return issues;
}
