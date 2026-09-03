/**
 * Webhook event engine — shared by the offline emulator and the Sandbox page.
 *
 * Responsibilities:
 *   • build PayPal-shaped resource payloads + webhook envelopes
 *   • deliver them to the developer's app (STUDIO_FORWARD_URL)
 *   • apply the matching lifecycle transition to Studio's SQLite store, so the
 *     data the developer sees always agrees with the events they receive
 *
 * Keeping all of this in one place means a capture fired from the Sandbox page
 * and a capture fired by the developer's own SDK against the emulator behave
 * identically.
 */

import {
  addEvent,
  MOCK_DELIVERY_ID_PREFIX,
  type ReceivedEvent,
} from "@/lib/webhook-store";
import { eventBus, WEBHOOK_RECEIVED } from "@/lib/event-bus";
import {
  getOrderById,
  setPaymentStatus,
  getSubscriberById,
  upsertSubscriber,
  updateSubscriberStatus,
  updateSubscriberPlan,
} from "@/lib/sync-store";
import { forwardToApp, buildForwardHeaders } from "@/lib/forward";
import { signWebhookDelivery } from "@/lib/emulator/signature";
import { getForwardUrl } from "@/lib/env";
import { isDocumentedSubscriptionStatus } from "@/lib/subscription-status";
import { WEBHOOK_EVENTS } from "@/types";
import type { Subscriber } from "@/types";

// ─── Resource shape ────────────────────────────────────────────────────────────

/**
 * A real resource pulled from Studio's data, used to hydrate a webhook payload
 * with actual IDs, amounts, and customer info so the developer's handler can do
 * realistic lookups against records it already stored.
 */
export interface EmulatorResource {
  id: string;
  type: "order" | "subscription";
  /**
   * The order's real intent, when the resource IS an Orders v2 order. Absent
   * for reporting transactions — they have none — so payload builders must
   * treat it as optional rather than assuming CAPTURE.
   */
  intent?: "CAPTURE" | "AUTHORIZE";
  /** Dispute fields (CUSTOMER.DISPUTE.* events). */
  disputeId?: string;
  disputeReason?: string;
  disputeStatus?: string;
  disputeStage?: string;
  disputeOutcome?: string;
  amount?: number;
  currency?: string;
  customer?: string; // order customer email / subscriber email
  planId?: string;
  planName?: string;
  status?: string;
  /** Refund amount for CAPTURE.REFUNDED events (partial refunds). */
  refundAmount?: number;
  /** Capture id for PAYMENT.CAPTURE.* events (defaults to captureIdFor(id)). */
  captureId?: string;
}

/**
 * Derive the capture id for an emulator order. Real PayPal capture webhooks
 * carry the CAPTURE id in resource.id — not the order id — so the emulator
 * must do the same or handlers built offline break on real sandbox. Deriving
 * it from the order id (ORD-X → CAP-X) keeps refund-by-capture-id resolvable.
 * Non-emulator ids (real synced transaction ids ARE capture ids) pass through.
 */
export function captureIdFor(orderId: string): string {
  return orderId.startsWith("ORD-") ? `CAP-${orderId.slice(4)}` : orderId;
}

/** Deterministic authorization id (ORD-X → AUTH-X), mirroring captureIdFor. */
export function authorizationIdFor(orderId: string): string {
  return orderId.startsWith("ORD-") ? `AUTH-${orderId.slice(4)}` : orderId;
}

// ─── Payload builders ───────────────────────────────────────────────────────────

/**
 * Build a realistic PayPal-shaped resource payload for the given event type,
 * optionally seeded with a real resource from Studio's data.
 */
