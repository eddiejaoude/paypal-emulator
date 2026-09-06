import { NextResponse } from "next/server";
import { getActivityItems, getUnseenActivityCount } from "@/lib/activity";
import { jsonError } from "@/lib/api-error";
import type { ActivityItem } from "@/types";

/** The rail's whole answer about the feed: what to show, and what is new. */
export interface ActivityFeedResponse {
  items: ActivityItem[];
  /** Items ingested since the developer last opened the Activity page. */
  unseen: number;
}

/**
 * Activity feed endpoint — the sidebar re-fetches this whenever a
 * `paypal:synced` event fires (after a sync or a sample-data load), so the feed
 * stays in step with the dashboard without a full page reload.
 *
 * Returns the unseen count alongside the items rather than from a second
 * endpoint: they are one answer about one feed, and the badge then updates
 * off the listener the rail already had — no new polling (#146).
 */
export async function GET(): Promise<NextResponse> {
  try {
    const [items, unseen] = await Promise.all([
      getActivityItems(),
      getUnseenActivityCount(),
    ]);
    return NextResponse.json({ items, unseen } satisfies ActivityFeedResponse);
  } catch (err) {
    // A store that cannot be read is NOT an empty feed. Answering 200 with
    // `{ items: [], unseen: 0 }` made the rail draw "No recent activity."
    // over a broken database, which is the one reading a developer must not
    // be given: it looks exactly like a fresh install (#182).
    return jsonError(
      500,
      "STUDIO_STORE_UNAVAILABLE",
      `The activity feed could not be read: ${
        err instanceof Error ? err.message : "unknown error"
      }`,
    );
  }
}
