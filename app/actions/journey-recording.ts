"use server";

/**
 * Guided journey recording Server Actions — the controls on
 * /dashboard/journeys/record (#444).
 *
 * All five are local-control actions: they open and close the session whose id
 * the recording proxy stamps onto every call it records, so they take the same
 * loopback gate the reset and tunnel actions do rather than trusting proxy.ts
 * alone. None of them writes evidence. A recording session decides which
 * records belong to which story; it never decides what those records say.
 *
 * Nothing here needs `broadcast`: the proxy already nudges every open tab as
 * it records (app/api/paypal/[...path]/route.ts), and starting or stopping a
 * session is a change the acting tab is looking at. `refreshDashboard()` is
 * what re-renders it, which is why no caller adds a router.refresh().
 */

import {
  type ActionResult,
  assertLocalRequest,
  fail,
  refreshDashboard,
  refuseInSnapshot,
} from "@/app/actions/result";
import { isJourneySourceId } from "@/lib/journey-model";
import {
  buildJourneyFor,
  discardRecording,
  getJourneyRow,
  type JourneyRow,
  keepSeparate,
  MAX_SEED_ID_LENGTH,
  saveRecording,
  startRecording,
  switchFocus,
} from "@/lib/journey-store";

const SURFACE = "journey recorder";

/**
 * A journey id that is not an open recording cannot be stopped or refocused.
 * Returns the row it fetched, so a caller that must derive from the recording
 * on the server (switchFocus, keepSeparate) reuses it rather than trusting an
 * id from the client.
 */
async function openRecording(
  id: string,
): Promise<{ ok: true; row: JourneyRow } | { ok: false; error: string }> {
  const row = await getJourneyRow(id);
  if (!row) {
    return {
      ok: false,
      error:
        "That recording is no longer here. Start a new one from the Journeys page.",
    };
  }
  if (row.status !== "recording") {
    return {
      ok: false,
      error:
        row.status === "saved"
          ? "That recording was already saved. Open it from the Journeys page."
          : "That recording was discarded. Start a new one from the Journeys page.",
    };
  }
  return { ok: true, row };
}

/**
 * Open a recording session for the source the developer chose.
 *
 * The source is what the recording is labeled as everywhere it appears, so it
 * is validated against the known list rather than stored as whatever arrived:
 * an unknown value would put a coverage claim on a journey that nothing
 * supports.
 */
export async function startRecordingAction(
  source: string,
): Promise<ActionResult<{ id?: string }>> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Recording a journey");
  if (frozen) return frozen;
  if (!isJourneySourceId(source)) {
    return fail(
      "Choose where the recording comes from: your application, the example store, or a Test Lab scenario.",
    );
  }
  const row = await startRecording(source);
  refreshDashboard();
  return { success: true, id: row.id };
}

/** Stop recording and keep the journey, complete or not. */
export async function saveRecordingAction(
  id: string,
): Promise<ActionResult<{ id?: string }>> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Saving a journey recording");
  if (frozen) return frozen;
  const open = await openRecording(id);
  if (!open.ok) return fail(open.error);
  await saveRecording(id);
  refreshDashboard();
  return { success: true, id };
}

/** Stop recording and keep no journey. The recorded calls stay recorded. */
export async function discardRecordingAction(
  id: string,
): Promise<ActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Discarding a journey recording");
  if (frozen) return frozen;
  const open = await openRecording(id);
  if (!open.ok) return fail(open.error);
  await discardRecording(id);
  refreshDashboard();
  return { success: true };
}

/**
 * Follow the newly created checkout instead, preserving the one being left.
 *
 * The two answers to a second root request are deliberately symmetrical: both
 * end with two journeys, and neither merges the evidence. PayPal Emulator never picks
 * for the developer, because the two checkouts can only be told apart by
 * which one they meant.
 */
export async function switchFocusAction(
  id: string,
  orderId: string,
): Promise<ActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Changing a recording's focus");
  if (frozen) return frozen;
  const open = await openRecording(id);
  if (!open.ok) return fail(open.error);
  const trimmed = orderId.trim();
  if (!trimmed) {
    return fail("That checkout has no recorded order id to follow.");
  }
  if (trimmed.length > MAX_SEED_ID_LENGTH) {
    return fail("That checkout is not one this recording saw.");
  }
  /* The id came from the client, so it is not trusted: the recording is
     built on the server and the id has to be one it actually captured.
     Otherwise a forged id would pull an unrelated checkout's payment and
     deliveries into this journey (house rule: never trust a client id). */
  const journey = await buildJourneyFor(open.row);
  const saw =
    journey.focusOrderId === trimmed ||
    journey.otherRoots.some((root) => root.orderId === trimmed);
  if (!saw) {
    return fail("That checkout is not one this recording saw.");
  }
  await switchFocus(id, trimmed);
  refreshDashboard();
  return { success: true };
}

/** Keep the other checkout as its own journey and stay on this one. */
export async function keepSeparateAction(
  id: string,
  orderId: string,
): Promise<ActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Changing a recording's focus");
  if (frozen) return frozen;
  const open = await openRecording(id);
  if (!open.ok) return fail(open.error);
  const trimmed = orderId.trim();
  if (!trimmed) {
    return fail("That checkout has no recorded order id to preserve.");
  }
  if (trimmed.length > MAX_SEED_ID_LENGTH) {
    return fail("That checkout is not one this recording saw.");
  }
  /* Same server-side derivation as switchFocus: only an order this recording
     saw can be preserved as its own journey, so a client id cannot conjure a
     sibling out of another checkout's evidence. */
  const journey = await buildJourneyFor(open.row);
  const saw =
    journey.focusOrderId === trimmed ||
    journey.otherRoots.some((root) => root.orderId === trimmed);
  if (!saw) {
    return fail("That checkout is not one this recording saw.");
  }
  await keepSeparate(id, trimmed);
  refreshDashboard();
  return { success: true };
}
