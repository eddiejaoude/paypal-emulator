import { type NextRequest, NextResponse } from "next/server";
import { getForwardUrl } from "@/lib/env";
import {
  addEvent,
  addAttempt,
  getEvent,
  type ReceivedEvent,
} from "@/lib/webhook-store";
import { upsertSubscriber, updateSubscriberStatus } from "@/lib/sync-store";
import { eventBus, WEBHOOK_RECEIVED } from "@/lib/event-bus";
import type { Subscriber } from "@/types";

// ─── Real-time event processor ────────────────────────────────────────────────

/**
 * Parse incoming PayPal webhook events and update the relevant SQLite tables.
 * This keeps subscribers and order status current without a manual sync.
 *
 * Called fire-and-forget after addEvent() — errors are swallowed so they
 * never affect the 200 response back to PayPal.
 */
async function processWebhookEvent(
  eventType: string,
  rawBody: string,
): Promise<void> {
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return; // malformed — nothing to process
  }

  const resource = payload.resource as Record<string, unknown> | undefined;
  if (!resource) return;

  // ── Billing subscription events ──────────────────────────────────────────

  if (eventType.startsWith("BILLING.SUBSCRIPTION.")) {
    const subId = String(resource.id ?? "");
    if (!subId) return;

    // Extract subscriber email
    const subscriber = resource.subscriber as
      | Record<string, unknown>
      | undefined;
    const email = String(subscriber?.email_address ?? "");

    // Extract next billing date
    const billingInfo = resource.billing_info as
      | Record<string, unknown>
      | undefined;
    const nextBillingDate = String(billingInfo?.next_billing_time ?? "—");

    // Extract plan details from the plan link or id
    const planId = String(resource.plan_id ?? "");
    const planName = String(
      (resource.plan as Record<string, unknown>)?.name ?? planId,
    );

    // Extract amount from billing_info.last_payment or plan override
    const lastPayment = billingInfo?.last_payment as
      | Record<string, unknown>
      | undefined;
    const amountObj = lastPayment?.amount as
      | Record<string, unknown>
      | undefined;
    const amount = parseFloat(String(amountObj?.value ?? "0"));
    const currency = String(amountObj?.currency_code ?? "USD");

    const createdAt = String(resource.create_time ?? new Date().toISOString());

    switch (eventType) {
      case "BILLING.SUBSCRIPTION.ACTIVATED":
      case "BILLING.SUBSCRIPTION.RE_ACTIVATED": {
        const sub: Subscriber = {
          id: subId,
          planId,
          planName,
          email,
          status: "ACTIVE",
          nextBillingDate,
          amount,
          currency,
          createdAt,
        };
        await upsertSubscriber(sub);
        break;
      }
      case "BILLING.SUBSCRIPTION.CANCELLED":
        await updateSubscriberStatus(subId, "CANCELLED");
        break;
      case "BILLING.SUBSCRIPTION.SUSPENDED":
        await updateSubscriberStatus(subId, "SUSPENDED");
        break;
      case "BILLING.SUBSCRIPTION.PAYMENT.COMPLETED":
        await updateSubscriberStatus(subId, "ACTIVE", nextBillingDate);
        break;
      case "BILLING.SUBSCRIPTION.PAYMENT.FAILED":
        await updateSubscriberStatus(subId, "SUSPENDED");
        break;
    }
  }
}

