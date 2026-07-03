import { listOrdersWithTimeline } from "@/lib/paypal";
import { OrdersClient } from "@/components/dashboard/orders-client";

export default async function OrdersPage({
  searchParams,
}: {
  searchParams: Promise<{ missing?: string }>;
}) {
  // ?missing=<id> — set when an order detail page redirected here because its
  // record vanished (sync or sample/real mode switch).
  const [{ missing }, orders] = await Promise.all([
    searchParams,
    listOrdersWithTimeline(),
  ]);
  return <OrdersClient orders={orders} missingId={missing ?? null} />;
}
