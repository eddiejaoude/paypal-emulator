import type { Metadata } from "next";
import { navLabel } from "@/components/layout/nav-items";
import { ActivityGroupsTable } from "@/components/dashboard/activity-groups";
import { SeenMarker } from "@/components/dashboard/seen-marker";
import { Pagination } from "@/components/ui/pagination";
import {
  ACTIVITY_FEED_MAX,
  ACTIVITY_PAGE_SIZE,
  getActivityGroups,
} from "@/lib/activity";
import { ACTIVITY_EMPTY_HINT, emptySyncedDataHint } from "@/lib/sync-status";

export const metadata: Metadata = { title: navLabel("activity") };

/**
 * The activity feed, full size and correlated (#984): one row per payment or
 * subscription with the webhook deliveries that name it, expandable into the
 * sequence it happened in.
 *
 * Built from the same reader as `getActivityItems()`, which the sidebar, the
 * Overview and /api/studio/activity call, so the page and the panels can never
 * disagree about what happened (#146). The page asks for more items than the
 * rail's six and groups them.
 *
 * Visiting is what clears the unseen badge: <SeenMarker surface="activity" />
 * moves the watermark, because a render may not write. The badge still counts
 * ingested items, not groups (lib/activity-store.ts).
 */
export default async function ActivityPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string }>;
}) {
  const { page: pageParam } = await searchParams;
  const page = Math.max(1, parseInt(pageParam ?? "1", 10) || 1);

  // The whole window, once, grouped whole: the merge across three sources IS
  // the feed's order, and a group can span the window, so a page is sliced
  // from the groups and never from one source or a page of items. The hint
  // answers what an empty feed means on PayPal's sandbox, where the feed is
  // fed by a sync and by webhook deliveries and by nothing else.
  const [{ groups, full }, emptyHint] = await Promise.all([
    getActivityGroups(ACTIVITY_FEED_MAX),
    emptySyncedDataHint("transactions"),
  ]);
  const start = (page - 1) * ACTIVITY_PAGE_SIZE;
  const rows = groups.slice(start, start + ACTIVITY_PAGE_SIZE);

  return (
    <div className="flex flex-col gap-8 p-4 sm:p-6 lg:p-8">
      <SeenMarker surface="activity" />

      {/* Header */}
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">Activity</h1>
        <p className="mt-1 text-sm text-zinc-400">
          Payments and subscriptions with the webhook deliveries that name them,
          newest first. The same feed the sidebar shows, including everything
          you did yourself. Expand a row to read it in order.
        </p>
      </div>

      {/* Table — always rendered; an EmptyRow fills it when there's no data */}
      <div className="rounded-lg border border-zinc-800 bg-zinc-900">
        <ActivityGroupsTable
          groups={rows}
          emptyHint={emptyHint ?? ACTIVITY_EMPTY_HINT}
          windowLimit={ACTIVITY_FEED_MAX}
        />
        <Pagination
          page={page}
          pageSize={ACTIVITY_PAGE_SIZE}
          total={groups.length}
          basePath="/dashboard/activity"
          label="groups"
          hint={
            full
              ? `grouped from the newest ${ACTIVITY_FEED_MAX} items: Payments, Webhooks and Subscriptions hold the full history`
              : "click a row to expand it"
          }
        />
      </div>
    </div>
  );
}
