import { listWebhookEvents, listWebhookEndpoints } from '@/lib/paypal'
import { getTunnelStatus }                          from '@/app/actions/tunnel'
import { deleteWebhookEndpoint }                    from '@/app/actions/webhook'
import { WebhooksClient }                           from '@/components/dashboard/webhooks-client'

export default async function WebhooksPage() {
  const [events, endpoints, tunnelState] = await Promise.all([
    listWebhookEvents(),
    listWebhookEndpoints(),
    getTunnelStatus(),
  ])

  const delivered = events.filter((e) => e.status === 'DELIVERED').length
  const deliveryRate = events.length > 0
    ? Math.round((delivered / events.length) * 100)
    : 0

  return (
    <WebhooksClient
      events={events}
      endpoints={endpoints}
      deliveryRate={deliveryRate}
      activeTunnelWebhookId={tunnelState.webhookId}
      onDeleteEndpoint={deleteWebhookEndpoint}
    />
  )
}
