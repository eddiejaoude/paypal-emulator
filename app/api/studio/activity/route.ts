import { NextResponse } from "next/server";
import { getActivityItems } from "@/lib/activity";
import type { ActivityItem } from "@/types";

export const dynamic = "force-dynamic";

/**
 * Activity feed endpoint — the sidebar re-fetches this whenever a
 * `paypal:synced` event fires (after a sync or a mock-data load), so the feed
 * stays in step with the dashboard without a full page reload.
 */
export async function GET(): Promise<NextResponse<ActivityItem[]>> {
  try {
    return NextResponse.json(await getActivityItems());
  } catch {
    return NextResponse.json([]);
  }
}
