'use server'

import { revalidatePath } from 'next/cache'
import { clearAllEvents } from '@/lib/webhook-store'

/**
 * Server Action — wipes all stored webhook events.
 * Called from the Settings page danger zone reset button.
 * revalidatePath re-runs the server component so the event count updates.
 */
export async function resetAllData(): Promise<void> {
  await clearAllEvents()
  revalidatePath('/dashboard/settings')
}
