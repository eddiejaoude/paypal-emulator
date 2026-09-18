"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { ActivityIcon } from "@/components/layout/activity-icon";
import { SEEN_SURFACES } from "@/components/dashboard/seen-marker";
import { SectionLabel } from "@/components/ui/section-label";
import { fmtDateTimeShort } from "@/lib/format";
import { useHydrated } from "@/lib/use-hydrated";
import type { ActivityItem } from "@/types";

/**
 * The rail's activity panel: the last few items Studio ingested, plus the two
 * unseen counts its nav rows badge — Activity's (#146) and the API Requests
 * log's, which arrives on the same answer rather than on a poll of its own.
 *
 * Lifted out of sidebar.tsx (#189), which was drawing navigation, an
 * environment toggle, a credential chip AND this. It moves as one piece
 * because the three parts are one concern: `useActivity` owns the data,
 * `ActivityFeed` draws it, and `timeAgo` is only ever called from the feed.
 *
 * There is no EventSource here, and there never was: the header owns the SSE
 * connection and re-broadcasts it as a `paypal:synced` window event, which
 * is what `useActivity` subscribes to. Subscribing in an effect in this file
 * behaves exactly as it did in the rail's — same component tree, same mount
 * point, same cleanup — and e2e/activity.spec.ts is what says so.
 */

// ─── The feed's data ────────────────────────────────────────────────────────────

/**
 * "3m ago" — how long ago, from the reader's clock.
 *
 * Only ever rendered AFTER hydration (see `ActivityFeed`): it closes over
 * `Date.now()`, so the server and the browser answer differently the moment a
 * minute ticks between the two renders, and that is a hydration mismatch on
 * every dashboard page (#24).
 *
 * A timestamp ahead of the reader's clock — ordinary client skew, or a
 * provider stamp a few minutes out — clamps to "Just now", the boundary
 * `fmtRelativeTime` (lib/format.ts) already holds, rather than printing a
 * negative age (#487).
 */
function timeAgo(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  const diffMins = Math.floor(diffMs / 60000);
  if (diffMins < 1) return "Just now";
  if (diffMins < 60) return `${diffMins}m ago`;
  const diffHrs = Math.floor(diffMins / 60);
  if (diffHrs < 24) return `${diffHrs}h ago`;
  return `${Math.floor(diffHrs / 24)}d ago`;
}

/**
 * The live feed: the items to show, and how many things each of the rail's
 * two unseen-feed rows has that the developer has not seen — seeded by the server
 * render and kept current from the client.
 *
 * All three numbers come back from ONE endpoint: /api/studio/activity returns
 * `{ items, unseen, unseenRequests }`. Splitting them would mean the rail
 * could show six rows and a badge that disagreed with them, and a second
 * poller for the requests count would double what the rail costs on every
 * sync while drifting from the first.
 *
 * Lifted out of the panel's feed component because the badges are drawn 100
 * lines away, on the Activity and API Requests nav rows.
 */
