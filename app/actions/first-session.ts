"use server";

/**
 * Server Action for the first-session card on the Overview (#1027).
 *
 * Dismissal is a flag in state.json (lib/first-session.ts), so it calls
 * nothing at PayPal and writes no database: the sandbox snapshot lets it
 * through for that reason, as it does the other state.json settings.
 */

import {
  assertLocalRequest,
  refreshDashboard,
  type ActionResult,
} from "@/app/actions/result";
import { dismissFirstSession } from "@/lib/first-session";

export async function dismissFirstSessionCard(): Promise<ActionResult> {
  await assertLocalRequest("first session card");
  await dismissFirstSession();
  // The Overview is the one page that renders the card, so it is the one
  // path revalidated; the dismissing tab re-renders without it.
  refreshDashboard({ paths: ["/dashboard"] });
  return { success: true };
}
