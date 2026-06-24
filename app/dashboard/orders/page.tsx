import { listOrdersWithTimeline } from "@/lib/paypal";
import { OrdersClient } from "@/components/dashboard/orders-client";

export default async function OrdersPage() {
  const orders = await listOrdersWithTimeline();
  return <OrdersClient orders={orders} />;
}