export function useActivity(
  initialItems: ActivityItem[],
  initialUnseen: number,
  initialUnseenRequests: number,
): {
  items: ActivityItem[];
  unseen: number;
  unseenRequests: number;
  unavailable: boolean;
} {
  const [items, setItems] = useState<ActivityItem[]>(initialItems);
  const [unseen, setUnseen] = useState(initialUnseen);
  const [unseenRequests, setUnseenRequests] = useState(initialUnseenRequests);
  // The feed could not be read, as opposed to being empty — the route says so
  // with a 500 `{ name: "STUDIO_STORE_UNAVAILABLE" }` since #182, and until
  // then the rail drew "No recent activity." over a broken store.
  const [unavailable, setUnavailable] = useState(false);

  // Adopt fresh server-rendered data when the layout re-renders with new items
  // (a Server Action's revalidation, or an SSE refresh). Done during render —
  // React's recommended way to reset state from a changed prop, without a
  // setState-in-effect cascade.
  const [serverKey, setServerKey] = useState(() =>
    JSON.stringify([initialItems, initialUnseen, initialUnseenRequests]),
  );
  const nextKey = JSON.stringify([
    initialItems,
    initialUnseen,
    initialUnseenRequests,
  ]);
  if (nextKey !== serverKey) {
    setServerKey(nextKey);
    setItems(initialItems);
    setUnseen(initialUnseen);
    setUnseenRequests(initialUnseenRequests);
  }

  // Live updates: re-fetch the feed whenever `paypal:synced` fires. The header's
  // SSE listener dispatches it for every sync + received webhook, and the
  // "Load sample data" action dispatches it directly — so this single listener
  // keeps the sidebar in step without a full page reload. Nothing is fetched
  // on MOUNT: the layout already rendered these items (#94), and this is the
  // same builder behind /api/studio/activity.
  //
  // The two seen events are each badged page saying it has just moved its own
  // watermark (components/dashboard/seen-marker.tsx), which is what clears
  // that badge without a navigation. Both land here because one answer
  // carries both counts; no new polling either way.
  useEffect(() => {
    const refetch = async () => {
      try {
        const res = await fetch("/api/studio/activity", { cache: "no-store" });
        if (!res.ok) {
          setUnavailable(true);
          return;
        }
        const feed = (await res.json()) as {
          items: ActivityItem[];
          unseen: number;
          unseenRequests: number;
        };
        setUnavailable(false);
        setItems(feed.items);
        setUnseen(feed.unseen);
        setUnseenRequests(feed.unseenRequests);
      } catch {
        // A transient network blip is not a broken store: keep the current
        // items and say nothing rather than accuse the store of being down.
      }
    };
    const events = [
      "paypal:synced",
      SEEN_SURFACES.activity.event,
      SEEN_SURFACES.requests.event,
    ];
    for (const event of events) window.addEventListener(event, refetch);
    return () => {
      for (const event of events) window.removeEventListener(event, refetch);
    };
  }, []);

  return { items, unseen, unseenRequests, unavailable };
}

export function ActivityFeed({
  items,
  unavailable = false,
  touch = false,
}: {
  items: ActivityItem[];
  /** The feed could not be read — say so instead of showing it as empty. */
  unavailable?: boolean;
  /** Larger rows for the drawer — see SidebarPanel. */
  touch?: boolean;
}) {
  // Relative time needs the reader's clock, which the server does not have —
  // so the server renders the instant itself and the swap to "3m ago" happens
  // in the render after hydration. `useHydrated` is what keeps the FIRST
  // client render identical to the server's HTML.
  const hydrated = useHydrated();

  return (
    <div className="border-t border-zinc-800 px-2 py-3">
      {/* The heading names the panel, and the list points at the page that
          holds all of it — the six rows here are a window on the same feed
          (#146). */}
      <SectionLabel as="p" className="mb-1.5 px-2">
        <Link
          href="/dashboard/activity"
          className="transition-colors hover:text-zinc-200"
        >
          Activity
        </Link>
      </SectionLabel>
      {unavailable ? (
        <p className="px-2 text-xs text-amber-400">Activity unavailable.</p>
      ) : items.length === 0 ? (
        <p className="px-2 text-xs text-zinc-400">No recent activity.</p>
      ) : (
        <ul aria-label="Recent activity" className="space-y-0.5">
          {items.map((item) => (
            <li key={item.id}>
              <Link
                href={item.href}
                title={item.title}
                className={`group flex items-center gap-2.5 rounded-md px-2 transition-colors hover:bg-zinc-900 ${
                  touch ? "py-2.5" : "py-1.5"
                }`}
              >
                <ActivityIcon kind={item.kind} status={item.status} />
                <div className="min-w-0 flex-1">
                  <p className="truncate font-mono text-xs text-zinc-300 group-hover:text-zinc-100">
                    {item.label}
                  </p>
                  <p className="truncate text-xs text-zinc-400">{item.sub}</p>
                </div>
                <time
                  dateTime={item.timestamp}
                  className="flex-shrink-0 text-xs text-zinc-400"
                >
                  {hydrated
                    ? timeAgo(item.timestamp)
                    : fmtDateTimeShort(item.timestamp)}
                </time>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
