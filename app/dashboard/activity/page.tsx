import Link from "next/link";
import type { Metadata } from "next";
import { ActivityIcon } from "@/components/layout/activity-icon";
import { navLabel } from "@/components/layout/nav-items";
import { SeenMarker } from "@/components/dashboard/seen-marker";
import { ClickableTr } from "@/components/ui/clickable-tr";
import { EmptyRow } from "@/components/ui/empty-state";
import { Pagination } from "@/components/ui/pagination";
import { RovingRowsProvider } from "@/components/ui/roving-rows";
import {
  ACTIVITY_FEED_MAX,
  ACTIVITY_PAGE_SIZE,
  getActivityItems,
} from "@/lib/activity";
import { fmtTimeWithSeconds } from "@/lib/format";
import { emptySyncedDataHint } from "@/lib/sync-status";

export const metadata: Metadata = { title: navLabel("activity") };

/** What each item type is called in the table's own words. */
const KIND_LABEL = {
  payment: "Payment",
  webhook: "Webhook",
  subscriber: "Subscriber",
} as const;

/**
 * The activity feed, full size — the rail's panel with room to read it.
 *
 * Built by `getActivityItems()`, the same function the sidebar and
 * /api/studio/activity call, so the page and the panel can never disagree
 * about what happened or in what order (#146). The page just asks for more
 * rows than the rail's six.
 *
 * Visiting is what clears the unseen badge: <SeenMarker surface="activity" />
 * moves the watermark, because a render may not write.
 */
export default async function ActivityPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string }>;
}) {
  const { page: pageParam } = await searchParams;
  const page = Math.max(1, parseInt(pageParam ?? "1", 10) || 1);

  // The whole window, once — the merge across three sources IS the feed's
  // order, so a page cannot be read from one source alone. The hint answers
  // what an empty feed means on PayPal's sandbox, where the feed is fed by a
  // sync and by webhook deliveries and by nothing else.
  const [items, emptyHint] = await Promise.all([
    getActivityItems(ACTIVITY_FEED_MAX),
    emptySyncedDataHint("transactions"),
  ]);
  const start = (page - 1) * ACTIVITY_PAGE_SIZE;
  const rows = items.slice(start, start + ACTIVITY_PAGE_SIZE);

  return (
    <div className="flex flex-col gap-8 p-4 sm:p-6 lg:p-8">
      <SeenMarker surface="activity" />

      {/* Header */}
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">Activity</h1>
        <p className="mt-1 text-sm text-zinc-400">
          Payments, webhook deliveries and subscribers, newest first — the same
          feed the sidebar shows, including everything you did yourself.
        </p>
      </div>

      {/* Table — always rendered; an EmptyRow fills it when there's no data */}
      <div className="rounded-lg border border-zinc-800 bg-zinc-900">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[36rem] text-sm">
            <thead>
              <tr className="border-b border-zinc-800">
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Type
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  What
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Detail
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  When
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800">
              {rows.length === 0 && (
                <EmptyRow
                  colSpan={4}
                  message="No activity yet."
                  hint={
                    emptyHint ??
                    "Fire an order in the Test Lab, or sync your PayPal data."
                  }
                />
              )}
              <RovingRowsProvider count={rows.length}>
                {rows.map((item, i) => (
                  <ClickableTr
                    key={item.id}
                    index={i}
                    href={item.href}
                    label={`Open ${item.kind} ${item.label}`}
                    className="transition-colors hover:bg-zinc-800/40"
                  >
                    {/* Type: the feed's own icon, coloured by outcome — the
                        same map the rail draws from. */}
                    <td className="px-5 py-4">
                      <div
                        className="flex items-center gap-2.5"
                        title={item.title}
                      >
                        <ActivityIcon kind={item.kind} status={item.status} />
                        <span className="text-zinc-300">
                          {KIND_LABEL[item.kind]}
                        </span>
                      </div>
                    </td>

                    {/* What: the id or name, and the real link out of the row */}
                    <td className="px-5 py-4">
                      <Link
                        href={item.href}
                        className="font-mono text-xs text-zinc-200 transition-colors hover:text-blue-400"
                      >
                        {item.label}
                      </Link>
                    </td>

                    <td className="px-5 py-4 text-zinc-400" title={item.title}>
                      {item.sub}
                    </td>

                    {/* The instant, not "3m ago": this page is server-rendered
                        and a clock read here is a hydration mismatch (#24). */}
                    <td className="px-5 py-4 text-xs text-zinc-400">
                      <time dateTime={item.timestamp}>
                        {fmtTimeWithSeconds(item.timestamp)}
                      </time>
                    </td>
                  </ClickableTr>
                ))}
              </RovingRowsProvider>
            </tbody>
          </table>
        </div>
        <Pagination
          page={page}
          pageSize={ACTIVITY_PAGE_SIZE}
          total={items.length}
          basePath="/dashboard/activity"
          label="items"
          hint={
            items.length === ACTIVITY_FEED_MAX
              ? `newest ${ACTIVITY_FEED_MAX} — Payments, Webhooks and Subscriptions hold the full history`
              : undefined
          }
        />
      </div>
    </div>
  );
}
