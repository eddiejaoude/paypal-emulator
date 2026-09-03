"use server";

/**
 * Dispute Server Actions — open a simulated dispute against a captured
 * order, and resolve disputes the way real merchants can: accept the claim
 * (buyer wins, capture refunded) or settle via the sandbox-only adjudicate
 * endpoint. Offline-only: real disputes are created by buyers and managed in
 * PayPal's resolution centre.
 */

import { revalidatePath } from "next/cache";
import { isOffline } from "@/lib/env";
import { getOrderById } from "@/lib/sync-store";
import { isDisputeReason } from "@/lib/dispute-store";
import {
  handleEmulatorRequest,
  openDisputeForOrder,
} from "@/lib/emulator/handlers";
import { WEBHOOK_EVENTS } from "@/types";

export interface DisputeActionResult {
  success: boolean;
  error?: string;
  /**
   * The webhook this action fired. Resolutions also refund the capture when
   * the buyer wins, but only if that capture is still COMPLETED — a
   * condition this layer cannot see — so only the event that always fires is
   * reported, never a refund that may not have happened.
   */
  firedEvent?: string;
}

const OFFLINE_ONLY =
  "Disputes are simulated offline-only — real disputes are opened by buyers " +
  "and managed in PayPal's Resolution Center.";

/** Open a simulated dispute against a COMPLETED order. */
export async function simulateDispute(
  orderId: string,
  reason: string,
): Promise<DisputeActionResult> {
  if (!(await isOffline())) return { success: false, error: OFFLINE_ONLY };
  if (!isDisputeReason(reason)) {
    return { success: false, error: "Unknown dispute reason." };
  }

  const order = await getOrderById(orderId);
  if (!order) return { success: false, error: `Order ${orderId} not found` };
  if (order.status !== "COMPLETED") {
    return {
      success: false,
      error: `Only captured (COMPLETED) payments can be disputed — this order is ${order.status}.`,
    };
  }

  try {
    await openDisputeForOrder(order, reason);
    revalidatePath("/dashboard", "layout");
    return { success: true };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Simulation failed",
    };
  }
}

function emulatorError(body: unknown): string {
  const b = body as {
    message?: string;
    details?: Array<{ description?: string }>;
  } | null;
  return b?.details?.[0]?.description ?? b?.message ?? "Action failed";
}

/** Accept liability — resolves in the buyer's favour and refunds. */
export async function acceptClaim(
  disputeId: string,
): Promise<DisputeActionResult> {
  if (!(await isOffline())) return { success: false, error: OFFLINE_ONLY };
  const res = await handleEmulatorRequest(
    "POST",
    ["v1", "customer", "disputes", disputeId, "accept-claim"],
    {},
  );
  if (res.status !== 200) {
    return { success: false, error: emulatorError(res.body) };
  }
  revalidatePath("/dashboard", "layout");
  return { success: true, firedEvent: WEBHOOK_EVENTS.DISPUTE_RESOLVED };
}

/** Settle a dispute either way via the sandbox-only adjudicate endpoint. */
export async function adjudicateDispute(
  disputeId: string,
  outcome: "BUYER_FAVOR" | "SELLER_FAVOR",
): Promise<DisputeActionResult> {
  if (!(await isOffline())) return { success: false, error: OFFLINE_ONLY };
  const res = await handleEmulatorRequest(
    "POST",
    ["v1", "customer", "disputes", disputeId, "adjudicate"],
    { adjudication_outcome: outcome },
  );
  // 200 with a link to the dispute, like accept-claim above: that is what
  // the Customer Disputes v1 reference documents for adjudicate, and what
  // the emulator now answers.
  if (res.status !== 200) {
    return { success: false, error: emulatorError(res.body) };
  }
  revalidatePath("/dashboard", "layout");
  return { success: true, firedEvent: WEBHOOK_EVENTS.DISPUTE_RESOLVED };
}