export function buildResourcePayload(
  eventType: string,
  resource?: EmulatorResource,
): { resourceType: string; payload: Record<string, unknown> } {
  const id = resource?.id ?? `MOCK-CAP-${Date.now()}`;
  const amount = resource?.amount ?? 10;
  const currency = resource?.currency ?? "USD";
  const customer = resource?.customer ?? "buyer@personal.example.com";

  // ── Subscription events ──────────────────────────────────────────────────
  if (eventType.startsWith("BILLING.SUBSCRIPTION.")) {
    // The event name states the status it reports; a simulated EXPIRED
    // event carrying an ACTIVE subscription teaches a handler the opposite
    // of what it must do. Anything else keeps the status it was given —
    // the emulator never coerces a status it was handed.
    const status = eventType.includes("ACTIVATED")
      ? "ACTIVE"
      : eventType.includes("CANCELLED")
        ? "CANCELLED"
        : eventType.includes("SUSPENDED")
          ? "SUSPENDED"
          : eventType.includes("EXPIRED")
            ? "EXPIRED"
            : (resource?.status ?? "ACTIVE");
    return {
      resourceType: "subscription",
      payload: {
        id,
        plan_id: resource?.planId ?? "MOCK-PLAN",
        status,
        subscriber: {
          email_address: customer,
          name: { given_name: "Test", surname: "Subscriber" },
        },
        billing_info: {
          outstanding_balance: { currency_code: currency, value: "0.00" },
          next_billing_time: new Date(
            Date.now() + 30 * 24 * 60 * 60 * 1000,
          ).toISOString(),
        },
        links: [
          {
            rel: "self",
            href: `https://api.sandbox.paypal.com/v1/billing/subscriptions/${id}`,
            method: "GET",
          },
        ],
      },
    };
  }

  // ── Checkout order approved ──────────────────────────────────────────────
  if (eventType === WEBHOOK_EVENTS.ORDER_APPROVED) {
    return {
      resourceType: "checkout-order",
      payload: {
        id,
        // The picked order's own intent when it has one; CAPTURE is Orders
        // v2's default for a resource simulated from scratch.
        intent: resource?.intent ?? "CAPTURE",
        status: "APPROVED",
        purchase_units: [
          {
            amount: { currency_code: currency, value: amount.toFixed(2) },
            payee: { email_address: "merchant@business.example.com" },
          },
        ],
        payer: {
          email_address: customer,
          name: { given_name: "Test", surname: "Buyer" },
        },
        links: [
          {
            rel: "self",
            href: `https://api.sandbox.paypal.com/v2/checkout/orders/${id}`,
            method: "GET",
          },
          {
            rel: "capture",
            href: `https://api.sandbox.paypal.com/v2/checkout/orders/${id}/capture`,
            method: "POST",
          },
        ],
      },
    };
  }

  // ── Authorization events (intent=AUTHORIZE flow) ─────────────────────────
  // Like captures: resource.id is the AUTHORIZATION id; the order id travels
  // in supplementary_data.related_ids.order_id.
  if (eventType.startsWith("PAYMENT.AUTHORIZATION.")) {
    const authorizationId = authorizationIdFor(id);
    const authStatus = eventType.includes("VOIDED") ? "VOIDED" : "CREATED";
    return {
      resourceType: "authorization",
      payload: {
        id: authorizationId,
        status: authStatus,
        amount: { value: amount.toFixed(2), currency_code: currency },
        ...(authorizationId !== id && {
          supplementary_data: { related_ids: { order_id: id } },
        }),
        expiration_time: new Date(
          Date.now() + 29 * 24 * 60 * 60 * 1000,
        ).toISOString(),
        links: [
          {
            rel: "self",
            href: `https://api.sandbox.paypal.com/v2/payments/authorizations/${authorizationId}`,
            method: "GET",
          },
        ],
      },
    };
  }

  // ── Dispute events (Customer Disputes v1) ────────────────────────────────
  // Faithful shape: the dispute id lives in dispute_id and the disputed
  // capture id in disputed_transactions[].seller_transaction_id. A plain id
  // field is added too so Studio's own event feed can show a resource id.
  if (eventType.startsWith("CUSTOMER.DISPUTE.")) {
    const disputeId = resource?.disputeId ?? `PP-D-MOCK-${Date.now()}`;
    return {
      resourceType: "dispute",
      payload: {
        id: disputeId,
        dispute_id: disputeId,
        reason:
          resource?.disputeReason ?? "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
        status: resource?.disputeStatus ?? "WAITING_FOR_SELLER_RESPONSE",
        dispute_life_cycle_stage: resource?.disputeStage ?? "INQUIRY",
        ...(resource?.disputeOutcome && {
          dispute_outcome: { outcome_code: resource.disputeOutcome },
        }),
        dispute_amount: { value: amount.toFixed(2), currency_code: currency },
        disputed_transactions: [
          {
            seller_transaction_id: captureIdFor(id),
            buyer: { email: customer },
          },
        ],
        links: [
          {
            rel: "self",
            href: `https://api.sandbox.paypal.com/v1/customer/disputes/${disputeId}`,
            method: "GET",
          },
        ],
      },
    };
  }

  // ── Sale (v1 resource) — how subscription payments arrive ─────────────────
  //
  // Real PayPal delivers successful subscription billing as
  // PAYMENT.SALE.COMPLETED with the subscription id in billing_agreement_id.
  // The sale gets its own id — handlers must look up the subscription via
  // billing_agreement_id, exactly like production.
  if (eventType === WEBHOOK_EVENTS.SALE_COMPLETED) {
    const isSubscription = resource?.type === "subscription";
    const saleId = isSubscription ? `SALE-${id.replace(/^I-/, "")}` : id;
    return {
      resourceType: "sale",
      payload: {
        id: saleId,
        state: "completed",
        amount: { total: amount.toFixed(2), currency },
        payment_mode: "INSTANT_TRANSFER",
        ...(isSubscription
          ? { billing_agreement_id: id }
          : { parent_payment: id }),
        links: [
          {
            rel: "self",
            href: `https://api.sandbox.paypal.com/v1/payments/sale/${saleId}`,
            method: "GET",
          },
        ],
      },
    };
  }

  // ── Default: PAYMENT.CAPTURE.COMPLETED / DECLINED / DENIED / REFUNDED ─────
  // A failed capture is DECLINED in Payments v2 and DENIED in v1; either name
  // describes the same capture, whose own status field reads DECLINED.
  const isDeclined =
    eventType.includes("DECLINED") || eventType.includes("DENIED");
  const isRefunded = eventType.includes("REFUNDED");
  const isPending = eventType === WEBHOOK_EVENTS.CAPTURE_PENDING;
  const captureStatus = isDeclined
    ? "DECLINED"
    : isRefunded
      ? "REFUNDED"
      : isPending
        ? "PENDING"
        : "COMPLETED";

  // Faithful to real PayPal: resource.id is the CAPTURE id, and the order id
  // travels in supplementary_data.related_ids.order_id.
  const captureId = resource?.captureId ?? captureIdFor(id);

  // A REFUNDED event's amount is the REFUND's amount (partial refunds are
  // smaller than the capture) — not the original capture amount.
  const payloadAmount =
    isRefunded && resource?.refundAmount != null
      ? resource.refundAmount
      : amount;

  return {
    resourceType: "capture",
    payload: {
      id: captureId,
      status: captureStatus,
      ...(isPending && { status_details: { reason: "ECHECK" } }),
      amount: { value: payloadAmount.toFixed(2), currency_code: currency },
      ...(captureStatus === "COMPLETED" && {
        seller_receivable_breakdown: {
          gross_amount: { value: amount.toFixed(2), currency_code: currency },
          paypal_fee: { value: "0.59", currency_code: currency },
          net_amount: {
            value: Math.max(0, amount - 0.59).toFixed(2),
            currency_code: currency,
          },
        },
      }),
      ...(captureId !== id && {
        supplementary_data: { related_ids: { order_id: id } },
      }),
      links: [
        {
          rel: "self",
          href: `https://api.sandbox.paypal.com/v2/payments/captures/${captureId}`,
          method: "GET",
        },
      ],
    },
  };
}

