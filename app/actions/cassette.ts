"use server";

/**
 * Cassette Server Actions — the Settings section's three controls.
 *
 * Each one is local control over what the proxy does with real credentials and
 * with recorded traffic, so each goes through `assertLocalRequest`: a tunnelled
 * or cross-origin caller must not be able to start a recording, point PayPal Emulator at
 * a cassette, or delete one (#24).
 *
 * The mode gate lives here rather than in the component: record needs a real
 * target (there is nothing worth recording off the emulator) and replay needs
 * offline (a cassette miss falls through to the emulator, which only exists as
 * the target offline). A disabled radio is a hint; this is the rule.
 */

import {
  type ActionResult,
  assertLocalRequest,
  fail,
  refreshDashboard,
} from "@/app/actions/result";
import { isCassetteMode } from "@/lib/cassette";
import {
  deleteCassette,
  setCassetteMode,
  setStrictReplay,
} from "@/lib/cassette-store";
import { isOffline } from "@/lib/env";

export type CassetteModeResult = ActionResult<{ session?: string | null }>;

/**
 * Switch cassette mode. Returns the cassette the recording session will append
 * to, so the UI can name the file the developer is about to fill.
 */
export async function updateCassetteMode(
  mode: string,
): Promise<CassetteModeResult> {
  await assertLocalRequest("cassette mode");
  if (!isCassetteMode(mode)) return fail(`Unknown cassette mode: ${mode}`);
  const offline = await isOffline();
  if (mode === "record" && offline) {
    return fail(
      "Recording needs a real target. Switch PayPal Emulator to Sandbox first: " +
        "there is nothing to record off the emulator.",
    );
  }
  if (mode === "replay" && !offline) {
    return fail(
      "Replay serves recorded answers instead of calling PayPal, so it only " +
        "runs offline. Switch PayPal Emulator to Offline first.",
    );
  }
  const { session } = await setCassetteMode(mode);
  refreshDashboard();
  return { success: true, session };
}

/**
 * Strict replay: answer an unrecorded request with 599 PAYPAL_EMULATOR_CASSETTE_MISS
 * instead of falling through to the emulator. What a CI run wants, so a
 * missing recording fails loudly rather than passing against a different
 * implementation.
 */
export async function updateCassetteStrict(
  strict: boolean,
): Promise<ActionResult> {
  await assertLocalRequest("cassette strict mode");
  await setStrictReplay(strict);
  refreshDashboard();
  return { success: true };
}

/** Delete one cassette file. */
export async function removeCassette(name: string): Promise<ActionResult> {
  await assertLocalRequest("cassette deletion");
  if (!(await deleteCassette(name))) return fail(`No such cassette: ${name}`);
  refreshDashboard();
  return { success: true };
}
