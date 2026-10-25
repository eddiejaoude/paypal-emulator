import { NextResponse } from "next/server";
import { buildSyncStatus, type SyncStatus } from "@/lib/sync-status";
import { forbiddenTunnel } from "@/lib/request-origin";

/**
 * GET /api/paypal-emulator/sync-status
 *
 * Sync metadata for all four data types plus a computed global status, built
 * by lib/sync-status.ts — the same builder the dashboard layout uses to
 * server-render the chip's initial state (#94). This endpoint serves the
 * refreshes: the SyncIndicator's 60s tick and every `paypal:synced` event.
 *
 * Stays as an API Route (not a Server Action) because it's called from a
 * client-side setInterval — same reason as the health check endpoint.
 */
export async function GET(req: Request): Promise<Response> {
  const forbidden = forbiddenTunnel(req, "sync status endpoint");
  if (forbidden) return forbidden;

  return NextResponse.json<SyncStatus>(await buildSyncStatus());
}
