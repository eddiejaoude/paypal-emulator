import { NextResponse } from "next/server";
import { listWebhookEvents } from "@/lib/paypal";
import {
  hasSyncedTransactions,
  getPaymentsPage,
  hasSynced,
  hasSubscribers,
  getSubscribers,
} from "@/lib/sync-store";
import { mockPayments, mockSubscribers } from "@/lib/mock";
import { fmtCurrency } from "@/lib/format";
import { customerLabelFor, paypalIdFor } from "@/types";
import { jsonError } from "@/lib/api-error";
import { forbiddenTunnel } from "@/lib/request-origin";
import { subscriberHref } from "@/lib/subscriber-href";

export interface SearchItem {
  /**
   * What the row IS. "order" is reserved for Orders v2 resources;
   * Transaction Search rows are "transaction" — they are not orders and
   * labelling them as such would misstate what the developer is looking at.
   */
  type: "order" | "transaction" | "event" | "subscriber";
  /** Studio's key for the row — matches the href, not a PayPal id. */
  id: string;
  /** What the row is CALLED: PayPal's order id or transaction_id. */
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
export async function GET(req: Request): Promise<Response> {
  const forbidden = forbiddenTunnel(req, "search index");
  if (forbidden) return forbidden;

  try {
    // Rows are capped in SQL (LIMIT) — never load whole tables to slice them.
    // Mode fallbacks mirror lib/paypal's readers: synced data when present,
    // the sample set before the first sync.
    const [payments, allEvents, subscribers] = await Promise.all([
      hasSyncedTransactions()
        .then((synced) =>
          synced
            ? getPaymentsPage(MAX_INDEX_ROWS_PER_SOURCE, 0)
            : mockPayments.slice(0, MAX_INDEX_ROWS_PER_SOURCE),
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
      // `id` is Studio's row key (what the href addresses), `label` is
      // PayPal's id (what the developer types). The overlay matches on both,
      // so pasting a transaction_id finds every row reported under it.
      ...payments.map((p): SearchItem => ({
        type: p.kind,
        id: p.id,
        label: paypalIdFor(p),
        sub: `${customerLabelFor(p)} · ${fmtCurrency(p.amount, p.currency)} · ${p.status}`,
        href: `/dashboard/payments/${encodeURIComponent(p.id)}`,
      })),
      ...events.map((e): SearchItem => ({
        type: "event",
        id: e.id,
        label: e.type,
        sub: `${e.resourceId} · ${e.status}`,
        // Opens the Webhooks page with this event preselected in the drawer
        href: `/dashboard/webhooks?event=${encodeURIComponent(e.id)}`,
      })),
      ...subscribers.map((s): SearchItem => ({
        type: "subscriber",
        id: s.id,
        label: s.email,
        sub: `${s.planName} · ${s.status}`,
        // Opens the Subscriptions page that holds this row, scrolled to it
        href: subscriberHref(s.id),
      })),
    ];

    return NextResponse.json(items);
  } catch (err) {
    // Each source above already falls back to [] on its own failure, so
    // reaching here means something no source could absorb. A 200 `[]` told
    // the palette "your account has nothing in it" (#182); the palette needs
    // to know the index is missing so it can say so.
    return jsonError(
      500,
      "STUDIO_STORE_UNAVAILABLE",
      `The search index could not be built: ${
        err instanceof Error ? err.message : "unknown error"
      }`,
    );
  }
}
