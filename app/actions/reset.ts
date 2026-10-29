"use server";

import {
  forgetObservedPayment,
  getPaymentById,
  resetAllPayPalEmulatorData,
} from "@/lib/sync-store";
import { ensureOfflineSeed } from "@/lib/emulator/seed";
import {
  parseResetSeed,
  RESET_SEED_REFUSAL,
  type ResetData,
} from "@/lib/data-reset";
import {
  type ActionResult,
  assertLocalRequest,
  fail,
  refreshDashboard,
  refuseInSnapshot,
} from "@/app/actions/result";
import { isPayPalId } from "@/lib/action-input";
import { OBSERVED_PAYMENT_SOURCES, type PaymentSource } from "@/types";

/** What {@link resetAllData} answers: the reset's report, or the refusal. */
export type ResetDataResult =
  ({ success: true } & ResetData) | { success: false; error: string };

/**
 * Server Action — factory-resets the current environment's local store: every
 * table `RESET_TABLES` names (lib/data-reset.ts), in one transaction, after a
 * backup copy of the file (see resetAllPayPalEmulatorData). Behind the
 * Settings card, `POST /api/paypal-emulator/reset` and MCP `reset_data`.
 *
 * `refreshDashboard({ broadcast: true })` revalidates the whole dashboard
 * layout so every page re-renders immediately, and emits REFRESH_UI so all
 * connected browser tabs pick up the change via SSE without a manual reload —
 * the broadcast every global-state action uses (sync, mode switch, reset).
 *
 * The offline samples are reloaded HERE, before that revalidation, rather
 * than left to the next dashboard render — the same order `loadMockData()`
 * uses, and for the same reason. A layout that seeds while the page inside it
 * reads orders nothing: App Router renders the two segments concurrently, so
 * a render arriving on an emptied offline store answers from the pre-sync
 * fallback (the fabricated `mockStats` headline beside a "No payment data
 * yet" chip) or from a bare empty state, and only the reload after it is
 * right. That window was captured as a screenshot baseline once already
 * (#274, and see instrumentation.ts for the boot-time half of it).
 *
 * `seed: "none"` (#1258) leaves an offline store empty instead, for a test
 * suite that starts from nothing. That choice is stored in the file, in the
 * same transaction as the deletes (resetAllPayPalEmulatorData), because
 * `ensureOfflineSeed()` refills an empty offline store on the next emulator
 * request, render or boot. A plain reset clears it again. Anything other
 * than the two values is refused before
 * anything is deleted: a Server Action is a public endpoint, so the
 * TypeScript type of `options` is no guarantee.
 *
 * Offline-gated inside `ensureOfflineSeed()`: resetting a sandbox leaves a
 * genuinely never-synced environment, which is what its own reset means, so
 * a sandbox reset reports `seeded: false` whatever `seed` says.
 *
 * The delete is the developer's to ask for, so the request has to be this
 * machine's own: `assertLocalRequest` refuses a tunnelled or cross-origin
 * invocation rather than leaving that to proxy.ts alone (#24).
 *
 * Returns a result rather than nothing since #292: the sandbox snapshot
 * refuses a reset, and a refusal that only throws would reach the Settings
 * card as the generic fallback instead of the sentence naming the snapshot.
 * A failed backup or delete still throws: it is not a refusal, and the
 * control route answers it as a 500 rather than a 409.
 *
 * The result is a union rather than an `ActionResult<…>` with every field
 * optional, as `ExplorerSendResult` in app/actions/explorer.ts is: the route
 * and the MCP tool answer the success fields as a contract, and optional
 * fields would let a success arrive without them.
 */
export async function resetAllData(options?: {
  seed?: unknown;
}): Promise<ResetDataResult> {
  await assertLocalRequest("data reset");
  const frozen = refuseInSnapshot("Resetting PayPal Emulator's data");
  if (frozen) return frozen;
  const seed = parseResetSeed(options?.seed);
  if (!seed) return fail(RESET_SEED_REFUSAL);

  // The seed choice is written in the same transaction as the deletes
  // (resetAllPayPalEmulatorData), so the reseed below, and any other
  // ensureOfflineSeed() racing it, reads the choice with the empty store.
  const { env, backup, removedFiles } = await resetAllPayPalEmulatorData({
    seed,
  });
  const offline = env === "offline";
  await ensureOfflineSeed();
  refreshDashboard({ broadcast: true });

  const seeded = offline && seed === "samples";
  const data: ResetData = offline
    ? { environment: "offline", seeded, backup, removedFiles }
    : {
        environment: "sandbox",
        profileId: env.sandbox,
        seeded,
        backup,
        removedFiles,
      };
  return { success: true, ...data };
}

