/**
 * PayPal's `PayPal-Mock-Response` negative-testing codes, as data: which
 * codes exist, which endpoints PayPal documents each one for, and the status
 * each one answers with.
 *
 * Split out of `lib/emulator/failures.ts` for the reason
 * `scenario-cents.ts` is: `failures.ts` is `server-only`, and the API
 * Explorer's test scenarios (lib/sandbox-scenarios.ts) offer these codes in
 * the browser. Both read THIS table, so a code PayPal Emulator offers on an endpoint
 * is exactly a code the emulator honours there, and a code the emulator
 * stops honouring stops being offered.
 *
 * How each code is answered (the envelope bytes, the router hook) stays in
 * `failures.ts`, with the rest of the failure machinery.
 *
 * https://developer.paypal.com/tools/sandbox/negative-testing/request-headers/
 */

import type { ErrorScenario } from "@/lib/emulator/scenario-cents";

/**
 * PayPal's own wording for a declined instrument, plus how PayPal Emulator produced
 * it. Both triggers quote it, so a handler branching on the text sees the
 * same string whichever one fired.
 */
export const INSTRUMENT_DECLINED_DESCRIPTION =
  "The instrument presented was either declined by the processor or bank, " +
  "or it can't be used for this payment. (Simulated: an amount ending .19, " +
  "or PayPal-Mock-Response INSTRUMENT_DECLINED. Restart the approval flow " +
  "so the buyer picks another funding source, or use a different amount.)";

/**
 * The operations PayPal documents the header for, in the emulator's own
 * vocabulary. PayPal's negative-testing page lists Orders v2 and Payments v2
 * (plus the deprecated Payments v1, which the emulator does not serve); a
 * header on any other endpoint is ignored, exactly as the sandbox ignores it.
 */
export type MockOperation =
  | "orders.create"
  | "orders.get"
  | "orders.patch"
  | "orders.authorize"
  | "orders.capture"
  | "payments.authorizations.get"
  | "payments.authorizations.capture"
  | "payments.authorizations.void"
  | "payments.captures.get"
  | "payments.captures.refund"
  | "payments.refunds.get";

/** Every Orders v2 operation, for the codes PayPal documents on all of them. */
const ORDERS: readonly MockOperation[] = [
  "orders.create",
  "orders.get",
  "orders.patch",
  "orders.authorize",
  "orders.capture",
];

/** The three Orders v2 operations that move (or reserve) money. */
const ORDERS_PAY: readonly MockOperation[] = [
  "orders.create",
  "orders.authorize",
  "orders.capture",
];

const PAYMENTS: readonly MockOperation[] = [
  "payments.authorizations.get",
  "payments.authorizations.capture",
  "payments.authorizations.void",
  "payments.captures.get",
  "payments.captures.refund",
  "payments.refunds.get",
];

const EVERY_OPERATION: readonly MockOperation[] = [...ORDERS, ...PAYMENTS];

/**
 * PayPal's top-level error `name`s, each of which fixes the status. Written
 * as a map rather than inferred per code: the name and the status travel
 * together in every response PayPal sends.
 */
export type MockEnvelope =
  | "UNPROCESSABLE_ENTITY"
  | "INVALID_REQUEST"
  | "NOT_AUTHORIZED"
  | "AUTHENTICATION_FAILURE"
  | "RESOURCE_NOT_FOUND"
  | "RESOURCE_CONFLICT";

/** What every entry carries, whichever way it produces its answer. */
interface MockCodeBase {
  /** `details[].description`, verbatim from PayPal's error catalogue. */
  description: string;
  /** The operations PayPal documents the code for. */
  operations: readonly MockOperation[];
}

/**
 * A code is EITHER PayPal's spelling of a magic-amount scenario — in which
 * case `scenarioFailure` answers it and the two triggers are the same bytes
 * — or a documented envelope the emulator has no state for and simply
 * returns.
 */
