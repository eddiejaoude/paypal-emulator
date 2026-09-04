/**
 * Wait, then continue.
 *
 * Two callers had a byte-identical private copy: the PayPal HTTP client's
 * retry backoff (lib/paypal-http.ts) and the emulator's slow-response
 * simulation (lib/emulator/failures.ts, which exported it — a timer helper on
 * a failure catalogue's public surface is how an unrelated module ends up
 * importing the failure catalogue). One leaf, no imports of its own, so
 * anything may reach it.
 *
 * The timer is a real `setTimeout`, which is what lets `vi.useFakeTimers()`
 * drive it: the emulator's slow-response tests advance the clock rather than
 * waiting eight seconds.
 */
export function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}
