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
} from "@/app/actions/result";
import { isJourneySourceId } from "@/lib/journey-model";
import {
  discardRecording,
  getJourneyRow,
  keepSeparate,
  saveRecording,
  startRecording,
  switchFocus,
} from "@/lib/journey-store";

const SURFACE = "journey recorder";

/** A journey id that is not an open recording cannot be stopped or refocused. */
async function openRecording(
  id: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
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
  return { ok: true };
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
 * end with two journeys, and neither merges the evidence. Studio never picks
 * for the developer, because the two checkouts can only be told apart by
 * which one they meant.
 */
export async function switchFocusAction(
  id: string,
  orderId: string,
): Promise<ActionResult> {
  await assertLocalRequest(SURFACE);
  const open = await openRecording(id);
  if (!open.ok) return fail(open.error);
  if (!orderId.trim()) {
    return fail("That checkout has no recorded order id to follow.");
  }
  await switchFocus(id, orderId);
  refreshDashboard();
  return { success: true };
}

/** Keep the other checkout as its own journey and stay on this one. */
export async function keepSeparateAction(
  id: string,
  orderId: string,
): Promise<ActionResult> {
  await assertLocalRequest(SURFACE);
  const open = await openRecording(id);
  if (!open.ok) return fail(open.error);
  if (!orderId.trim()) {
    return fail("That checkout has no recorded order id to preserve.");
  }
  await keepSeparate(id, orderId);
  refreshDashboard();
  return { success: true };
}
