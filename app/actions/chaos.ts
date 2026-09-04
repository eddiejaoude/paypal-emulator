"use server";

/**
 * The chaos Server Action — the Settings switch behind lib/chaos.ts.
 *
 * Writing this changes how EVERY emulated call answers for as long as the
 * settings stay set, so the request has to be this machine's own:
 * `assertLocalRequest` refuses a tunnelled or cross-origin invocation rather
 * than letting a page the developer happened to visit turn their emulator
 * flaky (#24).
 */

import {
  assertLocalRequest,
  refreshDashboard,
  type ActionResult,
} from "@/app/actions/result";
import { type ChaosSettings } from "@/lib/chaos";
import { getChaosSettings, setChaosSettings } from "@/lib/emulator/chaos";

export type ChaosResult = ActionResult<{ settings: ChaosSettings }>;

/**
 * Persist all four knobs and report what was actually stored — clamped, so a
 * typed 500% comes back as 100 and the form corrects itself instead of
 * claiming a value the emulator will never use. Turning chaos off is this
 * same action with zeros.
 *
 * The four numbers are checked before the write, not clamped into existence.
 * `clampChaos` reads `unknown` and substitutes a fallback, which is right for
 * a hand-edited state.json but wrong for a request: a POST carrying
 * `latencyMs: "lots"` would silently store 0 and be told chaos was applied.
 * Only the shape is checked here — the BOUNDS stay `clampChaos`'s job, so
 * the settings a form types and the settings a file holds are bounded by one
 * piece of code.
 */
export async function updateChaosSettings(
  settings: ChaosSettings,
): Promise<ChaosResult> {
  await assertLocalRequest("chaos settings");

  // Named one by one, the way `clampChaos` names them: a knob added to
  // ChaosSettings has to be handled in both places anyway, and a loop over a
  // key list would only look exhaustive.
  const wellFormed =
    typeof settings === "object" &&
    settings !== null &&
    Number.isFinite(settings.latencyMs) &&
    Number.isFinite(settings.errorRate) &&
    Number.isFinite(settings.rateLimitRate) &&
    Number.isFinite(settings.retryAfterSeconds);
  if (!wellFormed) {
    return {
      success: false,
      error:
        "Chaos settings need a number for the latency, the error rate, the " +
        "rate-limit rate and the Retry-After.",
      // What is stored, so a refused write leaves the form showing the truth
      // rather than the values it just tried to save.
      settings: await getChaosSettings(),
    };
  }

  const stored = await setChaosSettings(settings);
  // The header's chaos chip is server-rendered by the dashboard layout, so it
  // only changes when that layout re-renders.
  refreshDashboard();
  return { success: true, settings: stored };
}
