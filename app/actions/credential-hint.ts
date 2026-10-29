"use server";

/**
 * Server Action for the credential/target mismatch hint (#1192).
 *
 * Dismissal is a row id in state.json (lib/credential-hint.ts), so it calls
 * nothing at PayPal and writes no database: the sandbox snapshot lets it
 * through for that reason, as it does the first-session card's dismissal.
 */

import {
  assertLocalRequest,
  fail,
  refreshDashboard,
  type ActionResult,
} from "@/app/actions/result";
import { dismissCredentialHint } from "@/lib/credential-hint";

/** Longer than any id the proxy mints (`req-<ms>-<6 chars>`), with room. */
const MAX_EXCHANGE_ID_LENGTH = 64;

export async function dismissCredentialHintFor(
  exchangeId: unknown,
): Promise<ActionResult> {
  await assertLocalRequest("credential hint");
  // A Server Action is a public endpoint, so the id is checked, not trusted:
  // it is only ever compared with a row id, and a bounded string is all
  // state.json should hold for it.
  if (
    typeof exchangeId !== "string" ||
    exchangeId.length === 0 ||
    exchangeId.length > MAX_EXCHANGE_ID_LENGTH
  ) {
    return fail("Name the token request to hide the hint for by its row id.");
  }
  await dismissCredentialHint(exchangeId);
  // The two pages that render the hint; the dismissing tab re-renders
  // without it.
  refreshDashboard({ paths: ["/dashboard", "/dashboard/requests"] });
  return { success: true };
}
