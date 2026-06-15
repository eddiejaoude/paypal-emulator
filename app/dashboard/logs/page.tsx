import { listApiLogs } from '@/lib/paypal'
import { LogsClient } from '@/components/dashboard/logs-client'

export default async function LogsPage() {
  const logs = await listApiLogs()
  return <LogsClient logs={logs} />
}
