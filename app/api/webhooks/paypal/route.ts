import { type NextRequest, NextResponse } from "next/server";
import { getForwardUrl, hasCredentials, isOffline } from "@/lib/env";
import {
  addEventIfNew,
  addAttempt,
  getEvent,
  type EventVerification,
  type ReceivedEvent,
} from "@/lib/webhook-store";
import { upsertSubscriber, updateSubscriberStatus } from "@/lib/sync-store";
import { eventBus, WEBHOOK_RECEIVED } from "@/lib/event-bus";
import { getTunnelState } from "@/lib/tunnel";
import { getPayPalToken, verifyPayPalWebhookSignature } from "@/lib/paypal-api";
import { forwardToApp, buildForwardHeaders } from "@/lib/forward";
import { isLocalHostHeader } from "@/lib/request-origin";
import { WEBHOOK_EVENTS } from "@/types";
import type { Subscriber, SubscriptionStatus } from "@/types";

const SUBSCRIPTION_STATUSES: readonly SubscriptionStatus[] = [
  "ACTIVE",
  "SUSPENDED",
  "CANCELLED",
  "PENDING",
];

function isSubscriptionStatus(value: string): value is SubscriptionStatus {
  return (SUBSCRIPTION_STATUSES as readonly string[]).includes(value);
}

/**
 * The only internet-reachable route (via the tunnel), so inbound bodies are
 * untrusted. Real PayPal webhook payloads are a few KB; 1MB is far above any
 * legitimate delivery and stops a flood of large bodies filling the local DB.
 */
const MAX_BODY_BYTES = 1_000_000;

/**
 * Read the request body with the size limit enforced BEFORE buffering:
 * a declared Content-Length over the cap is rejected without reading at all,
 * and a chunked body is aborted mid-stream the moment it exceeds the cap —
 * an oversized body never occupies memory in full. Returns null when over
 * the limit.
 */
async function readBodyCapped(
  req: NextRequest,
  maxBytes: number,
): Promise<string | null> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return null;

  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// ─── Real-time event processor ────────────────────────────────────────────────

