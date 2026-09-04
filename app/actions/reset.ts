"use server";

import { resetAllStudioData } from "@/lib/sync-store";
import { assertLocalRequest, refreshDashboard } from "@/app/actions/result";

/**
 * Server Action — factory-resets Studio's local store (synced data,
 * subscribers, webhook events, sync history, and saved settings) in one
 * transaction, matching the "delete everything" promise the Settings danger
 * zone makes.
 *
 * `refreshDashboard({ broadcast: true })` revalidates the whole dashboard
 * layout so every page re-renders immediately, and emits REFRESH_UI so all
 * connected browser tabs pick up the change via SSE without a manual reload —
 * the broadcast every global-state action uses (sync, mode switch, reset).
 *
 * The delete has no undo, so the request has to be this machine's own:
 * `assertLocalRequest` refuses a tunnelled or cross-origin invocation rather
 * than leaving that to proxy.ts alone (#24).
 */
export async function resetAllData(): Promise<void> {
  await assertLocalRequest("data reset");
  await resetAllStudioData();
  refreshDashboard({ broadcast: true });
}
