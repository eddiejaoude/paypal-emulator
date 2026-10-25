/**
 * The typed half of the live channel (#523). One discriminated union names a
 * data movement PayPal Emulator can paint as a pulse, carried end to end:
 *
 *   producer ── eventBus "paypal-emulator:transfer" ──▶ /api/paypal-emulator/stream
 *      ── SSE frame "event: transfer" ──▶ header EventSource
 *      ── window CustomEvent "paypal-emulator:transfer" ──▶ pulse consumers
 *
 * The generic "data: webhook" frame is deliberately untouched: it still
 * drives the debounced router.refresh() and the "paypal:synced" DOM event,
 * and a consumer must never infer direction from it — this union is the only
 * place direction is defined.
 *
 * Nothing here may import a Node module: the header bundle reads these
 * symbols client-side, so the eventBus constant + emit helper live in
 * lib/event-bus.ts while this file stays a pure vocabulary.
 */

/** What moved through the system. */
export type PayPalEmulatorTransferKind = "api-request" | "webhook" | "sync";

/** Which way it moved, from PayPal Emulator's seat in the middle. */
export type PayPalEmulatorTransferDirection = "outbound" | "inbound";

/** How it ended, when the producer knows. */
export type PayPalEmulatorTransferOutcome = "ok" | "failed";

export interface PayPalEmulatorTransferEvent {
  kind: PayPalEmulatorTransferKind;
  direction: PayPalEmulatorTransferDirection;
  outcome?: PayPalEmulatorTransferOutcome;
}

/** The window CustomEvent name the header re-broadcasts a frame as. */
export const PAYPAL_EMULATOR_TRANSFER_EVENT = "paypal-emulator:transfer";

/** The SSE event name on the wire (EventSource.addEventListener key). */
export const PAYPAL_EMULATOR_TRANSFER_SSE = "transfer";

/**
 * The query parameter a tab's stream URL carries: the server's live version
 * (lib/event-bus.ts `liveVersion()`) at the moment its page was requested.
 * The route compares it on connect and sends the refresh frame the tab
 * missed while it was not yet listening (#1067).
 */
export const STREAM_SINCE_PARAM = "since";

/** The URL a tab opens its live stream on, given the version it rendered. */
export function streamUrl(since: string): string {
  return `/api/paypal-emulator/stream?${new URLSearchParams({ [STREAM_SINCE_PARAM]: since })}`;
}

const KINDS = new Set<string>(["api-request", "webhook", "sync"]);
const DIRECTIONS = new Set<string>(["outbound", "inbound"]);
const OUTCOMES = new Set<string>(["ok", "failed"]);

/** Coerce an unknown payload into a PayPalEmulatorTransferEvent, or null. */
export function asTransferEvent(
  value: unknown,
): PayPalEmulatorTransferEvent | null {
  if (typeof value !== "object" || value === null) return null;
  const e = value as Record<string, unknown>;
  if (!KINDS.has(e.kind as string)) return null;
  if (!DIRECTIONS.has(e.direction as string)) return null;
  if (e.outcome !== undefined && !OUTCOMES.has(e.outcome as string)) {
    return null;
  }
  return {
    kind: e.kind as PayPalEmulatorTransferKind,
    direction: e.direction as PayPalEmulatorTransferDirection,
    ...(e.outcome !== undefined
      ? { outcome: e.outcome as PayPalEmulatorTransferOutcome }
      : {}),
  };
}

/** Serialize one event to its named SSE frame. */
export function transferFrame(event: PayPalEmulatorTransferEvent): string {
  return `event: ${PAYPAL_EMULATOR_TRANSFER_SSE}\ndata: ${JSON.stringify(event)}\n\n`;
}

/**
 * Parse a "transfer" frame's data payload client-side. A generic refresh
 * message ("webhook") or any malformed payload returns null — callers treat
 * null as "not a transfer", never as a transfer with no direction.
 */
export function parseTransferData(
  data: string,
): PayPalEmulatorTransferEvent | null {
  try {
    return asTransferEvent(JSON.parse(data));
  } catch {
    return null;
  }
}
