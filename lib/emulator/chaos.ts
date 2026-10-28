import "server-only";

/**
 * Chaos, applied — reading the persisted settings (lib/chaos.ts) and turning
 * them into what an emulated call actually gets.
 *
 * Persisted in the SHARED config (lib/state-store.ts), not per environment:
 * chaos is a property of the developer's test session, and flipping between
 * offline and sandbox mid-experiment must not silently turn it off.
 */

import { getConfig, setConfig } from "@/lib/state-store";
import { CHAOS_OFF, clampChaos, type ChaosSettings } from "@/lib/chaos";
import {
  rateLimited,
  serverError,
  type EmulatorResponse,
} from "@/lib/emulator/wire";

const LATENCY_KEY = "chaos_latency_ms";
const ERROR_RATE_KEY = "chaos_error_rate";
const RATE_LIMIT_KEY = "chaos_rate_limit_rate";
const RETRY_AFTER_KEY = "chaos_retry_after";

/**
 * The persisted settings, clamped. On the hot path of every emulated call,
 * and cheap there: the four reads come out of one already-parsed state file
 * (lib/state-store.ts re-parses only when the file's mtime changes).
 */
export async function getChaosSettings(): Promise<ChaosSettings> {
  const [latencyMs, errorRate, rateLimitRate, retryAfterSeconds] =
    await Promise.all([
      getConfig(LATENCY_KEY, String(CHAOS_OFF.latencyMs)),
      getConfig(ERROR_RATE_KEY, String(CHAOS_OFF.errorRate)),
      getConfig(RATE_LIMIT_KEY, String(CHAOS_OFF.rateLimitRate)),
      getConfig(RETRY_AFTER_KEY, String(CHAOS_OFF.retryAfterSeconds)),
    ]);
  return clampChaos({
    latencyMs,
    errorRate,
    rateLimitRate,
    retryAfterSeconds,
  });
}

/** Persist all four knobs, and report what was stored. */
export async function setChaosSettings(
  settings: ChaosSettings,
): Promise<ChaosSettings> {
  const clamped = clampChaos(settings);
  await Promise.all([
    setConfig(LATENCY_KEY, String(clamped.latencyMs)),
    setConfig(ERROR_RATE_KEY, String(clamped.errorRate)),
    setConfig(RATE_LIMIT_KEY, String(clamped.rateLimitRate)),
    setConfig(RETRY_AFTER_KEY, String(clamped.retryAfterSeconds)),
  ]);
  return clamped;
}

/**
 * The failure this request draws, or null to let it through.
 *
 * The rolls are injected so the caller can be deterministic — the unit tests
 * pass their own, and a 0% or 100% setting must not depend on a random number
 * at all. Two INDEPENDENT draws: a 20% error rate and a 20% throttle rate
 * each mean 20%, not "20% of whatever the other one let through". The
 * throttle is checked first because that is the order PayPal decides in — it
 * admits a request before it tries to serve it.
 */
export function chaosFailure(
  settings: ChaosSettings,
  rateLimitRoll: number = Math.random(),
  errorRoll: number = Math.random(),
): EmulatorResponse | null {
  if (
    settings.rateLimitRate > 0 &&
    rateLimitRoll * 100 < settings.rateLimitRate
  ) {
    return rateLimited({
      retryAfter: settings.retryAfterSeconds,
      reason:
        `(Simulated: PayPal Emulator's chaos settings throttle ` +
        `${settings.rateLimitRate}% of emulated calls: honor Retry-After ` +
        `and retry, or turn chaos off in Settings.)`,
    });
  }
  if (settings.errorRate > 0 && errorRoll * 100 < settings.errorRate) {
    return serverError(
      `(Simulated: PayPal Emulator's chaos settings fail ${settings.errorRate}% of ` +
        `emulated calls: retry, or turn chaos off in Settings.)`,
    );
  }
  return null;
}