export type MockCode =
  | (MockCodeBase & { scenario: ErrorScenario })
  | (MockCodeBase & { envelope: MockEnvelope });

/**
 * The `mock_application_codes` the emulator honours, per operation.
 *
 * Every description is PayPal's own, copied from the catalogue its
 * negative-testing page points at, and every `operations` list is the set of
 * endpoints that catalogue documents the code under — a code mocked on an
 * endpoint PayPal does not document it for is ignored, so a request that
 * works here works against the sandbox.
 *
 * https://developer.paypal.com/api/orders/v2/error-messages
 * https://developer.paypal.com/api/payments/v2/errors/
 */
export const MOCK_CODES: Readonly<Record<string, MockCode>> = {
  // ── Shared with a magic amount: same envelope, both triggers ──────────────
  INSTRUMENT_DECLINED: {
    scenario: "instrument_declined",
    description: INSTRUMENT_DECLINED_DESCRIPTION,
    operations: [
      "orders.create",
      "orders.capture",
      "payments.authorizations.capture",
    ],
  },
  INTERNAL_SERVER_ERROR: {
    scenario: "server_error",
    description: "An internal server error has occurred.",
    operations: EVERY_OPERATION,
  },
  // PayPal's cross-API 429. Not in a per-endpoint catalogue because it can
  // answer any of them. https://developer.paypal.com/api/rest/responses/
  RATE_LIMIT_REACHED: {
    scenario: "rate_limit",
    description: "Too many requests. Blocked due to rate limiting.",
    operations: EVERY_OPERATION,
  },

  // ── Orders v2 ─────────────────────────────────────────────────────────────
  DUPLICATE_INVOICE_ID: {
    envelope: "UNPROCESSABLE_ENTITY",
    description:
      "Duplicate Invoice ID detected. To avoid a potential duplicate " +
      "transaction your account setting requires that Invoice Id be unique " +
      "for each transaction.",
    operations: [...ORDERS_PAY, "payments.authorizations.capture"],
  },
  ORDER_NOT_APPROVED: {
    envelope: "UNPROCESSABLE_ENTITY",
    description:
      "Payer has not yet approved the Order for payment. Please redirect " +
      "the payer to the 'rel':'approve' url returned as part of the HATEOAS " +
      "links within the Create Order call.",
    operations: ["orders.authorize", "orders.capture"],
  },
  ORDER_ALREADY_CAPTURED: {
    envelope: "UNPROCESSABLE_ENTITY",
    description:
      "Order already captured.If 'intent=CAPTURE' only one capture per " +
      "order is allowed.",
    operations: ["orders.capture"],
  },
  ORDER_ALREADY_AUTHORIZED: {
    envelope: "UNPROCESSABLE_ENTITY",
    description:
      "Order already authorized.If 'intent=AUTHORIZE' only one " +
      "authorization per order is allowed.",
    operations: ["orders.authorize"],
  },
  ACTION_DOES_NOT_MATCH_INTENT: {
    envelope: "UNPROCESSABLE_ENTITY",
    description:
      "Order was created with an intent to 'CAPTURE'. Please use " +
      "v2/checkout/orders/order_id/capture to complete the transaction or " +
      "alternately Create an order with an intent of 'AUTHORIZE'.",
    operations: ["orders.authorize"],
  },
  ORDER_EXPIRED: {
    envelope: "UNPROCESSABLE_ENTITY",
    description:
      "Order is expired and hence cannot be authorized. Please contact " +
      "Customer Support if you need to increase your order validity period.",
    operations: ["orders.authorize"],
  },
  ORDER_ALREADY_COMPLETED: {
    envelope: "UNPROCESSABLE_ENTITY",
    description: "The order cannot be patched after it is completed.",
    operations: ["orders.patch"],
  },
  PAYER_CANNOT_PAY: {
    envelope: "UNPROCESSABLE_ENTITY",
    description:
      "Combination of payer and payee settings mean that this buyer cannot " +
      "pay this seller.",
    operations: ORDERS_PAY,
  },
  PAYER_ACCOUNT_RESTRICTED: {
    envelope: "UNPROCESSABLE_ENTITY",
    description: "PAYER_ACCOUNT_RESTRICTED",
    operations: ORDERS_PAY,
  },
  PAYER_ACCOUNT_LOCKED_OR_CLOSED: {
    envelope: "UNPROCESSABLE_ENTITY",
    description: "The payer account cannot be used for this transaction.",
    operations: ORDERS_PAY,
  },
  PAYEE_BLOCKED_TRANSACTION: {
    envelope: "UNPROCESSABLE_ENTITY",
    description:
      "Declined by fraud tool (Fraud Protection/Chargeback Protection) due " +
      "to potential fraud risk. Please review your fraud settings.",
    operations: ORDERS_PAY,
  },
  PAYEE_ACCOUNT_RESTRICTED: {
    envelope: "UNPROCESSABLE_ENTITY",
    description: "The merchant account is restricted.",
    operations: ["orders.create", "orders.patch"],
  },
  PAYEE_ACCOUNT_LOCKED_OR_CLOSED: {
    envelope: "UNPROCESSABLE_ENTITY",
    description: "The merchant account is locked or closed.",
    operations: ["orders.create", "orders.patch"],
  },
  PAYMENT_DENIED: {
    envelope: "UNPROCESSABLE_ENTITY",
    description: "PayPal has declined to process this transaction.",
    operations: ORDERS_PAY,
  },
  TRANSACTION_REFUSED: {
    envelope: "UNPROCESSABLE_ENTITY",
    description: "The request was refused.",
    operations: [...ORDERS_PAY, "payments.authorizations.capture"],
  },
  TRANSACTION_LIMIT_EXCEEDED: {
    envelope: "UNPROCESSABLE_ENTITY",
    description: "Total payment amount exceeded transaction limit.",
    operations: ORDERS_PAY,
  },
  TRANSACTION_RECEIVING_LIMIT_EXCEEDED: {
    envelope: "UNPROCESSABLE_ENTITY",
    description: "The transaction exceeds the receiver's receiving limit.",
    operations: ORDERS_PAY,
  },
  MAX_NUMBER_OF_PAYMENT_ATTEMPTS_EXCEEDED: {
    envelope: "UNPROCESSABLE_ENTITY",
    description: "You have exceeded the maximum number of payment attempts.",
    operations: ORDERS_PAY,
  },
  COMPLIANCE_VIOLATION: {
    envelope: "UNPROCESSABLE_ENTITY",
    description: "Transaction is declined due to compliance violation.",
    operations: ["orders.create", "orders.capture"],
  },
  DOMESTIC_TRANSACTION_REQUIRED: {
    envelope: "UNPROCESSABLE_ENTITY",
    description:
      "This transaction requires the payee and payer to be resident in the " +
      "same country, a domestic transaction is required to create this " +
      "payment.",
    operations: ORDERS_PAY,
  },
  AGREEMENT_ALREADY_CANCELLED: {
    envelope: "UNPROCESSABLE_ENTITY",
    description: "The requested agreement is already canceled.",
    operations: ORDERS_PAY,
  },
  SHIPPING_ADDRESS_INVALID: {
    envelope: "UNPROCESSABLE_ENTITY",
    description: "Provided shipping address is invalid.",
    operations: ORDERS_PAY,
  },
  CARD_EXPIRED: {
    envelope: "UNPROCESSABLE_ENTITY",
    description: "The card is expired",
    operations: ["orders.create"],
  },
  AMOUNT_MISMATCH: {
    envelope: "UNPROCESSABLE_ENTITY",
    description:
      "Should equal item_total + tax_total + shipping + handling + " +
      "insurance - shipping_discount - discount.",
    operations: ["orders.create", "orders.patch"],
  },
  ITEM_TOTAL_MISMATCH: {
    envelope: "UNPROCESSABLE_ENTITY",
    description:
      "Should equal sum of (unit_amount * quantity) across all items for a " +
      "given purchase_unit.",
    operations: ["orders.create", "orders.patch"],
  },
  MULTI_CURRENCY_ORDER: {
    envelope: "UNPROCESSABLE_ENTITY",
    description:
      "Multiple differing values of currency_code are not supported. Entire " +
      "Order request must have the same currency_code.",
    operations: ["orders.create", "orders.patch"],
  },
  INVALID_CURRENCY_CODE: {
    envelope: "UNPROCESSABLE_ENTITY",
    description:
      "Currency code is invalid or is not currently supported. Please refer " +
      "https://developer.paypal.com/api/rest/reference/currency-codes/ for " +
      "list of supported currency codes.",
    operations: ["orders.create", "orders.patch"],
  },
  AMOUNT_NOT_PATCHABLE: {
    envelope: "INVALID_REQUEST",
    description:
      "The amount cannot be updated as the 'payer' has chosen and approved " +
      "a specific financing offer for a given amount. Please Create a new " +
      "Order with the updated Order amount and have the 'payer' approve the " +
      "new payment term",
    operations: ["orders.patch"],
  },
  INVALID_PATCH_OPERATION: {
    envelope: "INVALID_REQUEST",
    description:
      "The operation cannot be honored. Cannot add a property that's " +
      "already present, use replace. Cannot remove a property thats not " +
      "present, use add. Cannot replace a property thats not present, use " +
      "add.",
    operations: ["orders.patch"],
  },

  // ── Payments v2 ───────────────────────────────────────────────────────────
  AUTHORIZATION_VOIDED: {
    envelope: "UNPROCESSABLE_ENTITY",
    description: "A voided authorization cannot be captured or reauthorized.",
    operations: [
      "payments.authorizations.capture",
      "payments.authorizations.void",
    ],
  },
  AUTHORIZATION_ALREADY_CAPTURED: {
    envelope: "UNPROCESSABLE_ENTITY",
    description: "Authorization has already been captured.",
    operations: ["payments.authorizations.capture"],
  },
  AUTHORIZATION_EXPIRED: {
    envelope: "UNPROCESSABLE_ENTITY",
    description: "An expired authorization cannot be captured.",
    operations: ["payments.authorizations.capture"],
  },
  AUTHORIZATION_AMOUNT_EXCEEDED: {
    envelope: "UNPROCESSABLE_ENTITY",
    description:
      "Authorization amount specified exceeded allowable limit. Specify a " +
      "different amount and try the request again. Alternately, contact " +
      "Customer Support to increase your limits. Local regulations (e.g. in " +
      "PSD2 countries) prohibit overages above the amount authorized by the " +
      "payer.",
    operations: ["payments.authorizations.capture"],
  },
  MAX_CAPTURE_COUNT_EXCEEDED: {
    envelope: "UNPROCESSABLE_ENTITY",
    description:
      "Maximum number of allowable captures has been reached. No additional " +
      "captures are possible for this authorization. Please contact " +
      "customer service or your account manager to change the number of " +
      "captures that be made for a given authorization.",
    operations: ["payments.authorizations.capture"],
  },
  PREVIOUSLY_CAPTURED: {
    envelope: "UNPROCESSABLE_ENTITY",
    description:
      "Authorization has been previously captured and hence cannot be voided.",
    operations: ["payments.authorizations.void"],
  },
  CANNOT_BE_VOIDED: {
    envelope: "UNPROCESSABLE_ENTITY",
    description:
      "A reauthorization cannot be voided. Please void the original parent " +
      "authorization.",
    operations: ["payments.authorizations.void"],
  },
  CAPTURE_FULLY_REFUNDED: {
    envelope: "UNPROCESSABLE_ENTITY",
    description: "The capture has already been fully refunded.",
    operations: ["payments.captures.refund"],
  },
  REFUND_AMOUNT_EXCEEDED: {
    envelope: "UNPROCESSABLE_ENTITY",
    description:
      "The refund amount must be less than or equal to the capture amount " +
      "that has not yet been refunded.",
    operations: ["payments.captures.refund"],
  },
  REFUND_TIME_LIMIT_EXCEEDED: {
    envelope: "UNPROCESSABLE_ENTITY",
    description:
      "You are over the time limit to perform a refund on this capture.",
    operations: ["payments.captures.refund"],
  },
  DECIMAL_PRECISION: {
    envelope: "UNPROCESSABLE_ENTITY",
    description:
      "The value of the field should not be more than two decimal places.",
    operations: ["payments.captures.refund"],
  },
  CANNOT_BE_ZERO_OR_NEGATIVE: {
    envelope: "UNPROCESSABLE_ENTITY",
    description:
      "Must be greater than zero. If the currency supports decimals, only " +
      "two decimal place precision is supported.",
    operations: ["orders.create", "orders.patch", "payments.captures.refund"],
  },

  // ── Documented on every operation of both APIs ────────────────────────────
  INVALID_RESOURCE_ID: {
    envelope: "RESOURCE_NOT_FOUND",
    description:
      "Specified resource ID does not exist. Please check the resource ID " +
      "and try again.",
    operations: [
      "orders.get",
      "orders.patch",
      "orders.authorize",
      "orders.capture",
      ...PAYMENTS,
    ],
  },
  PERMISSION_DENIED: {
    envelope: "NOT_AUTHORIZED",
    description:
      "You do not have permission to access or perform operations on this " +
      "resource.",
    operations: EVERY_OPERATION,
  },
  INVALID_ACCOUNT_STATUS: {
    envelope: "AUTHENTICATION_FAILURE",
    description: "Account validations failed for the user.",
    operations: EVERY_OPERATION,
  },
  PREVIOUS_REQUEST_IN_PROGRESS: {
    envelope: "RESOURCE_CONFLICT",
    description:
      "A previous request on this resource is currently in progress. Please " +
      "wait for some time and try again. It is best to space out the " +
      "initial and the subsequent request(s) to avoid receiving this error.",
    operations: [
      ...ORDERS_PAY,
      "payments.authorizations.capture",
      "payments.authorizations.void",
      "payments.captures.refund",
    ],
  },
  MISSING_REQUIRED_PARAMETER: {
    envelope: "INVALID_REQUEST",
    description: "A required parameter is missing.",
    operations: [
      "orders.create",
      "orders.patch",
      "orders.authorize",
      "orders.capture",
    ],
  },
  INVALID_PARAMETER_SYNTAX: {
    envelope: "INVALID_REQUEST",
    description:
      "The value of a field does not conform to the expected format.",
    operations: [
      "orders.create",
      "orders.patch",
      "orders.authorize",
      "orders.capture",
    ],
  },
};

