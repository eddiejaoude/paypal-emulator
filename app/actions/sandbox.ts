"use server";

import {
  getPayPalToken,
  createPayPalOrder,
  capturePayPalOrder,
  createPayPalSubscription,
  simulatePayPalWebhook,
} from "@/lib/paypal-api";
import { getForwardUrl } from "@/lib/env";
import { addEvent, type ReceivedEvent } from "@/lib/webhook-store";
import { eventBus, WEBHOOK_RECEIVED } from "@/lib/event-bus";

// ─── Shared result type ───────────────────────────────────────────────────────

export interface SandboxResult {
  success: boolean;
  endpoint: string;
  method: "GET" | "POST" | "PATCH" | "DELETE";
  requestBody?: unknown;
  responseBody?: unknown;
  statusCode?: number;
  error?: string;
  /** Extra key/value pairs surfaced as highlighted chips in the UI */
  meta?: Record<string, string>;
}

// ─── Orders ───────────────────────────────────────────────────────────────────

export async function sandboxCreateOrder(
  amount: string,
  currency: string,
  intent: "CAPTURE" | "AUTHORIZE",
): Promise<SandboxResult> {
  const requestBody = {
    intent,
    purchase_units: [{ amount: { currency_code: currency, value: amount } }],
  };
  try {
    const token = await getPayPalToken();
    const { raw, orderId, approveUrl } = await createPayPalOrder(
      token,
      amount,
      currency,
      intent,
    );
    return {
      success: true,
      endpoint: "/v2/checkout/orders",
      method: "POST",
      requestBody,
      responseBody: raw,
      statusCode: 201,
      meta: {
        orderId,
        ...(approveUrl ? { approveUrl } : {}),
      },
    };
  } catch (err) {
    return {
      success: false,
      endpoint: "/v2/checkout/orders",
      method: "POST",
      requestBody,
      error: err instanceof Error ? err.message : "Unknown error",
    };
  }
}

export async function sandboxCaptureOrder(
  orderId: string,
): Promise<SandboxResult> {
  const endpoint = `/v2/checkout/orders/${orderId}/capture`;
  try {
    const token = await getPayPalToken();
    const { raw } = await capturePayPalOrder(token, orderId);
    return {
      success: true,
      endpoint,
      method: "POST",
      requestBody: {},
      responseBody: raw,
      statusCode: 201,
    };
  } catch (err) {
    return {
      success: false,
      endpoint,
      method: "POST",
      error: err instanceof Error ? err.message : "Unknown error",
    };
  }
}

// ─── Subscriptions ────────────────────────────────────────────────────────────

export async function sandboxCreateSubscription(
  planId: string,
  email: string,
  givenName: string,
  surname: string,
): Promise<SandboxResult> {
  const requestBody = {
    plan_id: planId,
    subscriber: {
      name: { given_name: givenName, surname },
      email_address: email,
    },
    application_context: {
      return_url: "https://example.com/return",
      cancel_url: "https://example.com/cancel",
    },
  };
  try {
    const token = await getPayPalToken();
    const { raw, subscriptionId, approveUrl } = await createPayPalSubscription(
      token,
      planId,
      email,
      givenName,
      surname,
    );
    return {
      success: true,
      endpoint: "/v2/billing/subscriptions",
      method: "POST",
      requestBody,
      responseBody: raw,
      statusCode: 201,
      meta: {
        subscriptionId,
        ...(approveUrl ? { approveUrl } : {}),
      },
    };
  } catch (err) {
    return {
      success: false,
      endpoint: "/v2/billing/subscriptions",
      method: "POST",
      requestBody,
      error: err instanceof Error ? err.message : "Unknown error",
    };
  }
}

// ─── Webhook simulation ───────────────────────────────────────────────────────

/**
 * A real resource from Studio's data passed to the mock webhook builder.
 * Used to hydrate the mock payload with actual IDs, amounts, and customer info
 * so the developer's handler can do realistic lookups.
 */
export interface SandboxResource {
  id: string;
  type: "order" | "subscription";
  amount?: number;
  currency?: string;
  customer?: string; // order customer email / subscriber email
  planId?: string;
  planName?: string;
  status?: string;
}

/**
 * Build a realistic PayPal-shaped resource payload for the given event type,
 * optionally seeded with a real resource from Studio's data.
 */
