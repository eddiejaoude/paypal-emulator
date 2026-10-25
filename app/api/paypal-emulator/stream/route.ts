import {
  eventBus,
  liveVersion,
  WEBHOOK_RECEIVED,
  REFRESH_UI,
  PAYPAL_EMULATOR_TRANSFER,
} from "@/lib/event-bus";
import {
  STREAM_SINCE_PARAM,
  transferFrame,
  type PayPalEmulatorTransferEvent,
} from "@/lib/paypal-emulator-stream";
import { forbiddenTunnel } from "@/lib/request-origin";

/**
 * GET /api/paypal-emulator/stream
 *
 * Server-Sent Events endpoint. Each connected browser tab holds one open
 * HTTP connection here. When a webhook arrives at /api/webhooks/paypal the
 * route emits on the shared in-process eventBus, which pushes a "data: webhook"
 * frame to every connected client. The client then calls router.refresh() to
 * re-render the server component tree (sidebar activity + current page).
 *
 * Lines starting with ":" are SSE comments — used as keep-alive pings so
 * proxies and load balancers don't close idle connections.
 *
 * Two frame shapes coexist on purpose (#523). The generic "data: webhook"
 * frame is the old refresh contract. Every client behaviour hangs off it, so
 * WEBHOOK_RECEIVED still sends it unchanged. Beside it, named
 * "event: transfer" frames carry a typed PayPalEmulatorTransferEvent emitted by the
 * producer that knows what moved, in which direction, and whether it worked.
 * Direction is never inferred from a generic frame: REFRESH_UI and
 * WEBHOOK_RECEIVED map to refresh frames and nothing else.
 *
 * The tunnel gate runs before the stream is built, so a refused request
 * registers no bus listener and arms no heartbeat.
 *
 * Catch-up on connect (#1067). A tab connects only after its page has been
 * rendered and hydrated, so a change announced in between reached no tab and
 * the open page never re-read it. `?since=` names the live version the page
 * was requested at (lib/event-bus.ts `liveVersion()`); when the version has
 * moved since, the first frame after ": connected" is the refresh frame that
 * tab missed. The browser reconnects to the same URL, so a reconnect after
 * any change also re-reads once, which is what a gap in the stream needs. A
 * request with no `since` has no render to compare and gets no catch-up.
 */
export async function GET(req: Request): Promise<Response> {
  const forbidden = forbiddenTunnel(req, "live update stream");
  if (forbidden) return forbidden;

  const since = new URL(req.url).searchParams.get(STREAM_SINCE_PARAM);
  const encoder = new TextEncoder();
  const subscriptions: Array<[string, (...args: unknown[]) => void]> = [];
  let heartbeat: ReturnType<typeof setInterval> | undefined;

  /**
   * Release everything this connection holds. Idempotent, and called from
   * every path that ends the stream — cancel() when the tab goes away, and
   * the enqueue failures, which fire when the client is already gone but
   * cancel() has not (or will never) run. Without it those two paths leaked
   * a bus listener per connection: nothing caps them (`setMaxListeners(50)`
   * in lib/event-bus.ts only raises the threshold Node warns at), so the
   * leak is unbounded and its only symptom is one console warning at 51.
   */
  const close = (): void => {
    clearInterval(heartbeat);
    for (const [event, listener] of subscriptions.splice(0)) {
      eventBus.off(event, listener);
    }
  };

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(": connected\n\n"));

      const send = (frame: string): void => {
        try {
          controller.enqueue(encoder.encode(frame));
        } catch {
          /* client already disconnected */
          close();
        }
      };

      const subscribe = <T extends unknown[]>(
        event: string,
        listener: (...args: T) => void,
      ): void => {
        // The payload type is this connection's business; the registry only
        // needs the function back for off().
        const stored = listener as (...args: unknown[]) => void;
        eventBus.on(event, stored);
        subscriptions.push([event, stored]);
      };

      // The old contract: any webhook feed change still refreshes the UI.
      // It cannot type the movement: producers also use this event for
      // outbound deliveries and verification-only row changes.
      subscribe(WEBHOOK_RECEIVED, () => {
        send("data: webhook\n\n");
      });
      // Generic refresh — no kind or direction is implied by it, ever.
      subscribe(REFRESH_UI, () => send("data: webhook\n\n"));
      // The typed channel: producers emit the union verbatim.
      subscribe(
        PAYPAL_EMULATOR_TRANSFER,
        (transfer: PayPalEmulatorTransferEvent) => {
          send(transferFrame(transfer));
        },
      );

      // Subscribed first, compared second: start() runs to completion before
      // any emit can, so no change falls between the two.
      if (since !== null && since !== liveVersion()) send("data: webhook\n\n");

      // 15-second ping prevents proxy/nginx from closing idle SSE connections
      heartbeat = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(": ping\n\n"));
        } catch {
          close();
        }
      }, 15_000);
    },
    cancel: close,
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no", // tell nginx not to buffer this stream
    },
  });
}