/**
 * Why a ledger row is refused, named by the thing that does own it. A
 * developer who reached for this control on the wrong row needs the next
 * step, not a bare no.
 */
const LEDGER_OWNER: Record<"reporting" | "emulator", string> = {
  reporting:
    "PayPal reported this payment, so it is part of your account's ledger " +
    "and PayPal Emulator does not own the row: every sync replaces the reported set. " +
    "To clear reported rows, use Settings, Maintenance, Danger zone, Reset " +
    "all data.",
  emulator:
    "The local emulator created this payment, so the offline dataset " +
    "owns the row. Reload the samples to rebuild that dataset from scratch.",
};

const NOT_A_PAYMENT_ID =
  "That is not a payment id. Ids are letters, digits, hyphens and " +
  "underscores. Open the payment from the Payments table and try again.";

/**
 * Server Action: forget one observation, a payment PayPal Emulator recorded before
 * PayPal reported it and that PayPal is never going to report (#339).
 *
 * Two normal cases produce such a row. An abandoned checkout, where the
 * order was never captured so Transaction Search has nothing to publish
 * about it; and an order observed while a different profile was selected,
 * which this profile's sync can never name. Before this existed the only way
 * to clear one row was {@link resetAllData}, which also destroys the request
 * log, the deliveries and the sync history the developer was working with.
 *
 * Removing an observation is not a money event: an observation was never in
 * the Overview figures (LEDGER_SOURCE_SQL in lib/sync-store.ts), so the
 * numbers cannot move. It is not a PayPal call either, and it says nothing
 * to PayPal about the order, which still exists there exactly as it did.
 *
 * The provenance is checked twice on purpose, in the two places that answer
 * two different questions: here, so the refusal can say what owns the row,
 * and inside {@link forgetObservedPayment}'s statement, so the delete itself
 * cannot touch a ledger row however this is called. The UI hiding a button
 * is neither of those.
 *
 * Local-only, like every destructive action in this file: the delete has no
 * undo, so `assertLocalRequest` refuses a tunnelled or cross-origin
 * invocation rather than leaving that to proxy.ts alone (#24).
 */
export async function removeObservedPayment(
  paymentId: string,
): Promise<ActionResult> {
  await assertLocalRequest("payment removal");
  const frozen = refuseInSnapshot("Removing an observed payment");
  if (frozen) return frozen;
  // Before the lookup: this id reaches a query, and a malformed one is a
  // mistake worth naming rather than a silent "not found".
  if (!isPayPalId(paymentId)) return fail(NOT_A_PAYMENT_ID);

  const payment = await getPaymentById(paymentId);
  if (!payment) {
    return fail(
      `Payment ${paymentId} is not in PayPal Emulator's store. It may already have ` +
        `been removed, or replaced by PayPal's own record of it.`,
    );
  }
  if (!isObserved(payment.source)) {
    return fail(LEDGER_OWNER[payment.source]);
  }

  // `payment.id` is the row key, which is what the delete matches on:
  // getPaymentById also resolves a PayPal transaction_id, and a reporting
  // row's transaction_id is never this row's key.
  if (!(await forgetObservedPayment(payment.id))) {
    return fail(
      `Payment ${payment.id} was not removed: a sync replaced it with ` +
        `PayPal's own record while you were looking at it. Reload the page.`,
    );
  }

  // The row is listed on the Overview, Payments and Customers, so the
  // default whole-layout revalidation is the narrow answer here. No
  // broadcast: this is one developer's own row action, not global state, and
  // the revalidation already re-renders the tab that pressed it.
  refreshDashboard();
  return { success: true };
}

/** Narrow a stored row's source to the two that may be forgotten. */
function isObserved(
  source: PaymentSource,
): source is Exclude<PaymentSource, "reporting" | "emulator"> {
  return OBSERVED_PAYMENT_SOURCES.includes(source);
}
