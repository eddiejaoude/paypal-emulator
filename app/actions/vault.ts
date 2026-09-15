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
 * only in Studio's offline database. Deleting a real customer's saved
 * instrument is not something a development tool should offer.
 */

import { handleEmulatorRequest } from "@/lib/emulator/handlers";
import {
  type ActionResult,
  fail,
  failThrown,
  refreshDashboard,
  requireOffline,
} from "@/app/actions/result";

export type VaultActionResult = ActionResult<{ firedEvent?: string }>;

const OFFLINE_ONLY =
  "Deleting a saved payment method is offline-only — Studio's vault holds " +
  "emulator tokens, and a real customer's instrument is theirs to remove.";

/** Delete one payment token; fires VAULT.PAYMENT-TOKEN.DELETED. */
export async function deletePaymentTokenAction(
  tokenId: string,
): Promise<VaultActionResult> {
  const refusal = await requireOffline(OFFLINE_ONLY);
  if (refusal) return refusal;
  try {
    const response = await handleEmulatorRequest(
      "DELETE",
      ["v3", "vault", "payment-tokens", tokenId],
      {},
    );
    if (response.status !== 204) {
      const body = (response.body ?? {}) as { message?: string };
      // `||`, not `??`, and no token id in the sentence: an empty `message`
      // is a body that said nothing, and an id is not something to tell a
      // reader who is looking at the row it names (#426).
      return fail(
        body.message ||
          "Studio's emulator refused to forget that payment method and " +
            "gave no reason. Reload the page to see whether it went, then " +
            "try again.",
      );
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
