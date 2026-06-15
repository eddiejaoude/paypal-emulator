/**
 * In-memory store for webhook events received through the PayPal Studio proxy.
 *
 * Resets on server restart — intentional for a local dev tool. If you need
 * persistence across restarts, swap the array for a SQLite file or similar.
 *
 * Max 200 events to prevent unbounded memory growth.
 */

export interface ForwardAttempt {
  timestamp: string
  targetUrl: string
  /** HTTP status from the developer's app. null = network error or timeout. */
  status: number | null
  latencyMs: number
  error?: string
}

export interface ReceivedEvent {
  /** PayPal-Transmission-Id header — unique per delivery attempt. */
  id: string
  /** e.g. CHECKOUT.ORDER.COMPLETED */
  type: string
  receivedAt: string
  headers: Record<string, string>
  rawBody: string
  /** Whether Studio successfully forwarded this to STUDIO_FORWARD_URL. */
  forwarded: boolean
  /** One entry per forward attempt (initial + any retries from the UI). */
  attempts: ForwardAttempt[]
}

const MAX_EVENTS = 200

// Module-level — persists for the lifetime of the dev server process.
const store: ReceivedEvent[] = []

export function addEvent(event: ReceivedEvent): void {
  store.unshift(event)
  if (store.length > MAX_EVENTS) store.length = MAX_EVENTS
}

export function getEvents(): ReceivedEvent[] {
  return store
}

export function getEvent(id: string): ReceivedEvent | undefined {
  return store.find((e) => e.id === id)
}

export function addAttempt(id: string, attempt: ForwardAttempt): void {
  const event = store.find((e) => e.id === id)
  if (event) {
    event.attempts.push(attempt)
    // Update forwarded flag if this attempt succeeded
    if (attempt.status !== null && attempt.status < 500) {
      event.forwarded = true
    }
  }
}
