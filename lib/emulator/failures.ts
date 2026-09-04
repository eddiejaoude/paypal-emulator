import "server-only";

import {
  debugId,
  informationLink,
  rateLimited,
  serverError,
  unprocessable,
  type EmulatorResponse,
} from "@/lib/emulator/wire";
import { invalid, validationFailure } from "@/lib/emulator/validate";

/**
 * Failure simulation — two triggers, one set of answers.
 *
 * ── Magic amounts (Studio's own) ─────────────────────────────────────────────
 *
 * The hardest part of a PayPal integration is the unhappy path, and the
 * happy-path-only emulator made it untestable offline. Stripe-style "magic
 * amounts" fix that: the CENTS of an order's amount select a failure
 * scenario, deterministically, with no configuration.
 *
 *   .19  INSTRUMENT_DECLINED — capture always fails 422. The recovery real
 *        integrations must implement is restarting the approval flow (or
 *        creating a new order with a different instrument/amount).
 *   .09  Capture DENIED — the capture call is accepted (201) but the payment
 *        is declined: captures[0].status = "DECLINED" and
 *        PAYMENT.CAPTURE.DENIED fires, mirroring PayPal's async denial.
 *   .29  RATE_LIMIT_REACHED — the FIRST capture attempt returns 429 with a
 *        Retry-After header; the retry succeeds. Transient, like real rate
 *        limits — and never cached by the idempotency layer.
 *   .59  INTERNAL_SERVER_ERROR — the FIRST capture attempt returns 500; the
 *        retry succeeds.
 *   .99  Slow response — capture succeeds after an 8s delay, so client
 *        timeout/abort handling can be exercised.
 *   .79  Disputed — capture succeeds, then the buyer immediately opens a
 *        dispute: CUSTOMER.DISPUTE.CREATED fires and the dispute appears on
 *        the Disputes page.
 *
 * Any other cents value behaves normally. Scenarios only exist offline (the
 * emulator refuses to run against real data).
 *
 * ── PayPal-Mock-Response (PayPal's own) ──────────────────────────────────────
 *
 * Magic amounts are Studio-only, so a decline proven offline had to be
 * re-proven by hand against the sandbox. PayPal's sandbox has its own
 * negative-testing switch — a request header naming the error to simulate:
 *
 *   PayPal-Mock-Response: {"mock_application_codes":"INSTRUMENT_DECLINED"}
 *
 * The emulator honours it, so the SAME request drives the SAME failure in
 * both modes. Where a code names a failure a magic amount already produces,
 * both triggers answer with the identical envelope — `scenarioFailure` below
 * is the single table both paths read — and the header wins when a request
 * carries both, because the header is the explicit instruction.
 *
 * Codes PayPal documents but the emulator has no scenario for are answered
 * anyway: they are error responses, not state, so nothing has to be modelled
 * to return the documented one.
 *
 * https://developer.paypal.com/tools/sandbox/negative-testing/request-headers/
 * https://developer.paypal.com/api/orders/v2/error-messages
 * https://developer.paypal.com/api/payments/v2/errors/
 */

/**
 * The scenarios that ARE an error response — the ones `scenarioFailure`
 * answers. Separated from the rest so a caller that has narrowed to one of
 * them gets a response back, not a maybe.
 */
export type ErrorScenario =
  | "instrument_declined"
  | "rate_limit"
  | "server_error";

/**
 * Every scenario. The four that are not an `ErrorScenario` answer 2xx and
 * differ in what they then do to the record — `capture_denied` and `echeck`
 * move the payment's status, `dispute` opens a case, `slow` just stalls — so
 * only the handler that owns the record can carry them out.
 */
export type FailureScenario =
  | ErrorScenario
  | "capture_denied"
  | "slow"
  | "dispute"
  | "echeck";

const SCENARIO_BY_CENTS: Record<number, FailureScenario> = {
  19: "instrument_declined",
  9: "capture_denied",
  29: "rate_limit",
  59: "server_error",
  99: "slow",
  // .49: eCheck — the capture call returns 201 but the money hasn't settled:
  // captures[0].status is PENDING (reason ECHECK), PAYMENT.CAPTURE.PENDING
  // fires, and settlement resolves later via the row's Settle buttons.
  49: "echeck",
  // .79: capture succeeds, then the buyer disputes it — fires
  // CUSTOMER.DISPUTE.CREATED so the dispute-handling path is exercisable.
  79: "dispute",
};

/** How long a `.99` capture stalls before succeeding. */
export const SLOW_RESPONSE_MS = 8_000;

/** The scenario an amount's cents select, or null for normal behaviour. */
export function failureScenarioFor(amount: number): FailureScenario | null {
  // Math.round guards float drift: 10.19 * 100 === 1018.9999…
  const cents = Math.round(amount * 100) % 100;
  return SCENARIO_BY_CENTS[cents] ?? null;
}

/**
 * PayPal's own wording for a declined instrument, plus how Studio produced
 * it. Both triggers quote it, so a handler branching on the text sees the
 * same string whichever one fired.
 */