/**
 * The HTTP status PayPal pairs with each envelope name. The name and the
 * status travel together in every error PayPal sends, so the status follows
 * from the envelope rather than being stated per code.
 * https://developer.paypal.com/api/rest/responses/
 */
export const MOCK_ENVELOPE_STATUS: Record<MockEnvelope, number> = {
  UNPROCESSABLE_ENTITY: 422,
  INVALID_REQUEST: 400,
  NOT_AUTHORIZED: 403,
  AUTHENTICATION_FAILURE: 401,
  RESOURCE_NOT_FOUND: 404,
  RESOURCE_CONFLICT: 409,
};

/** The status each error scenario answers with (`scenarioFailure`). */
const SCENARIO_STATUS: Record<ErrorScenario, number> = {
  instrument_declined: 422,
  rate_limit: 429,
  server_error: 500,
};

/**
 * The status a code answers with, whichever way it is produced. The parity
 * test in tests/unit/sandbox-scenarios.test.ts holds this to what the
 * emulator actually sends, so a scenario cannot promise one status and get
 * another.
 */
export function mockCodeStatus(entry: MockCode): number {
  return "scenario" in entry
    ? SCENARIO_STATUS[entry.scenario]
    : MOCK_ENVELOPE_STATUS[entry.envelope];
}

