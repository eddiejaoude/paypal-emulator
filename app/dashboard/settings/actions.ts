"use server";

import { revalidatePath } from "next/cache";
import { resetAllStudioData } from "@/lib/sync-store";
import { assertLocalRequest } from "@/app/actions/result";
import { eventBus, REFRESH_UI } from "@/lib/event-bus";

/**
 * Server Action — factory-resets Studio's local store (synced data,
 * subscribers, webhook events, sync history, and saved settings) in one
 * transaction, matching the "delete everything" promise the Settings danger
 * zone makes. Revalidates the full dashboard layout so every page re-renders
 * immediately, and emits REFRESH_UI so all connected browser tabs pick up
 * the change via SSE without needing a manual reload.
 *
 * The delete has no undo, so the request has to be this machine's own:
 * `assertLocalRequest` refuses a tunnelled or cross-origin invocation rather
 * than leaving that to proxy.ts alone (#24).
 */
export async function resetAllData(): Promise<void> {
  await assertLocalRequest("data reset");
  await resetAllStudioData();
  revalidatePath("/dashboard", "layout");
  eventBus.emit(REFRESH_UI);
}
