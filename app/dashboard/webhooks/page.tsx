import { listWebhookEvents, listWebhookEndpoints } from '@/lib/paypal'
import { WebhooksClient } from '@/components/dashboard/webhooks-client'

export default async function WebhooksPage() {
  const [events, endpoints] = await Promise.all([
    listWebhookEvents(),
    listWebhookEndpoints(),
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
    />
  )
}
