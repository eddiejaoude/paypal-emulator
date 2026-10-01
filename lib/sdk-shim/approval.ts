import "server-only";

import { getOrderById, getSubscriberById } from "@/lib/sync-store";
import { getVaultTokenById } from "@/lib/vault-store";
import type { SdkShimApproval } from "@/lib/sdk-shim/protocol";

/**
 * Whether the buyer approved the token the shim's checkout popup was opened
 * for, read from Studio's own records (#620).
 *
 * The three resources the shim's sessions create, each with the status that
 * means "the buyer said yes" (lib/emulator/handlers/approve.ts writes them):
 *
 *   - an order: APPROVED, after which the app captures it;
 *   - a subscription: ACTIVE, or APPROVED when its start_time is still in the
 *     future (billing waits for the date, the approval has happened);
 *   - a setup token: APPROVED, after which the app exchanges it.
 *
 * Anything else, PENDING above all, is the buyer cancelling or closing the
 * window, which is what the shim reports through onCancel.
 *
 * Null when Studio holds no such token.
 */
export async function readShimApproval(
  token: string,
): Promise<SdkShimApproval | null> {
  const setup = await getVaultTokenById(token);
  if (setup?.kind === "SETUP") {
    return {
      token,
      kind: "setup-token",
      status: setup.status,
      approved: setup.status === "APPROVED",
    };
  }
  if (token.startsWith("I-")) {
    const sub = await getSubscriberById(token);
    if (!sub) return null;
    return {
      token,
      kind: "subscription",
      status: sub.status,
      approved: sub.status === "ACTIVE" || sub.status === "APPROVED",
    };
  }
  const order = await getOrderById(token);
  if (!order) return null;
  return {
    token,
    kind: "order",
    status: order.status,
    approved: order.status === "APPROVED",
  };
}
