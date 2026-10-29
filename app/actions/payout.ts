"use server";

/**
 * Payout time-travel Server Actions — the two steps PayPal's own clock takes
 * hours to take, and the item cancel.
 *
 * A payout batch is accepted PENDING and then processed asynchronously, so
 * offline the developer moves it: "Process" takes PENDING → PROCESSING (or
 * straight to DENIED, when a magic amount says PayPal's preliminary checks
 * refuse it), and "Complete" takes PROCESSING → SUCCESS, resolving every item
 * to the outcome its own amount selects and firing that item's event before
 * the batch's own.
 *
 * ORDER MATTERS and is deliberate: PayPal settles the items and then closes
 * the batch, so a handler that waits for PAYOUTSBATCH.SUCCESS and then reads
 * the items finds them already final — which is what makes the "check each
 * item" advice in PayPal's own docs actionable.
 *
 * Offline-only, for the same reason as the invoice actions: payout rows exist
 * only in `offline.db`. Offline-only gates the mode, not the caller, so every
 * action also goes through `assertLocalRequest` (#525).
 */

import { isOffline } from "@/lib/env";
import {
  type ActionResult,
  assertLocalRequest,
  fail,
  failThrown,
  refreshDashboard,
  refuseInSnapshot,
} from "@/app/actions/result";
import {
  getPayoutBatchById,
  getPayoutItemById,
  updatePayoutBatch,
  updatePayoutItem,
} from "@/lib/payout-store";
import { recordedEmulatorCall } from "@/lib/api-log-record";
import { emitWebhook } from "@/lib/emulator/events";
import {
  deniesPayoutBatch,
  handleCancelPayoutItem,
  payoutBatchFee,
  payoutBatchResource,
  payoutItemOutcomeFor,
  payoutItemResource,
  PAYOUT_ITEM_ERRORS,
  PAYOUT_ITEM_EVENTS,
} from "@/lib/emulator/handlers/payouts";
import { randomId } from "@/lib/emulator/wire";
import { WEBHOOK_EVENTS } from "@/types";
import type { PayoutBatch, PayoutItemStatus } from "@/types";
import { nowIso } from "@/lib/now";
import { errorBodyMessage } from "@/lib/paypal-errors";

export type PayoutActionResult = ActionResult<{
  /** The last webhook this action fired — the one that closed the batch. */
  firedEvent?: string;
  href?: string;
  hrefLabel?: string;
}>;

/** Names the surface in `assertLocalRequest`'s refusal. */
const SURFACE = "payout action";

const OFFLINE_ONLY =
  "Payout actions are offline-only: they advance the local emulator, whose " +
  "payout batches exist only in the offline database. Real payouts are " +
  "processed by PayPal on its own clock.";

/**
 * What the reader is told when the emulator refused the cancel and gave no
 * reason: an error body carrying neither `details[0].description` nor
 * `message` (the reason it normally carries is
 * PAYOUT_ITEM_NOT_CANCELLABLE). No item id in it, for the same reason the
 * vault refusal dropped its token id: the reader is looking at the row it
 * would name (#431).
 */
const ITEM_CANCEL_REFUSED =
  "The local emulator refused to cancel that payout item and gave no reason. " +
  "Reload the page to see the item's status, then try again.";

function batchLink(id: string): { href: string; hrefLabel: string } {
  return {
    href: `/dashboard/payouts/${encodeURIComponent(id)}`,
    hrefLabel: "View batch",
  };
}

/** The batch, or the reason this action cannot run against it. */
async function requireBatch(
  id: string,
  from: PayoutBatch["status"],
): Promise<
  { batch: PayoutBatch; error?: never } | { batch?: never; error: string }
> {
  if (!(await isOffline())) return { error: OFFLINE_ONLY };
  const batch = await getPayoutBatchById(id);
  // No batch id in either sentence: the reader pressed a button on the row it
  // would name, and an id is not something to put in front of them (#431,
  // following the vault refusal).
  if (!batch)
    return {
      error:
        "That payout batch is not in PayPal Emulator's offline database. Open it " +
        "from the Payouts table and try again.",
    };
  if (batch.status !== from) {
    return {
      error:
        `This batch is ${batch.status}, not ${from}, so there is nothing ` +
        "to advance. Reload the page to see where it got to.",
    };
  }
  return { batch };
}

/**
 * PENDING → PROCESSING, or → DENIED when a magic amount refuses the batch.
 *
 * The payouts fee appears here and not before: PayPal documents it as
 * populated once the batch moves to PROCESSING. A DENIED batch never
 * processed, so it keeps its zero fee.
 */
