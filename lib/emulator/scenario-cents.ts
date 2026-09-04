/**
 * Which failure scenario each cents value selects — the catalogue, split out
 * from the machinery that answers it (`lib/emulator/failures.ts`).
 *
 * The split exists so a surface that only needs to COUNT the scenarios can
 * read the table without importing the emulator: `failures.ts` is
 * `server-only` and pulls in the wire/validation layer, which the public
 * landing page (a static Server Component) and the Playwright specs must not
 * drag in. This module has no imports at all, so `FAILURE_SCENARIO_COUNT` is
 * safe everywhere and the homepage's "N failure scenarios" stat is derived
 * from the same table the emulator dispatches on — an eighth magic amount
 * updates the claim by itself.
 *
 * The narrative documentation of each scenario stays with the code that
 * carries it out, in `failures.ts`.
 */

/**
 * The scenarios that ARE an error response — the ones `scenarioFailure`
 * answers. Separated from the rest so a caller that has narrowed to one of
 * them gets a response back, not a maybe.
 */
export type ErrorScenario =
  "instrument_declined" | "rate_limit" | "server_error";

/**
 * Every scenario. The four that are not an `ErrorScenario` answer 2xx and
 * differ in what they then do to the record — `capture_denied` and `echeck`
 * move the payment's status, `dispute` opens a case, `slow` just stalls — so
 * only the handler that owns the record can carry them out.
 */
export type FailureScenario =
  ErrorScenario | "capture_denied" | "slow" | "dispute" | "echeck";

export const SCENARIO_BY_CENTS: Record<number, FailureScenario> = {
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

/**
 * How many magic-amount scenarios exist. Rendered on the landing page and
 * asserted in `e2e/landing.spec.ts`, so the homepage cannot claim a number
 * the emulator does not have.
 */
export const FAILURE_SCENARIO_COUNT = Object.keys(SCENARIO_BY_CENTS).length;
