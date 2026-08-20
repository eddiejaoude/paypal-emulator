import { listOrdersWithTimelinePage } from "@/lib/paypal";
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

  const { orders, total } = await listOrdersWithTimelinePage(page, PAGE_SIZE);

  return (
    <OrdersClient
      orders={orders}
      total={total}
      page={page}
      pageSize={PAGE_SIZE}
      missingId={missing ?? null}
    />
  );
}
