import { NextResponse } from "next/server";
import { getActivityItems, getUnseenActivityCount } from "@/lib/activity";
import { getUnseenRequestCount } from "@/lib/api-log-store";
import { jsonError } from "@/lib/api-error";
import { forbiddenTunnel } from "@/lib/request-origin";
import type { ActivityItem } from "@/types";

/** The rail's whole answer about the feed: what to show, and what is new. */
export interface ActivityFeedResponse {
  items: ActivityItem[];
  /** Items ingested since the developer last opened the Activity page. */
  unseen: number;
  /**
   * Requests the proxy recorded since the developer last opened the API
   * Requests page. Carried by this answer rather than by an endpoint of its
   * own: the rail has ONE subscription, and a second poller beside it would
   * double the rail's cost per sync and let the two badges drift apart.
   */
  unseenRequests: number;
}

/**
 * Activity feed endpoint — the sidebar re-fetches this whenever a
 * `paypal:synced` event fires (after a sync or a sample-data load), so the feed
 * stays in step with the dashboard without a full page reload.
 *
 * Returns BOTH nav badges' counts alongside the items rather than from an
 * endpoint each: the rail draws them from one subscription, so one answer
 * keeps them consistent and the badges update off the listener the rail
 * already had — no new polling (#146). The three reads run together because
 * none of them reads what another writes.
 *
 * Named for the feed it began as, and kept there deliberately: a rename would
 * break nothing but the URL every listener, spec and doc already names.
 */
export async function GET(req: Request): Promise<Response> {
  const forbidden = forbiddenTunnel(req, "activity feed");
  if (forbidden) return forbidden;

  try {
    const [items, unseen, unseenRequests] = await Promise.all([
      getActivityItems(),
      getUnseenActivityCount(),
      getUnseenRequestCount(),
    ]);
    return NextResponse.json({
      items,
      unseen,
      unseenRequests,
    } satisfies ActivityFeedResponse);
  } catch (err) {
    // A store that cannot be read is NOT an empty feed. Answering 200 with
    // `{ items: [], unseen: 0 }` made the rail draw "No recent activity."
    // over a broken database, which is the one reading a developer must not
    // be given: it looks exactly like a fresh install (#182).
    return jsonError(
      500,
      "PAYPAL_EMULATOR_STORE_UNAVAILABLE",
      `The activity feed could not be read: ${
        err instanceof Error ? err.message : "unknown error"
      }`,
    );
  }
}
