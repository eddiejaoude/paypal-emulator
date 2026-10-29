"use server";

/**
 * Server Action behind "Check PayPal status" (#1192). The one way PayPal
 * Emulator reads PayPal's status feed, and only because the developer
 * pressed the button: lib/paypal-status.ts makes one GET to
 * paypal-status.com with no credentials and no API data.
 *
 * Refused in the sandbox snapshot, whose promise is that PayPal Emulator
 * makes no PayPal calls at all; the status page link beside the button still
 * works there, because following it is the developer's own request.
 */

import {
  assertLocalRequest,
  refuseInSnapshot,
  type ActionResult,
} from "@/app/actions/result";
import {
  checkSandboxStatus,
  type PayPalStatusReport,
} from "@/lib/paypal-status";

export type PayPalStatusCheck = ActionResult<{ report?: PayPalStatusReport }>;

export async function checkPayPalSandboxStatus(): Promise<PayPalStatusCheck> {
  await assertLocalRequest("PayPal status check");
  const frozen = refuseInSnapshot("Checking PayPal status");
  if (frozen) return frozen;
  return { success: true, report: await checkSandboxStatus() };
}
