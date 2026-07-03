import { NextResponse } from "next/server";
import { listOrders, listWebhookEvents, listSubscribers } from "@/lib/paypal";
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
 * GET /api/studio/search
 *
 * The full searchable index for the Cmd+K overlay, built through the same
 * lib/paypal readers the pages use — so results always match what the
 * dashboard shows (synced real data, or the sample set offline) instead of a
 * static snapshot. Datasets are small (hundreds of rows at most), so the
 * overlay fetches once per open and filters client-side for instant
 * keystrokes.
 */
export async function GET(): Promise<NextResponse<SearchItem[]>> {
  try {
    const [orders, events, subscribers] = await Promise.all([
      listOrders().catch(() => []),
      listWebhookEvents().catch(() => []),
      listSubscribers().catch(() => []),
    ]);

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