/**
 * Standard PayPal-style transmission headers for a simulated delivery.
 * The signature is a real (deterministic) HMAC over the exact rawBody —
 * the emulator's verify-webhook-signature endpoint recomputes it, so a
 * handler's verification code, including its rejection path, works offline.
 */
export function buildWebhookHeaders(
  transmissionId: string,
  time: string,
  rawBody: string,
): Record<string, string> {
  return {
    "content-type": "application/json",
    "paypal-transmission-id": transmissionId,
    "paypal-auth-algo": "SHA256withRSA",
    "paypal-cert-url":
      "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-360caa42",
    "paypal-transmission-sig": signWebhookDelivery(
      transmissionId,
      time,
      rawBody,
    ),
    "paypal-transmission-time": time,
    "x-studio-mock": "1",
  };
}

export interface WebhookEnvelope {
  id: string;
  event_version: string;
  create_time: string;
  resource_type: string;
  event_type: string;
  summary: string;
  resource: Record<string, unknown>;
  links: Array<{ href: string; rel: string; method: string }>;
}

/** Build a complete PayPal webhook event envelope ready to POST to the app. */
export function buildWebhookEnvelope(
  eventType: string,
  resource?: EmulatorResource,
): WebhookEnvelope {
  const now = new Date().toISOString();
  const eventId = `${MOCK_DELIVERY_ID_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const { resourceType, payload } = buildResourcePayload(eventType, resource);

  return {
    id: eventId,
    event_version: "1.0",
    create_time: now,
    resource_type: resourceType,
    event_type: eventType,
    summary: `${eventType} — mock event from PayPal Studio`,
    resource: payload,
    links: [
      {
        href: `https://api.sandbox.paypal.com/v1/notifications/webhooks-events/${eventId}`,
        rel: "self",
        method: "GET",
      },
    ],
  };
}