/**
 * PayPal Studio webhook proxy.
 *
 * PayPal sends events here (via the Cloudflare tunnel). Studio:
 *   1. Stores the raw payload + headers in .studio/events.db (persisted)
 *   2. If STUDIO_FORWARD_URL is set, forwards to the developer's local app
 *   3. Logs every attempt (status + latency) for the Webhooks UI
 *   4. Always returns 200 to PayPal so PayPal doesn't retry at us —
 *      retries from Studio are UI-driven and handled via the PUT endpoint.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const rawBody = await req.text();

  // Capture all PayPal-specific headers
  const headers: Record<string, string> = {};
  req.headers.forEach((value, key) => {
    headers[key] = value;
  });

  // Parse event type from body — fail gracefully if malformed
  let eventType = "UNKNOWN";
  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    if (typeof parsed.event_type === "string") eventType = parsed.event_type;
  } catch {
    // keep UNKNOWN
  }

  const transmissionId =
    req.headers.get("paypal-transmission-id") ?? `studio-${Date.now()}`;

  const event: ReceivedEvent = {
    id: transmissionId,
    type: eventType,
    receivedAt: new Date().toISOString(),
    headers,
    rawBody,
    forwarded: false,
    attempts: [],
  };

  // Forward to developer's app if configured
  const forwardUrl = getForwardUrl();
  if (forwardUrl) {
    const start = Date.now();
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5_000);

      const fwdRes = await fetch(forwardUrl, {
        method: "POST",
        headers: {
          "content-type": req.headers.get("content-type") ?? "application/json",
          // Pass through PayPal's own verification headers so the app can verify
          "paypal-transmission-id": headers["paypal-transmission-id"] ?? "",
          "paypal-transmission-sig": headers["paypal-transmission-sig"] ?? "",
          "paypal-transmission-time": headers["paypal-transmission-time"] ?? "",
          "paypal-cert-url": headers["paypal-cert-url"] ?? "",
          "paypal-auth-algo": headers["paypal-auth-algo"] ?? "",
          "x-studio-forwarded": "1",
        },
        body: rawBody,
        signal: controller.signal,
      });

      clearTimeout(timeoutId);
      event.forwarded = fwdRes.status < 500;
      event.attempts.push({
        timestamp: new Date().toISOString(),
        targetUrl: forwardUrl,
        status: fwdRes.status,
        latencyMs: Date.now() - start,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unknown error";
      event.attempts.push({
        timestamp: new Date().toISOString(),
        targetUrl: forwardUrl,
        status: null,
        latencyMs: Date.now() - start,
        error: message.includes("abort")
          ? "Request timed out after 5s"
          : message,
      });
    }
  }

  // Persist to SQLite — survives server restarts
  await addEvent(event);

  // Notify all connected SSE clients so the UI updates without polling
  eventBus.emit(WEBHOOK_RECEIVED);

  // Process the event to keep other tables up to date in real time.
  // Errors here are non-fatal — the event is already stored.
  processWebhookEvent(eventType, rawBody).catch(() => undefined);

  return NextResponse.json({ received: true }, { status: 200 });
}

/**
 * Retry endpoint — re-sends a stored event's payload to STUDIO_FORWARD_URL.
 * Called from the Webhooks UI retry button. Does not involve PayPal at all.
 *
 * Body: { eventId: string }
 */
export async function PUT(req: NextRequest): Promise<NextResponse> {
  const body = (await req.json()) as { eventId?: string };
  if (!body.eventId) {
    return NextResponse.json({ error: "Missing eventId" }, { status: 400 });
  }

  const event = await getEvent(body.eventId);
  if (!event) {
    return NextResponse.json({ error: "Event not found" }, { status: 404 });
  }

  const forwardUrl = getForwardUrl();
  if (!forwardUrl) {
    return NextResponse.json(
      { error: "STUDIO_FORWARD_URL not configured" },
      { status: 422 },
    );
  }

  const start = Date.now();
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5_000);

    const fwdRes = await fetch(forwardUrl, {
      method: "POST",
      headers: {
        "content-type": event.headers["content-type"] ?? "application/json",
        "paypal-transmission-id": event.headers["paypal-transmission-id"] ?? "",
        "paypal-transmission-sig":
          event.headers["paypal-transmission-sig"] ?? "",
        "paypal-transmission-time":
          event.headers["paypal-transmission-time"] ?? "",
        "paypal-cert-url": event.headers["paypal-cert-url"] ?? "",
        "paypal-auth-algo": event.headers["paypal-auth-algo"] ?? "",
        "x-studio-forwarded": "1",
        "x-studio-retry": "1",
      },
      body: event.rawBody,
      signal: controller.signal,
    });

    clearTimeout(timeoutId);
    const attempt = {
      timestamp: new Date().toISOString(),
      targetUrl: forwardUrl,
      status: fwdRes.status,
      latencyMs: Date.now() - start,
    };
    await addAttempt(body.eventId, attempt);
    return NextResponse.json({ ok: true, attempt });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    const attempt = {
      timestamp: new Date().toISOString(),
      targetUrl: forwardUrl,
      status: null as null,
      latencyMs: Date.now() - start,
      error: message.includes("abort") ? "Request timed out after 5s" : message,
    };
    await addAttempt(body.eventId, attempt);
    return NextResponse.json({ ok: false, attempt }, { status: 502 });
  }
}
