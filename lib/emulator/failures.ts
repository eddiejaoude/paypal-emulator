import "server-only";

/**
 * Failure simulation — magic amounts.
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
 */

export type FailureScenario =
  | "instrument_declined"
  | "capture_denied"
  | "rate_limit"
  | "server_error"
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
