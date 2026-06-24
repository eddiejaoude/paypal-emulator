import { eventBus, WEBHOOK_RECEIVED, REFRESH_UI } from "@/lib/event-bus";

export const dynamic = "force-dynamic";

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

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(": connected\n\n"));

      onEvent = () => {
        try {
          controller.enqueue(encoder.encode("data: webhook\n\n"));
        } catch {
          /* client already disconnected */
        }
      };

      // 15-second ping prevents proxy/nginx from closing idle SSE connections
      heartbeat = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(": ping\n\n"));
        } catch {
          clearInterval(heartbeat);
        }
      }, 15_000);

      eventBus.on(WEBHOOK_RECEIVED, onEvent);
      eventBus.on(REFRESH_UI, onEvent);
    },
    cancel() {
      clearInterval(heartbeat);
      if (onEvent) {
        eventBus.off(WEBHOOK_RECEIVED, onEvent);
        eventBus.off(REFRESH_UI, onEvent);
      }
    },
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