export async function processPayoutBatchAction(
  id: string,
): Promise<PayoutActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Processing a payout batch");
  if (frozen) return frozen;
  const guard = await requireBatch(id, "PENDING");
  if (guard.error !== undefined) return fail(guard.error);
  const batch = guard.batch;

  try {
    const denied = batch.items.some((item) => deniesPayoutBatch(item.amount));
    const now = nowIso();
    if (denied) {
      await updatePayoutBatch(id, { status: "DENIED", completedAt: now });
      const firedEvent = WEBHOOK_EVENTS.PAYOUTSBATCH_DENIED;
      await emitWebhook(
        firedEvent,
        payoutBatchResource({
          ...batch,
          status: "DENIED",
          completedAt: now,
          updatedAt: now,
        }),
      );
      refreshDashboard();
      return { success: true, firedEvent, ...batchLink(id) };
    }

    const fees = payoutBatchFee(batch);
    await updatePayoutBatch(id, { status: "PROCESSING", fees });
    const firedEvent = WEBHOOK_EVENTS.PAYOUTSBATCH_PROCESSING;
    await emitWebhook(
      firedEvent,
      payoutBatchResource({
        ...batch,
        status: "PROCESSING",
        fees,
        updatedAt: now,
      }),
    );
    refreshDashboard();
    return { success: true, firedEvent, ...batchLink(id) };
  } catch (err) {
    return failThrown("process that payout batch", err);
  }
}

/**
 * PROCESSING → SUCCESS: every item resolves, each firing its own event, and
 * then the batch closes.
 *
 * The batch is SUCCESS even when items failed or went unclaimed — PayPal's
 * own definition ("your payout batch was processed and completed; check the
 * status of each item") — because a batch status that hid a failed item is
 * precisely the bug this emulates away.
 */
export async function completePayoutBatchAction(
  id: string,
): Promise<PayoutActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Completing a payout batch");
  if (frozen) return frozen;
  const guard = await requireBatch(id, "PROCESSING");
  if (guard.error !== undefined) return fail(guard.error);
  const batch = guard.batch;

  try {
    const now = nowIso();
    for (const item of batch.items) {
      if (item.status !== "PENDING") continue;
      const outcome: PayoutItemStatus =
        payoutItemOutcomeFor(item.amount) ?? "SUCCESS";
      const errorName = PAYOUT_ITEM_ERRORS[outcome];
      // Only a payout that actually moved money gets a transaction id; a
      // failed or blocked item has none, which is exactly why PayPal tells
      // you to identify it by payout_item_id.
      const transactionId =
        outcome === "SUCCESS" ? `PAYOUTTXN-${randomId(9)}` : undefined;
      await updatePayoutItem(item.id, {
        status: outcome,
        ...(transactionId ? { transactionId } : {}),
        ...(errorName ? { errorName } : {}),
      });
      await emitWebhook(
        PAYOUT_ITEM_EVENTS[outcome],
        payoutItemResource({
          ...item,
          status: outcome,
          ...(transactionId ? { transactionId } : {}),
          ...(errorName ? { errorName } : {}),
          updatedAt: now,
        }),
      );
    }

    await updatePayoutBatch(id, { status: "SUCCESS", completedAt: now });
    const firedEvent = WEBHOOK_EVENTS.PAYOUTSBATCH_SUCCESS;
    await emitWebhook(
      firedEvent,
      payoutBatchResource({
        ...batch,
        status: "SUCCESS",
        completedAt: now,
        updatedAt: now,
      }),
    );
    refreshDashboard();
    return { success: true, firedEvent, ...batchLink(id) };
  } catch (err) {
    return failThrown("complete that payout batch", err);
  }
}

/**
 * Cancel an unclaimed payout item — the money returns to the sender. Drives
 * the emulator's own endpoint, so the button and a developer's POST reach the
 * same guard and fire the same event.
 */
export async function cancelPayoutItemAction(
  itemId: string,
): Promise<PayoutActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Canceling a payout item");
  if (frozen) return frozen;
  if (!(await isOffline())) return fail(OFFLINE_ONLY);
  try {
    const item = await getPayoutItemById(itemId);
    if (!item)
      return fail(
        "That payout item is not in PayPal Emulator's offline database. Open it " +
          "from the batch's item list and try again.",
      );
    // Recorded as the POST it stands in for (#1239): the handler is called
    // in-process, so this is where the write passes through.
    const response = await recordedEmulatorCall(
      {
        method: "POST",
        path: `/v1/payments/payouts-item/${encodeURIComponent(itemId)}/cancel`,
      },
      () => handleCancelPayoutItem(itemId),
    );
    if (response.status >= 400) {
      return fail(errorBodyMessage(response.body, ITEM_CANCEL_REFUSED));
    }
    refreshDashboard();
    return {
      success: true,
      firedEvent: WEBHOOK_EVENTS.PAYOUTS_ITEM_CANCELED,
      ...batchLink(item.batchId),
    };
  } catch (err) {
    return failThrown("cancel that payout item", err);
  }
}