// ─── Lifecycle transitions ──────────────────────────────────────────────────────

/**
 * Mutate Studio's stored data to match the event being fired, so the dashboard
 * and the developer's app stay consistent with the webhook stream.
 *
 * Best-effort: a missing resource (e.g. firing a one-off event with no matching
 * row) is silently ignored rather than throwing.
 */
export async function applyLifecycleTransition(
  eventType: string,
  resource?: EmulatorResource,
): Promise<void> {
  if (!resource?.id) return;

  try {
    // ── Captures move the underlying order's status ──────────────────────────
    if (eventType === WEBHOOK_EVENTS.CAPTURE_COMPLETED) {
      if (await getOrderById(resource.id))
        await setPaymentStatus(resource.id, "COMPLETED");
      return;
    }
    if (
      eventType === WEBHOOK_EVENTS.CAPTURE_DENIED ||
      eventType === WEBHOOK_EVENTS.CAPTURE_DECLINED
    ) {
      if (await getOrderById(resource.id))
        await setPaymentStatus(resource.id, "DECLINED");
      return;
    }
    if (eventType === WEBHOOK_EVENTS.CAPTURE_PENDING) {
      if (await getOrderById(resource.id))
        await setPaymentStatus(resource.id, "PENDING_SETTLEMENT");
      return;
    }
    if (eventType === WEBHOOK_EVENTS.CAPTURE_REFUNDED) {
      // Only flip COMPLETED → REFUNDED. The refund handler already wrote the
      // precise state (PARTIALLY_REFUNDED with a running total) before firing
      // this event — stomping it here would erase partial-refund tracking.
      const row = await getOrderById(resource.id);
      if (row?.status === "COMPLETED") {
        await setPaymentStatus(resource.id, "REFUNDED");
      }
      return;
    }

    // ── Subscription lifecycle ───────────────────────────────────────────────
    if (eventType === WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED) {
      const nextBillingDate = new Date(Date.now() + 30 * 86_400_000)
        .toISOString()
        .slice(0, 10);
      // A known subscriber (e.g. one awaiting approval) keeps its original
      // creation date — activation is a status change, not a new record.
      const existing = await getSubscriberById(resource.id);
      if (existing) {
        await updateSubscriberStatus(resource.id, "ACTIVE", nextBillingDate);
        return;
      }
      const sub: Subscriber = {
        id: resource.id,
        planId: resource.planId ?? "",
        planName: resource.planName ?? "",
        email: resource.customer ?? "",
        status: "ACTIVE",
        nextBillingDate,
        amount: resource.amount ?? 0,
        currency: resource.currency ?? "USD",
        createdAt: new Date().toISOString(),
      };
      await upsertSubscriber(sub);
      return;
    }
    if (eventType === WEBHOOK_EVENTS.SUBSCRIPTION_UPDATED) {
      if (resource.planId) {
        await updateSubscriberPlan(resource.id, {
          planId: resource.planId,
          planName: resource.planName ?? resource.planId,
          amount: resource.amount ?? 0,
          currency: resource.currency ?? "USD",
        });
      }
      return;
    }
    if (eventType === WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED) {
      await updateSubscriberStatus(resource.id, "CANCELLED");
      return;
    }
    if (eventType === WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED) {
      await updateSubscriberStatus(resource.id, "SUSPENDED");
      return;
    }
    // The term ran out: terminal, and no further lifecycle action works on
    // it. Mirrors the webhook route, so a simulated EXPIRED event and a real
    // one leave the same row behind.
    if (eventType === WEBHOOK_EVENTS.SUBSCRIPTION_EXPIRED) {
      await updateSubscriberStatus(resource.id, "EXPIRED");
      return;
    }
    // Mirrors the webhook route: a failed payment alone does not suspend —
    // PayPal retries and emits SUBSCRIPTION.SUSPENDED separately if it gives
    // up. Apply the status the resource itself carries, or leave unchanged.
    if (eventType === WEBHOOK_EVENTS.SUBSCRIPTION_PAYMENT_FAILED) {
      if (isDocumentedSubscriptionStatus(resource.status)) {
        await updateSubscriberStatus(resource.id, resource.status);
      }
      return;
    }
    // A completed subscription payment implies the subscription is active —
    // mirrors the webhook route's handling of real PAYMENT.SALE.COMPLETED.
    if (
      eventType === WEBHOOK_EVENTS.SALE_COMPLETED &&
      resource.type === "subscription"
    ) {
      await updateSubscriberStatus(resource.id, "ACTIVE");
      return;
    }
  } catch {
    // Transition is a convenience — never let it break event delivery.
  }
}

