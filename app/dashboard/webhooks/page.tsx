import { listWebhookEvents, listWebhookEndpoints } from "@/lib/paypal";
import { getTunnelStatus } from "@/app/actions/tunnel";
import { deleteWebhookEndpoint } from "@/app/actions/webhook";
import { WebhooksClient } from "@/components/dashboard/webhooks-client";

export default async function WebhooksPage({
  searchParams,
}: {
  searchParams: Promise<{ event?: string }>;
}) {
  // ?event=<id> deep-links straight into the payload drawer (used by Cmd+K
  // search results). Reading searchParams also keeps this page dynamic.
  const [{ event }, events, endpoints, tunnelState] = await Promise.all([
    searchParams,
    listWebhookEvents(),
    listWebhookEndpoints(),
    getTunnelStatus(),
  ]);

  const delivered = events.filter((e) => e.status === "DELIVERED").length;
  const deliveryRate =
    events.length > 0 ? Math.round((delivered / events.length) * 100) : 0;

  return (
    <WebhooksClient
      events={events}
      endpoints={endpoints}
      deliveryRate={deliveryRate}
      activeTunnelWebhookId={tunnelState.webhookId}
      onDeleteEndpoint={deleteWebhookEndpoint}
      initialEventId={event ?? null}
    />
  );
}
