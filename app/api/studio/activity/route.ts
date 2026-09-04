import { NextResponse } from "next/server";
import { getActivityItems, getUnseenActivityCount } from "@/lib/activity";
import type { ActivityItem } from "@/types";

export const dynamic = "force-dynamic";

/** The rail's whole answer about the feed: what to show, and what is new. */
export interface ActivityFeedResponse {
  items: ActivityItem[];
  /** Items ingested since the developer last opened the Activity page. */
  unseen: number;
}

/**
 * Activity feed endpoint — the sidebar re-fetches this whenever a
 * `paypal:synced` event fires (after a sync or a mock-data load), so the feed
 * stays in step with the dashboard without a full page reload.
 *
 * Returns the unseen count alongside the items rather than from a second
 * endpoint: they are one answer about one feed, and the badge then updates
 * off the listener the rail already had — no new polling (#146).
 */
export async function GET(): Promise<NextResponse<ActivityFeedResponse>> {
  try {
    const [items, unseen] = await Promise.all([
      getActivityItems(),
      getUnseenActivityCount(),
    ]);
    return NextResponse.json({ items, unseen });
  } catch {
    return NextResponse.json({ items: [], unseen: 0 });
  }
}
