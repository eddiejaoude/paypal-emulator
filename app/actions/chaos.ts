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
import { setChaosSettings } from "@/lib/emulator/chaos";

export type ChaosResult = ActionResult<{ settings: ChaosSettings }>;

/**
 * Persist all four knobs and report what was actually stored — clamped, so a
 * typed 500% comes back as 100 and the form corrects itself instead of
 * claiming a value the emulator will never use. Turning chaos off is this
 * same action with zeros.
 */
export async function updateChaosSettings(
  settings: ChaosSettings,
): Promise<ChaosResult> {
  await assertLocalRequest("chaos settings");
  const stored = await setChaosSettings(settings);
  // The header's chaos chip is server-rendered by the dashboard layout, so it
  // only changes when that layout re-renders.
  refreshDashboard();
  return { success: true, settings: stored };
}
