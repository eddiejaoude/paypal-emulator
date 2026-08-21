import { NextResponse } from "next/server";
import { listWebhookEvents } from "@/lib/paypal";
import {
  hasSyncedTransactions,
  getTransactionsPage,
  hasSynced,
  hasSubscribers,
  getSubscribers,
} from "@/lib/sync-store";
import { mockOrders, mockSubscribers } from "@/lib/mock";
import { fmtCurrency } from "@/lib/format";

export const dynamic = "force-dynamic";

export interface SearchItem {
  type: "order" | "event" | "subscriber";
  id: string;
  label: string;
  sub: string;
  href: string;
}

/**
 * The transactions fetcher can sync up to 10k rows; an unbounded index would
 * ship megabytes to the overlay on every open. Recent rows are what Cmd+K is
 * for — cap each source and note it in the UI copy if this ever feels short.
 */
const MAX_INDEX_ROWS_PER_SOURCE = 500;

/**
 * GET /api/studio/search
 *
 * The searchable index for the Cmd+K overlay, built through the same
 * lib/paypal readers the pages use — so results always match what the
 * dashboard shows (synced real data, or the sample set offline) instead of a
 * static snapshot. The overlay fetches once per open and filters client-side
 * for instant keystrokes; each source is capped at the most recent
 * MAX_INDEX_ROWS_PER_SOURCE rows (all readers return newest-first).
 */
export async function GET(): Promise<NextResponse<SearchItem[]>> {
  try {
    // Rows are capped in SQL (LIMIT) — never load whole tables to slice them.
    // Mode fallbacks mirror lib/paypal's readers: synced data when present,
    // the sample set before the first sync.
    const [orders, allEvents, subscribers] = await Promise.all([
      hasSyncedTransactions()
        .then((synced) =>
          synced
            ? getTransactionsPage(MAX_INDEX_ROWS_PER_SOURCE, 0)
            : mockOrders.slice(0, MAX_INDEX_ROWS_PER_SOURCE),
        )
        .catch(() => []),
      listWebhookEvents().catch(() => []),
      hasSubscribers()
        .then(async (has) => {
          if (has) return getSubscribers(MAX_INDEX_ROWS_PER_SOURCE);
          if (await hasSynced()) return [];
          return mockSubscribers.slice(0, MAX_INDEX_ROWS_PER_SOURCE);
        })
        .catch(() => []),
    ]);
    const events = allEvents.slice(0, MAX_INDEX_ROWS_PER_SOURCE);

    const items: SearchItem[] = [
      ...orders.map(
        (o): SearchItem => ({
          type: "order",
          id: o.id,
          label: o.id,
          sub: `${o.customerName ?? o.customer} · ${fmtCurrency(o.amount, o.currency)} · ${o.status}`,
          href: `/dashboard/orders/${encodeURIComponent(o.id)}`,
        }),
      ),
      ...events.map(
        (e): SearchItem => ({
          type: "event",
          id: e.id,
          label: e.type,
          sub: `${e.resourceId} · ${e.status}`,
          // Opens the Webhooks page with this event preselected in the drawer
          href: `/dashboard/webhooks?event=${encodeURIComponent(e.id)}`,
        }),
      ),
      ...subscribers.map(
        (s): SearchItem => ({
          type: "subscriber",
          id: s.id,
          label: s.email,
          sub: `${s.planName} · ${s.status}`,
          // Subscriber rows carry id anchors (scroll-mt) for deep links
          href: `/dashboard/subscriptions#${encodeURIComponent(s.id)}`,
        }),
      ),
    ];

    return NextResponse.json(items);
  } catch {
    return NextResponse.json([]);
  }
}