function buildMockResource(
  eventType: string,
  resource?: SandboxResource,
): { resourceType: string; payload: Record<string, unknown> } {
  const id = resource?.id ?? `MOCK-CAP-${Date.now()}`;
  const amount = resource?.amount ?? 10;
  const currency = resource?.currency ?? "USD";
  const customer = resource?.customer ?? "buyer@personal.example.com";

  // ── Subscription events ───────────────────────────────────────────────────
  if (eventType.startsWith("BILLING.SUBSCRIPTION.")) {
    const status = eventType.includes("ACTIVATED")
      ? "ACTIVE"
      : eventType.includes("CANCELLED")
        ? "CANCELLED"
        : eventType.includes("SUSPENDED")
          ? "SUSPENDED"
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

  // ── Checkout order approved ───────────────────────────────────────────────
  if (eventType === "CHECKOUT.ORDER.APPROVED") {
    return {
      resourceType: "checkout-order",
      payload: {
        id,
        intent: "CAPTURE",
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

  // ── Sale (legacy v1 API) ──────────────────────────────────────────────────
  if (eventType === "PAYMENT.SALE.COMPLETED") {
    return {
      resourceType: "sale",
      payload: {
        id,
        state: "completed",
        amount: { total: amount.toFixed(2), currency },
        payment_mode: "INSTANT_TRANSFER",
        parent_payment: id,
        links: [
          {
            rel: "self",
            href: `https://api.sandbox.paypal.com/v1/payments/sale/${id}`,
            method: "GET",
          },
        ],
      },
    };
  }

  // ── Default: PAYMENT.CAPTURE.COMPLETED / DENIED / REFUNDED ───────────────
  const isDeclined = eventType.includes("DENIED");
  const isRefunded = eventType.includes("REFUNDED");
  const captureStatus = isDeclined
    ? "DECLINED"
    : isRefunded
      ? "REFUNDED"
      : "COMPLETED";

  return {
    resourceType: "capture",
    payload: {
      id,
      status: captureStatus,
      amount: { value: amount.toFixed(2), currency_code: currency },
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
      links: [
        {
          rel: "self",
          href: `https://api.sandbox.paypal.com/v2/payments/captures/${id}`,
          method: "GET",
        },
      ],
    },
  };
}

/**
 * Uses PayPal's /v1/notifications/simulate-event to deliver a real test event
 * from PayPal's servers to the registered webhook endpoint.
 */
export async function sandboxSimulateWebhook(
  webhookId: string,
  eventType: string,
): Promise<SandboxResult> {
  const requestBody = { webhook_id: webhookId, event_type: eventType };
  try {
    const token = await getPayPalToken();
    const { raw } = await simulatePayPalWebhook(token, webhookId, eventType);
    return {
      success: true,
      endpoint: "/v1/notifications/simulate-event",
      method: "POST",
      requestBody,
      responseBody: raw,
      statusCode: 202,
    };
  } catch (err) {
    return {
      success: false,
      endpoint: "/v1/notifications/simulate-event",
      method: "POST",
      requestBody,
      error: err instanceof Error ? err.message : "Unknown error",
    };
  }
}

/**
 * Fallback when no webhook endpoint is registered: POSTs a realistic mock
 * payload directly to STUDIO_FORWARD_URL so the developer can test their handler.
 *
 * When a `resource` is supplied the payload is seeded with the real resource's
 * ID, amount, currency, and customer email — making it usable in handlers that
 * look up records by ID.
 */
export async function sandboxFireMockWebhook(
  eventType: string,
  resource?: SandboxResource,
): Promise<SandboxResult> {
  const forwardUrl = getForwardUrl();
  if (!forwardUrl) {
    return {
      success: false,
      endpoint: "STUDIO_FORWARD_URL",
      method: "POST",
      error:
        "No STUDIO_FORWARD_URL configured. Add it to your .env to enable direct delivery.",
    };
  }

  const now = new Date().toISOString();
  const eventId = `WH-MOCK-${Date.now()}`;
  const { resourceType, payload } = buildMockResource(eventType, resource);

  const requestBody = {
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

  const transmissionId = `MOCK-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const mockHeaders: Record<string, string> = {
    "content-type": "application/json",
    "paypal-transmission-id": transmissionId,
    "paypal-auth-algo": "SHA256withRSA",
    "paypal-cert-url":
      "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-360caa42",
    "paypal-transmission-time": now,
    "x-studio-mock": "1",
  };

  const start = Date.now();
  let attempt: ReceivedEvent["attempts"][number];

  try {
    const res = await fetch(forwardUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...mockHeaders },
      body: JSON.stringify(requestBody),
      cache: "no-store",
    });

    attempt = {
      timestamp: new Date().toISOString(),
      targetUrl: forwardUrl,
      status: res.status,
      latencyMs: Date.now() - start,
    };

    // Store in Studio's webhook event feed so it's visible alongside real events
    const studioEvent: ReceivedEvent = {
      id: eventId,
      type: eventType,
      receivedAt: now,
      headers: mockHeaders,
      rawBody: JSON.stringify(requestBody),
      forwarded: res.ok,
      attempts: [attempt],
    };
    await addEvent(studioEvent).catch(() => undefined);
    eventBus.emit(WEBHOOK_RECEIVED);

    return {
      success: res.ok,
      endpoint: forwardUrl,
      method: "POST",
      requestBody,
      statusCode: res.status,
      responseBody: {
        message: res.ok
          ? "Delivered to forward URL."
          : `Endpoint returned ${res.status}.`,
      },
      ...(resource && {
        meta: {
          resourceId: resource.id,
          resourceType,
          ...(resource.type === "order" && resource.customer
            ? { customer: resource.customer }
            : {}),
          ...(resource.type === "subscription" && resource.planName
            ? { plan: resource.planName }
            : {}),
        },
      }),
    };
  } catch (err) {
    attempt = {
      timestamp: new Date().toISOString(),
      targetUrl: forwardUrl,
      status: null,
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : "Unknown error",
    };

    // Still store the failed delivery attempt so the developer can see what happened
    const studioEvent: ReceivedEvent = {
      id: eventId,
      type: eventType,
      receivedAt: now,
      headers: mockHeaders,
      rawBody: JSON.stringify(requestBody),
      forwarded: false,
      attempts: [attempt],
    };
    await addEvent(studioEvent).catch(() => undefined);
    eventBus.emit(WEBHOOK_RECEIVED);

    return {
      success: false,
      endpoint: forwardUrl,
      method: "POST",
      requestBody,
      error: err instanceof Error ? err.message : "Unknown error",
    };
  }
}