/**
 * The `mock_application_codes` value a `PayPal-Mock-Response` header carries,
 * or null.
 *
 * PayPal specifies the header as a JSON object; a value that is not one is
 * ignored rather than refused, which is how the sandbox treats it — the
 * header is a test aid, and failing the request because the aid was
 * malformed would hide the response the caller was actually testing. Here
 * rather than in `failures.ts` so the Explorer's scenario check
 * (lib/sandbox-scenarios.ts) reads a header exactly as the emulator does.
 */
export function mockApplicationCode(
  raw: string | null | undefined,
): string | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const code = (parsed as Record<string, unknown>).mock_application_codes;
    return typeof code === "string" && code ? code : null;
  } catch {
    return null;
  }
}

/**
 * The path templates PayPal documents the header for, in the same
 * `{parameter}` notation its reference uses. Matched here rather than read
 * off the router's own dispatch chain so the mapping stays a statement about
 * PayPal's API — the two are compared by
 * tests/unit/emulator-mock-response.test.ts.
 */
const OPERATION_BY_ROUTE: Record<string, MockOperation> = {
  "POST v2/checkout/orders": "orders.create",
  "GET v2/checkout/orders/{id}": "orders.get",
  "PATCH v2/checkout/orders/{id}": "orders.patch",
  "POST v2/checkout/orders/{id}/authorize": "orders.authorize",
  "POST v2/checkout/orders/{id}/capture": "orders.capture",
  "GET v2/payments/authorizations/{id}": "payments.authorizations.get",
  "POST v2/payments/authorizations/{id}/capture":
    "payments.authorizations.capture",
  "POST v2/payments/authorizations/{id}/void": "payments.authorizations.void",
  "GET v2/payments/captures/{id}": "payments.captures.get",
  "POST v2/payments/captures/{id}/refund": "payments.captures.refund",
  "GET v2/payments/refunds/{id}": "payments.refunds.get",
};

