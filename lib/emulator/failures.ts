import "server-only";

import {
  debugId,
  informationLink,
  rateLimited,
  serverError,
  unprocessable,
  type EmulatorResponse,
  type LinkDecoration,
} from "@/lib/emulator/wire";
import { invalid, validationFailure } from "@/lib/emulator/validate";
import {
  SCENARIO_BY_CENTS,
  type ErrorScenario,
  type FailureScenario,
} from "@/lib/emulator/scenario-cents";
import {
  INSTRUMENT_DECLINED_DESCRIPTION,
  MOCK_CODES,
  MOCK_ENVELOPE_STATUS,
  mockApplicationCode,
  mockOperationFor,
  type MockCode,
  type MockEnvelope,
  type MockOperation,
} from "@/lib/emulator/mock-codes";

// The scenario names and the cents that select them live in a leaf module so
// the landing page can count them without importing this server-only one;
// re-exported here because this is where callers reason about scenarios.
export type { ErrorScenario, FailureScenario };

/**
 * Failure simulation — two triggers, one set of answers.
 *
 * ── Magic amounts (PayPal Emulator's own) ─────────────────────────────────────────────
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
 * emulator refuses to run against real data). The cents → scenario table
 * itself is `lib/emulator/scenario-cents.ts`, so surfaces that only count the
 * scenarios (the landing page's stats strip) need not import this module.
 *
 * ── PayPal-Mock-Response (PayPal's own) ──────────────────────────────────────
 *
 * Magic amounts are PayPal Emulator-only, so a decline proven offline had to be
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

/** How long a `.99` capture stalls before succeeding. */
export const SLOW_RESPONSE_MS = 8_000;

/** The scenario an amount's cents select, or null for normal behaviour. */
export function failureScenarioFor(amount: number): FailureScenario | null {
  // Math.round guards float drift: 10.19 * 100 === 1018.9999…
  const cents = Math.round(amount * 100) % 100;
  return SCENARIO_BY_CENTS[cents] ?? null;
}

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
  __paypalEmulatorTransientFailures?: Set<string>;
};

/**
 * True exactly once per key: the first call records the key and returns true
 * (fail this attempt); every later call returns false (let the retry pass).
 */
export function shouldFailOnce(key: string): boolean {
  const seen = (globalForTransient.__paypalEmulatorTransientFailures ??=
    new Set());
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
}

// ─── PayPal-Mock-Response ────────────────────────────────────────────────────
//
// Which codes exist and where PayPal documents them is data, in
// lib/emulator/mock-codes.ts. What follows is how the emulator answers one.

/** The top-level `message` PayPal pairs with each envelope name. */
const ENVELOPE_MESSAGES: Record<
  Exclude<MockEnvelope, "UNPROCESSABLE_ENTITY" | "INVALID_REQUEST">,
  string
> = {
  NOT_AUTHORIZED: "Authorization failed due to insufficient permissions.",
  AUTHENTICATION_FAILURE:
    "Authentication failed due to missing authorization header, or " +
    "invalid authentication credentials.",
  RESOURCE_NOT_FOUND: "The specified resource does not exist.",
  RESOURCE_CONFLICT:
    "The server has detected a conflict while processing this request.",
};

/**
 * The link decoration a mocked refusal inherits from its route. Payments v2
 * varies by route, so its 422 and linked 404, 401, 403, and 409 envelopes
 * follow the same map as refusals produced by the store. The 401, 403, and
 * 409 shapes are unmeasured. Orders v2 keeps the shared default.
 */
const MOCK_ROUTE_DECORATION: Partial<Record<MockOperation, LinkDecoration>> = {
  "payments.authorizations.get": "none",
  "payments.authorizations.capture": "encType",
  "payments.authorizations.void": "none",
  "payments.captures.get": "none",
  "payments.captures.refund": "none",
  "payments.refunds.get": "none",
};

/** The response one documented code names, built from its envelope. */
function mockCodeFailure(
  entry: MockCode,
  code: string,
  operation: MockOperation,
): EmulatorResponse {
  if ("scenario" in entry) return scenarioFailure(entry.scenario);
  const decoration = MOCK_ROUTE_DECORATION[operation] ?? "method";
  if (entry.envelope === "UNPROCESSABLE_ENTITY") {
    return unprocessable(code, entry.description, {}, decoration);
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
  return {
    status: MOCK_ENVELOPE_STATUS[entry.envelope],
    body: {
      name: entry.envelope,
      message: ENVELOPE_MESSAGES[entry.envelope],
      debug_id: debugId(),
      details: [{ issue: code, description: entry.description }],
      links: [informationLink(code, decoration)],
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
  const code = mockApplicationCode(headers.get("paypal-mock-response"));
  if (!code) return null;
  const operation = mockOperationFor(method, segments);
  if (!operation) return null;
  // Own keys only: MOCK_CODES is an object literal, so a header naming
  // `constructor` or `__proto__` would otherwise find Object's members and
  // throw on `.operations` instead of being ignored like any unknown code.
  if (!Object.hasOwn(MOCK_CODES, code)) return null;
  const entry = MOCK_CODES[code];
  if (!entry || !entry.operations.includes(operation)) return null;
  return mockCodeFailure(entry, code, operation);
}
