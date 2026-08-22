import { listPaymentsWithTimelinePage } from "@/lib/paypal";
import { isOffline } from "@/lib/env";
import { hasSyncedTransactions } from "@/lib/sync-store";
import { PaymentsClient } from "@/components/dashboard/payments-client";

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
  }>;
}) {
  // ?missing=<id> — set when a payment detail page redirected here because its
  // record vanished (sync or sample/real mode switch).
  const { missing, page: pageParam, q, from, to } = await searchParams;
  const page = Math.max(1, parseInt(pageParam ?? "1", 10) || 1);

  const filters = {
    q: q?.trim() || undefined,
    from: from && ISO_DATE.test(from) ? from : undefined,
    to: to && ISO_DATE.test(to) ? to : undefined,
  };

  const [{ payments, total }, offline, synced] = await Promise.all([
    listPaymentsWithTimelinePage(page, PAGE_SIZE, filters),
    isOffline(),
    hasSyncedTransactions(),
  ]);

  return (
    <PaymentsClient
      payments={payments}
      total={total}
      page={page}
      pageSize={PAGE_SIZE}
      missingId={missing ?? null}
      filters={filters}
      offline={offline}
      synced={!offline && synced}
      // Static pre-sync sample rows (credentials set, never synced) aren't
      // real records anywhere — actions against them would just error.
      showActions={offline || synced}
    />
  );
}
