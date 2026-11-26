"use server";

/**
 * The one thing a merchant can do to a saved payment method from the
 * dashboard: forget it.
 *
 * It drives the emulator's own DELETE endpoint rather than the store, so the
 * button and a developer's `DELETE /v3/vault/payment-tokens/{id}` reach the
 * same guard and fire the same VAULT.PAYMENT-TOKEN.DELETED — which is the
 * event a subscription business must handle, because the next off-session
 * charge against that token will fail.
 *
 * Offline-only, like the invoice and payout actions: vaulted tokens exist
 * only in PayPal Emulator's offline database. Deleting a real customer's saved
 * instrument is not something a development tool should offer. Offline-only
 * gates the mode, not the caller, so the action also goes through
 * `assertLocalRequest` (#525).
 */

import { recordedEmulatorCall } from "@/lib/api-log-record";
import { handleEmulatorRequest } from "@/lib/emulator/handlers";
import {
  type ActionResult,
  assertLocalRequest,
  fail,
  failThrown,
  handlerAnswer,
  refreshDashboard,
  requireOffline,
  refuseInSnapshot,
} from "@/app/actions/result";
import { errorBodyMessage } from "@/lib/paypal-errors";

export type VaultActionResult = ActionResult<{ firedEvent?: string }>;

const OFFLINE_ONLY =
  "Deleting a saved payment method is offline-only: PayPal Emulator's vault holds " +
  "emulator tokens, and a real customer's instrument is theirs to remove.";

/**
 * What the reader is told when the emulator refused the delete and gave no
 * reason: an error body carrying neither `details[0].description` nor
 * `message`. No token id in it: an id is not something to tell a reader who
 * is looking at the row it names (#426).
 */
const EMULATOR_REFUSED =
  "The local emulator refused to forget that payment method and gave no " +
  "reason. Reload the page to see whether it went, then try again.";

/** Delete one payment token; fires VAULT.PAYMENT-TOKEN.DELETED. */
export async function deletePaymentTokenAction(
  tokenId: string,
): Promise<VaultActionResult> {
  await assertLocalRequest("saved payment method deletion");
  const frozen = refuseInSnapshot("Deleting a saved payment method");
  if (frozen) return frozen;
  const refusal = await requireOffline(OFFLINE_ONLY);
  if (refusal) return refusal;
  try {
    // Recorded as the DELETE it stands in for (#1239): no HTTP is involved,
    // so this call is where the write passes through. handlerAnswer wraps
    // the recording too, so the log keeps the handler's own message while
    // the reader gets a reference (#1164).
    const response = await handlerAnswer(() =>
      recordedEmulatorCall(
        {
          method: "DELETE",
          path: `/v3/vault/payment-tokens/${encodeURIComponent(tokenId)}`,
        },
        () =>
          handleEmulatorRequest(
            "DELETE",
            ["v3", "vault", "payment-tokens", tokenId],
            {},
          ),
      ),
    );
    if (response.status !== 204) {
      // `details[0].description` ahead of `message` now, where this copy read
      // `message` only: the emulator's vault refusals carry both, and the
      // detail is the specific rule that refused (#431).
      return fail(errorBodyMessage(response.body, EMULATOR_REFUSED));
    }
    refreshDashboard();
    return {
      success: true,
      firedEvent: "VAULT.PAYMENT-TOKEN.DELETED",
    };
  } catch (err) {
    return failThrown("forget that payment method", err);
  }
}