const INSTRUMENT_DECLINED_DESCRIPTION =
  "The instrument presented was either declined by the processor or bank, " +
  "or it can't be used for this payment. (Simulated: an amount ending .19, " +
  "or PayPal-Mock-Response INSTRUMENT_DECLINED. Restart the approval flow " +
  "so the buyer picks another funding source, or use a different amount.)";

/**
 * THE failure table: the response each error scenario answers with.
 *
 * Read by the magic-amount path (the handlers) and by the header path (the
 * router hook), so the two can never drift — that equality is the whole
 * point of honouring PayPal's header at all.
 */
export function scenarioFailure(scenario: ErrorScenario): EmulatorResponse {
  switch (scenario) {
    case "instrument_declined":
      return unprocessable(
        "INSTRUMENT_DECLINED",
        INSTRUMENT_DECLINED_DESCRIPTION,
      );
    case "rate_limit":
      return rateLimited();
    case "server_error":
      return serverError();
  }
}

// ─── Transient-failure tracking ──────────────────────────────────────────────
//
// 429/500 scenarios fail once per key then succeed, so retry logic can be
// proven end-to-end. In-memory on purpose: transient failures ARE ephemeral,
// and a restart simply re-arms them. globalThis keeps the set across dev HMR.

const globalForTransient = globalThis as unknown as {
  __studioTransientFailures?: Set<string>;
};

/**
 * True exactly once per key: the first call records the key and returns true
 * (fail this attempt); every later call returns false (let the retry pass).
 */
export function shouldFailOnce(key: string): boolean {
  const seen = (globalForTransient.__studioTransientFailures ??= new Set());
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ─── PayPal-Mock-Response ────────────────────────────────────────────────────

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
type MockEnvelope =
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
type MockCode =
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
const MOCK_CODES: Record<string, MockCode> = {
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

/** The status and top-level `message` PayPal pairs with each envelope name. */
const ENVELOPES: Record<
  Exclude<MockEnvelope, "UNPROCESSABLE_ENTITY" | "INVALID_REQUEST">,
  { status: number; message: string }
> = {
  NOT_AUTHORIZED: {
    status: 403,
    message: "Authorization failed due to insufficient permissions.",
  },
  AUTHENTICATION_FAILURE: {
    status: 401,
    message:
      "Authentication failed due to missing authorization header, or " +
      "invalid authentication credentials.",
  },
  RESOURCE_NOT_FOUND: {
    status: 404,
    message: "The specified resource does not exist.",
  },
  RESOURCE_CONFLICT: {
    status: 409,
    message:
      "The server has detected a conflict while processing this request.",
  },
};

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
 * The `mock_application_codes` value a request carries, or null.
 *
 * PayPal specifies the header as a JSON object; a value that is not one is
 * ignored rather than refused, which is how the sandbox treats it — the
 * header is a test aid, and failing the request because the aid was
 * malformed would hide the response the caller was actually testing.
 */
function mockApplicationCode(headers: Headers): string | null {
  const raw = headers.get("paypal-mock-response");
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

/** The response one documented code names, built from its envelope. */
function mockCodeFailure(entry: MockCode, code: string): EmulatorResponse {
  if ("scenario" in entry) return scenarioFailure(entry.scenario);
  if (entry.envelope === "UNPROCESSABLE_ENTITY") {
    return unprocessable(code, entry.description);
  }
  if (entry.envelope === "INVALID_REQUEST") {
    // The 400 envelope is validate.ts's, so a mocked schema failure is
    // byte-identical to one the emulator's own validation produces.
    return validationFailure(
      invalid(
        code as Parameters<typeof invalid>[0],
        undefined,
        entry.description,
      ),
    );
  }
  const envelope = ENVELOPES[entry.envelope];
  return {
    status: envelope.status,
    body: {
      name: entry.envelope,
      message: envelope.message,
      debug_id: debugId(),
      details: [{ issue: code, description: entry.description }],
      links: [informationLink(code)],
    },
  };
}

/**
 * The failure a request's `PayPal-Mock-Response` header asks for, or null
 * when it asks for nothing this endpoint documents. One call, from the
 * router, next to the OpenAPI gate.
 *
 * This runs BEFORE the handler, which is what makes the header beat a magic
 * amount when a request carries both: the amount only decides anything once
 * the handler it belongs to is reached.
 */
export function mockResponseFailure(
  method: string,
  segments: string[],
  headers: Headers | undefined,
): EmulatorResponse | null {
  if (!headers) return null;
  const code = mockApplicationCode(headers);
  if (!code) return null;
  const operation = mockOperationFor(method, segments);
  if (!operation) return null;
  const entry = MOCK_CODES[code];
  if (!entry || !entry.operations.includes(operation)) return null;
  return mockCodeFailure(entry, code);
}

/** The codes the emulator honours on an operation — the docs page reads this. */
export function mockCodesFor(operation: MockOperation): string[] {
  return Object.entries(MOCK_CODES)
    .filter(([, entry]) => entry.operations.includes(operation))
    .map(([code]) => code)
    .sort();
}
