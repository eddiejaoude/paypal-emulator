"use server";

import { resetAllStudioData } from "@/lib/sync-store";
import { ensureOfflineSeed } from "@/lib/emulator/seed";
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
 * Offline-gated inside `ensureOfflineSeed()`: resetting a sandbox leaves a
 * genuinely never-synced environment, which is what its own reset means.
 *
 * The delete has no undo, so the request has to be this machine's own:
 * `assertLocalRequest` refuses a tunnelled or cross-origin invocation rather
 * than leaving that to proxy.ts alone (#24).
 */
export async function resetAllData(): Promise<void> {
  await assertLocalRequest("data reset");
  await resetAllStudioData();
  await ensureOfflineSeed();
  refreshDashboard({ broadcast: true });
}