// ─── Delivery ─────────────────────────────────────────────────────────────────

export interface DeliveryOutcome {
  ok: boolean;
  status: number | null;
  latencyMs: number;
  error?: string;
  eventId: string;
  targetUrl: string;
}

/**
 * POST a webhook envelope to the developer's app, record it in Studio's event
 * feed (so it shows alongside real tunnel events), and notify connected tabs.
 */
export async function deliverWebhookToApp(
  forwardUrl: string,
  envelope: WebhookEnvelope,
): Promise<DeliveryOutcome> {
  const now = new Date().toISOString();
  // The signature covers the exact body string that goes over the wire.
  const rawBody = JSON.stringify(envelope);
  const headers = buildWebhookHeaders(envelope.id, now, rawBody);

  // Shared client and shared header builder: same 5s ceiling as the tunnel
  // proxy — a hung handler must never stall the caller (the Sandbox action,
  // or an emulator API response) — and the same Studio markers, so a handler
  // can branch on x-studio-forwarded / x-studio-signature-verification
  // identically whichever of the three paths delivered the event.
  // buildForwardHeaders passes only content-type and the paypal-* headers
  // through, so the emulator's own marker is re-stated here.
  const result = await forwardToApp(
    forwardUrl,
    buildForwardHeaders(headers, {
      "x-studio-signature-verification": "studio-signed",
      "x-studio-mock": "1",
    }),
    rawBody,
  );

  const studioEvent: ReceivedEvent = {
    id: envelope.id,
    type: envelope.event_type,
    receivedAt: now,
    headers,
    rawBody,
    forwarded: result.ok,
    attempts: [result.attempt],
    // Studio built and signed this delivery with its own offline key, and
    // it never left the machine — the forward policy allows it (a local,
    // Studio-signed delivery). See lib/webhook-policy.ts.
    verification: "studio-signed",
    origin: "local",
    // The action that fired this event applied the matching transition to
    // Studio's tables before delivering it.
    processed: true,
  };
  await addEvent(studioEvent).catch(() => undefined);
  eventBus.emit(WEBHOOK_RECEIVED);

  return {
    ok: result.ok,
    status: result.status,
    latencyMs: result.attempt.latencyMs,
    error: result.attempt.error,
    eventId: envelope.id,
    targetUrl: forwardUrl,
  };
}

/**
 * Fire a webhook envelope: deliver to STUDIO_FORWARD_URL when one is
 * configured, otherwise just record it in Studio's event feed (status
 * PENDING — "received but not forwarded"). The feed is the record of what
 * happened; delivery is best-effort on top.
 */
export async function emitWebhook(
  eventType: string,
  resource?: EmulatorResource,
): Promise<DeliveryOutcome | null> {
  const envelope = buildWebhookEnvelope(eventType, resource);
  const forwardUrl = getForwardUrl();

  if (forwardUrl) {
    return deliverWebhookToApp(forwardUrl, envelope);
  }

  const now = new Date().toISOString();
  const rawBody = JSON.stringify(envelope);
  const studioEvent: ReceivedEvent = {
    id: envelope.id,
    type: envelope.event_type,
    receivedAt: now,
    headers: buildWebhookHeaders(envelope.id, now, rawBody),
    rawBody,
    forwarded: false,
    attempts: [],
    verification: "studio-signed",
    origin: "local",
    processed: true,
  };
  await addEvent(studioEvent).catch(() => undefined);
  eventBus.emit(WEBHOOK_RECEIVED);
  return null;
}