/** Every route above, pre-split, so matching is a segment walk not a regex. */
const MOCK_ROUTES = Object.entries(OPERATION_BY_ROUTE).map(
  ([route, operation]) => {
    const [method, path] = route.split(" ");
    // Every key above is "METHOD path". A typo that dropped the space used to
    // reach `path.split` as undefined and throw a bare TypeError at module
    // load; naming the invariant here says which key is wrong.
    if (!method || !path) {
      throw new Error(`Malformed mock route key: "${route}"`);
    }
    return { method, template: path.split("/"), operation };
  },
);

/**
 * Which documented operation a request addresses, or null for the endpoints
 * PayPal's negative-testing page does not cover — where the header is
 * ignored, exactly as the sandbox ignores it.
 */
export function mockOperationFor(
  method: string,
  segments: string[],
): MockOperation | null {
  const match = MOCK_ROUTES.find(
    (route) =>
      route.method === method.toUpperCase() &&
      route.template.length === segments.length &&
      route.template.every(
        (part, index) => part.startsWith("{") || part === segments[index],
      ),
  );
  return match?.operation ?? null;
}

/**
 * The codes the emulator honours on an operation, sorted. Only
 * tests/unit/emulator-mock-response.test.ts reads it, to pin each
 * operation's list; the emulator (failures.ts) and the scenario list
 * (lib/sandbox-scenarios.ts) read `MOCK_CODES` itself.
 */
export function mockCodesFor(operation: MockOperation): string[] {
  return Object.entries(MOCK_CODES)
    .filter(([, entry]) => entry.operations.includes(operation))
    .map(([code]) => code)
    .sort();
}
