import { listOrdersWithTimelinePage } from "@/lib/paypal";
import { isOffline } from "@/lib/env";
import { hasSyncedTransactions } from "@/lib/sync-store";
import { OrdersClient } from "@/components/dashboard/orders-client";

const PAGE_SIZE = 50;

export default async function OrdersPage({
  searchParams,
}: {
  searchParams: Promise<{ missing?: string; page?: string }>;
}) {
  // ?missing=<id> — set when an order detail page redirected here because its
  // record vanished (sync or sample/real mode switch).
  const { missing, page: pageParam } = await searchParams;
  const page = Math.max(1, parseInt(pageParam ?? "1", 10) || 1);

  const [{ orders, total }, offline, synced] = await Promise.all([
    listOrdersWithTimelinePage(page, PAGE_SIZE),
    isOffline(),
    hasSyncedTransactions(),
  ]);

  return (
    <OrdersClient
      orders={orders}
      total={total}
      page={page}
      pageSize={PAGE_SIZE}
      missingId={missing ?? null}
      offline={offline}
      // Static pre-sync sample rows (credentials set, never synced) aren't
      // real records anywhere — actions against them would just error.
      showActions={offline || synced}
    />
  );
}