/**
 * Parse incoming PayPal webhook events and update the relevant SQLite tables.
 * This keeps subscribers and order status current without a manual sync.
 *
 * Called fire-and-forget after the event is stored — errors are swallowed so
 * they never affect the 200 response back to PayPal.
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
      case WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED:
      case WEBHOOK_EVENTS.SUBSCRIPTION_REACTIVATED: {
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
      case WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED:
        await updateSubscriberStatus(subId, "CANCELLED");
        break;
      case WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED:
        await updateSubscriberStatus(subId, "SUSPENDED");
        break;
      case WEBHOOK_EVENTS.SUBSCRIPTION_PAYMENT_FAILED: {
        // A failed payment does not itself suspend a subscription — PayPal
        // retries per the plan's payment_preferences and emits
        // BILLING.SUBSCRIPTION.SUSPENDED only if it gives up. The delivered
        // subscription resource carries its real status; mirror that instead
        // of inventing a transition.
        const status = String(resource.status ?? "");
        if (isSubscriptionStatus(status)) {
          await updateSubscriberStatus(subId, status);
        }
        break;
      }
    }
    return;
  }

  // ── Subscription payments ─────────────────────────────────────────────────
  //
  // Successful subscription billing arrives as PAYMENT.SALE.COMPLETED (a v1
  // sale resource), NOT as a BILLING.SUBSCRIPTION.* event. The sale carries
  // its subscription id in billing_agreement_id; a completed payment means
  // the subscription is active.
  if (eventType === WEBHOOK_EVENTS.SALE_COMPLETED) {
    const subId = String(resource.billing_agreement_id ?? "");
    if (subId) await updateSubscriberStatus(subId, "ACTIVE");
  }
}

/**
 * PayPal Studio webhook proxy.
 *
 * PayPal sends events here (via the Cloudflare tunnel). Studio:
 *   1. Stores the raw payload + headers in .studio/events.db (persisted).
 *      Duplicate transmission ids are replays and are acknowledged but not
 *      stored, forwarded, or processed again.
 *   2. If STUDIO_FORWARD_URL is set, forwards to the developer's local app
 *   3. Logs every attempt (status + latency) for the Webhooks UI
 *   4. Always returns 200 to PayPal so PayPal doesn't retry at us —
 *      retries from Studio are UI-driven and handled via the PUT endpoint.
 *
 * Fail-closed rules for the internet-facing path:
 *   • Tunnel-origin deliveries are refused outright when Studio has no
 *     registered tunnel webhook — with nothing registered, nothing legitimate
 *     can be arriving, so anything that does is forged.
 *   • Studio only acts on (mutates its tables for) events whose signature
 *     PayPal confirmed. Unverified events are still stored and forwarded —
 *     flagged via x-studio-signature-verification — because the developer's
 *     app is expected to verify deliveries itself.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const isTunnelOrigin = !isLocalHostHeader(req.headers.get("host") ?? "");
  const tunnelWebhookId = getTunnelState().webhookId;

  // Tunnel traffic with no registered webhook can only be forged or stray —
  // reject it before reading anything. Empty 404, matching the host gate.
  if (isTunnelOrigin && !tunnelWebhookId) {
    return new NextResponse(null, { status: 404 });
  }

  const rawBody = await readBodyCapped(req, MAX_BODY_BYTES);
  if (rawBody === null) {
    return NextResponse.json({ error: "Payload too large" }, { status: 413 });
  }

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

  // Verify the delivery signature with PayPal. Needs the id of the endpoint
  // PayPal delivered to — the tunnel's auto-registered webhook.
  let verification: EventVerification = "unverified";
  if (tunnelWebhookId && hasCredentials() && !(await isOffline())) {
    try {
      const token = await getPayPalToken();
      const status = await verifyPayPalWebhookSignature(
        token,
        tunnelWebhookId,
        headers,
        rawBody,
      );
      if (status === "SUCCESS") verification = "verified";
      else if (status === "FAILURE") verification = "failed";
    } catch {
      // Verification unavailable — leave as "unverified"
    }
  }

  const event: ReceivedEvent = {
    id: transmissionId,
    type: eventType,
    receivedAt: new Date().toISOString(),
    headers,
    rawBody,
    forwarded: false,
    attempts: [],
    verification,
  };

  // Persist BEFORE forwarding. The transmission id is attacker-controllable,
  // so a replayed or colliding id must never overwrite the stored original —
  // and a replay must not trigger a second forward or processing pass.
  const isNew = await addEventIfNew(event);
  if (!isNew) {
    return NextResponse.json({ received: true, duplicate: true });
  }

  // Forward to developer's app if configured
  const forwardUrl = getForwardUrl();
  if (forwardUrl) {
    const result = await forwardToApp(
      forwardUrl,
      buildForwardHeaders(headers, {
        "x-studio-signature-verification": verification,
      }),
      rawBody,
    );
    await addAttempt(transmissionId, result.attempt);
  }

  // Notify all connected SSE clients so the UI updates without polling
  eventBus.emit(WEBHOOK_RECEIVED);

  // Act on the event only when PayPal confirmed the signature — a forged or
  // unverifiable delivery must not mutate Studio's tables. (The event is
  // still stored above and visible in the UI with its verification state.)
  if (verification === "verified") {
    processWebhookEvent(eventType, rawBody).catch(() => undefined);
  }

  return NextResponse.json({ received: true }, { status: 200 });
}

/**
 * Retry endpoint — re-sends a stored event's payload to STUDIO_FORWARD_URL.
 * Called from the Webhooks UI retry button. Does not involve PayPal at all.
 *
 * Body: { eventId: string }
 */
export async function PUT(req: NextRequest): Promise<NextResponse> {
  let body: { eventId?: string };
  try {
    body = (await req.json()) as { eventId?: string };
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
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

  const result = await forwardToApp(
    forwardUrl,
    buildForwardHeaders(event.headers, {
      "x-studio-retry": "1",
      "x-studio-signature-verification": event.verification ?? "unverified",
    }),
    event.rawBody,
  );
  await addAttempt(body.eventId, result.attempt);

  if (!result.ok && result.status === null) {
    return NextResponse.json(
      { ok: false, attempt: result.attempt },
      { status: 502 },
    );
  }
  return NextResponse.json({ ok: result.ok, attempt: result.attempt });
}
