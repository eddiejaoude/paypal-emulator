import { listPaymentFacets, listPaymentsWithTimelinePage } from "@/lib/paypal";
import { isOffline } from "@/lib/env";
import { isCurrencyCode } from "@/lib/money";
import {
  getPaymentCurrencies,
  getTransactionFilters,
  hasSyncedTransactions,
  PAYMENT_KINDS,
  PAYMENT_STATUSES,
  type PaymentFilters,
} from "@/lib/sync-store";
import { emptySyncedDataHint } from "@/lib/sync-status";
import { PaymentsClient } from "@/components/dashboard/payments-client";

import type { Metadata } from "next";
import { navLabel } from "@/components/layout/nav-items";

export const metadata: Metadata = { title: navLabel("payments") };

const PAGE_SIZE = 50;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export default async function PaymentsPage({
  searchParams,
}: {
  searchParams: Promise<{
    missing?: string;
    page?: string;
    q?: string;
    from?: string;
    to?: string;
    status?: string;
    type?: string;
    currency?: string;
  }>;
}) {
  // ?missing=<id> — set when a payment detail page redirected here because its
  // record vanished (sync or sample/real mode switch).
  const {
    missing,
    page: pageParam,
    q,
    from,
    to,
    status,
    type,
    currency,
  } = await searchParams;
  const page = Math.max(1, parseInt(pageParam ?? "1", 10) || 1);

  // A value outside its domain is dropped as if absent, like a non-ISO date:
  // the table is then unfiltered by that dimension and its chip group shows
  // "Any", rather than querying for something no row can hold.
  const filters: PaymentFilters = {
    q: q?.trim() || undefined,
    from: from && ISO_DATE.test(from) ? from : undefined,
    to: to && ISO_DATE.test(to) ? to : undefined,
    status: PAYMENT_STATUSES.find((known) => known === status),
    kind: PAYMENT_KINDS.find((known) => known === type),
    currency: isCurrencyCode(currency) ? currency : undefined,
  };

  // ISO dates sort lexicographically, so this is the whole test: a range that
  // ends before it starts can never match anything, and saying "no payments
  // match your filters" for it sends the developer hunting for missing data
  // instead of at the two inputs they typed backwards.
  const rangeReversed = !!(
    filters.from &&
    filters.to &&
    filters.from > filters.to
  );

  const [
    { payments, total },
    offline,
    synced,
    syncFilters,
    currencies,
    facets,
    emptyHint,
  ] = await Promise.all([
    listPaymentsWithTimelinePage(page, PAGE_SIZE, filters),
    isOffline(),
    hasSyncedTransactions(),
    getTransactionFilters(),
    // Which currencies the filter offers: every currency stored, whatever a
    // row's provenance. NOT the revenue aggregate, which is money and so
    // counts only the settled ledger: an order observed through the
    // recording proxy is in this list and on this page, and has no aggregate
    // row to be found in.
    getPaymentCurrencies().catch(() => []),
    // Which statuses and types the chips offer: what the table could list.
    listPaymentFacets(),
    // Why an empty table is empty, on PayPal's sandbox: never synced, or a
    // sync that finished and returned nothing. Both look the same here.
    emptySyncedDataHint("transactions"),
  ]);

  // The upper clamp on ?page=. Only knowable after the count, so the page
  // above it is fetched (and comes back empty) rather than guessed at; what
  // matters is that the empty table then says WHY it is empty instead of
  // claiming the integration has no payments.
  const lastPage = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <PaymentsClient
      payments={payments}
      total={total}
      page={page}
      pageSize={PAGE_SIZE}
      lastPage={lastPage}
      rangeReversed={rangeReversed}
      missingId={missing ?? null}
      filters={filters}
      offline={offline}
      synced={!offline && synced}
      // Static pre-sync sample rows (credentials set, never synced) aren't
      // real records anywhere — actions against them would just error.
      showActions={offline || synced}
      syncFilters={syncFilters}
      emptyHint={emptyHint}
      currencies={currencies}
      facets={facets}
    />
  );
}
