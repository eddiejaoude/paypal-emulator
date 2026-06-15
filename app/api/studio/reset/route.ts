import { NextResponse } from 'next/server'
import { clearAllEvents } from '@/lib/webhook-store'

/**
 * DELETE /api/studio/reset
 * Wipes all stored webhook events from the local database.
 * Called from the Settings page danger zone.
 */
export async function DELETE(): Promise<NextResponse> {
  await clearAllEvents()
  return NextResponse.json({ ok: true })
}
