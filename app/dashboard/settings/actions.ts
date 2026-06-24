"use server";

import { revalidatePath } from "next/cache";
import { clearAllEvents } from "@/lib/webhook-store";
import { eventBus, REFRESH_UI } from "@/lib/event-bus";

/**
 * Server Action — wipes all stored webhook events.
 * Called from the Settings page danger zone reset button.
 * Revalidates the full dashboard layout so every page (orders, webhooks, etc.)
 * re-renders immediately, and emits REFRESH_UI so all connected browser tabs
 * pick up the change via SSE without needing a manual reload.
 */
export async function resetAllData(): Promise<void> {
  await clearAllEvents();
  revalidatePath("/dashboard", "layout");
  eventBus.emit(REFRESH_UI);
}
