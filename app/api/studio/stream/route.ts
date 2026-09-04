import { eventBus, WEBHOOK_RECEIVED, REFRESH_UI } from "@/lib/event-bus";

/**
 * GET /api/studio/stream
 *
 * Server-Sent Events endpoint. Each connected browser tab holds one open
 * HTTP connection here. When a webhook arrives at /api/webhooks/paypal the
 * route emits on the shared in-process eventBus, which pushes a "data: webhook"
 * frame to every connected client. The client then calls router.refresh() to
 * re-render the server component tree (sidebar activity + current page).
 *
 * Lines starting with ":" are SSE comments — used as keep-alive pings so
 * proxies and load balancers don't close idle connections.
 */
export async function GET(): Promise<Response> {
  const encoder = new TextEncoder();
  let onEvent: (() => void) | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;

  /**
   * Release everything this connection holds. Idempotent, and called from
   * every path that ends the stream — cancel() when the tab goes away, and
   * both enqueue failures, which fire when the client is already gone but
   * cancel() has not (or will never) run. Without it those two paths leaked
   * a bus listener per connection: nothing caps them (`setMaxListeners(50)`
   * in lib/event-bus.ts only raises the threshold Node warns at), so the
   * leak is unbounded and its only symptom is one console warning at 51.
   */
  const close = (): void => {
    clearInterval(heartbeat);
    if (!onEvent) return;
    eventBus.off(WEBHOOK_RECEIVED, onEvent);
    eventBus.off(REFRESH_UI, onEvent);
    onEvent = undefined;
  };

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(": connected\n\n"));

      onEvent = () => {
        try {
          controller.enqueue(encoder.encode("data: webhook\n\n"));
        } catch {
          /* client already disconnected */
          close();
        }
      };

      // 15-second ping prevents proxy/nginx from closing idle SSE connections
      heartbeat = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(": ping\n\n"));
        } catch {
          close();
        }
      }, 15_000);

      eventBus.on(WEBHOOK_RECEIVED, onEvent);
      eventBus.on(REFRESH_UI, onEvent);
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
