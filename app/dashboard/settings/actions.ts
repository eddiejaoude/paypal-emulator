"use server";

import { revalidatePath } from "next/cache";
import { resetAllStudioData } from "@/lib/sync-store";
import { eventBus, REFRESH_UI } from "@/lib/event-bus";

/**
 * Server Action — factory-resets Studio's local store (synced data,
 * subscribers, webhook events, sync history, and saved settings) in one
 * transaction, matching the "delete everything" promise the Settings danger
 * zone makes. Revalidates the full dashboard layout so every page re-renders
 * immediately, and emits REFRESH_UI so all connected browser tabs pick up
 * the change via SSE without needing a manual reload.
 */
export async function resetAllData(): Promise<void> {
  await resetAllStudioData();
  revalidatePath("/dashboard", "layout");
  eventBus.emit(REFRESH_UI);
}
