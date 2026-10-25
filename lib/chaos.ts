/**
 * Global chaos settings — latency, errors and throttling the emulator
 * applies to EVERY call.
 *
 * Magic amounts and `PayPal-Mock-Response` both simulate ONE failure at ONE
 * step: you already know which call you are testing, and you make that call
 * fail. That is the wrong shape for the question a whole flow raises — does
 * checkout survive a PayPal that is slow, flaky and rate-limiting? — because
 * the answer depends on the calls you did not think to break. Chaos is the
 * blunt instrument for that: set it once in Settings, then drive the app
 * normally and watch what falls over.
 *
 * The knobs are the three conditions real integrations meet:
 *
 *   latency      added to every response, so a 200 that arrives in 4s
 *                exercises the timeouts and spinners a fast emulator hides.
 *   error rate   the share of calls answered `500 INTERNAL_SERVER_ERROR`.
 *   429 rate     the share answered `429 RATE_LIMIT_REACHED` with the
 *                `Retry-After` header a backoff is supposed to honour.
 *
 * This module is a zero-import leaf, like lib/env-flags.ts, because both
 * sides need it: the Settings form and the header chip are client components,
 * and lib/emulator/chaos.ts — which reads the stored values and applies them
 * — is server-only. One definition of the shape, the bounds and the wording,
 * rather than a copy per side.
 */

export interface ChaosSettings {
  /** Milliseconds added to every emulated response. */
  latencyMs: number;
  /** Percentage of calls answered 500. */
  errorRate: number;
  /** Percentage of calls answered 429. */
  rateLimitRate: number;
  /** The `Retry-After` value, in seconds, on a chaos 429. */
  retryAfterSeconds: number;
}

/** Every knob at rest — what a PayPal Emulator with no chaos configured reports. */
export const CHAOS_OFF: ChaosSettings = {
  latencyMs: 0,
  errorRate: 0,
  rateLimitRate: 0,
  retryAfterSeconds: 1,
};

/**
 * Ceilings, so a typo cannot wedge PayPal Emulator. 30s of added latency is past every
 * client timeout worth testing, and 300s is the longest Retry-After PayPal
 * documents.
 */
export const CHAOS_MAX_LATENCY_MS = 30_000;
export const CHAOS_MAX_RETRY_AFTER_SECONDS = 300;

/** A value as a whole number inside `[min, max]`, or the fallback. */
function clampedInt(
  raw: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  const value = Math.round(Number(raw));
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/**
 * Settings from anywhere — a typed form, a stored string, a hand-edited
 * state.json — brought inside their bounds. Applied on the way in AND on the
 * way out: a file edited by hand never reaches the emulator unclamped, and a
 * form that typed 500% is told it stored 100.
 */
export function clampChaos(settings: {
  latencyMs: unknown;
  errorRate: unknown;
  rateLimitRate: unknown;
  retryAfterSeconds: unknown;
}): ChaosSettings {
  return {
    latencyMs: clampedInt(settings.latencyMs, 0, CHAOS_MAX_LATENCY_MS, 0),
    errorRate: clampedInt(settings.errorRate, 0, 100, 0),
    rateLimitRate: clampedInt(settings.rateLimitRate, 0, 100, 0),
    retryAfterSeconds: clampedInt(
      settings.retryAfterSeconds,
      1,
      CHAOS_MAX_RETRY_AFTER_SECONDS,
      1,
    ),
  };
}

/**
 * True when chaos would change anything. `retryAfterSeconds` is deliberately
 * not counted: it only decorates a 429 that the 429 rate has to produce
 * first, so on its own it is not chaos.
 */
export function chaosEnabled(settings: ChaosSettings): boolean {
  return (
    settings.latencyMs > 0 ||
    settings.errorRate > 0 ||
    settings.rateLimitRate > 0
  );
}

/** One line for the header chip and the Settings summary. */
export function chaosSummary(settings: ChaosSettings): string {
  const parts: string[] = [];
  if (settings.latencyMs > 0) parts.push(`+${settings.latencyMs}ms`);
  if (settings.errorRate > 0) parts.push(`${settings.errorRate}% 500s`);
  if (settings.rateLimitRate > 0) parts.push(`${settings.rateLimitRate}% 429s`);
  return parts.join(" · ");
}
