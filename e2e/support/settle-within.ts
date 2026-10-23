/**
 * `work`'s result, or null when it has not settled within `ms` (#1074).
 *
 * For a teardown that must not wait on a page that has stopped answering:
 * e2e/support/coverage-fixture.ts bounds stopJSCoverage with it.
 *
 * A rejection inside the window propagates, so a page that fails loudly still
 * fails the teardown. One that arrives after the deadline is the context
 * closing under work the caller already gave up on and has recorded. The race
 * has already subscribed to `work`, so that late rejection counts as handled
 * and never reaches the worker as an unhandled rejection.
 */
export async function settleWithin<T>(
  work: Promise<T>,
  ms: number,
): Promise<T | null> {
  const deadline = Promise.withResolvers<null>();
  const timer = setTimeout(() => deadline.resolve(null), ms);
  try {
    return await Promise.race([work, deadline.promise]);
  } finally {
    clearTimeout(timer);
  }
}
