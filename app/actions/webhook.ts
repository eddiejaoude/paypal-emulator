"use server";

/**
 * Webhook management Server Actions.
 *
 * deleteWebhookEndpoint — removes an orphaned endpoint from PayPal AND the
 * local SQLite cache. Protects the currently-active tunnel endpoint by ID.
 */

import { revalidatePath } from "next/cache";
import { getPayPalToken, deletePayPalWebhookEndpoint } from "@/lib/paypal-api";
import { removeWebhookEndpoint } from "@/lib/sync-store";
import { getTunnelState } from "@/lib/tunnel";

export interface DeleteWebhookResult {
  success: boolean;
  error?: string;
}

/**
 * Delete a webhook endpoint from PayPal and remove it from the local cache.
 *
 * Guards:
 *  - Refuses to delete the currently-active tunnel webhook (would break live
 *    event delivery until the tunnel is restarted).
 *  - Swallows 404 from PayPal (endpoint already gone — still cleans up SQLite).
 */
export async function deleteWebhookEndpoint(
  id: string,
): Promise<DeleteWebhookResult> {
  // Safety check — never allow deleting the active tunnel endpoint
  const tunnelState = getTunnelState();
  if (tunnelState.webhookId === id) {
    return {
      success: false,
      error: "Cannot delete the active tunnel endpoint. Stop the tunnel first.",
    };
  }

  try {
    const token = await getPayPalToken();
    await deletePayPalWebhookEndpoint(token, id);
    await removeWebhookEndpoint(id);
    revalidatePath("/dashboard/webhooks");
    return { success: true };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Delete failed",
    };
  }
}
