"use server";

import { getForwardUrl, getApprovalReturnUrls } from "@/lib/env";
import { type ActionResult, refreshDashboard } from "@/app/actions/result";
import {
  getPayPalToken,
  createPayPalOrder,
  capturePayPalOrder,
  authorizePayPalOrder,
  captureAuthorizationById,
  voidAuthorizationById,
  createPayPalSubscription,
  simulatePayPalWebhook,
  simulateEventBody,
} from "@/lib/paypal-api";
import {
  buildWebhookEnvelope,
  deliverWebhookBatch,
  applyLifecycleTransition,
  type EmulatorResource,
} from "@/lib/emulator/events";
import { MAX_DELIVERY_DELAY_SECONDS, type DeliveryMode } from "@/lib/forward";

// ─── Shared result type ───────────────────────────────────────────────────────

export type SandboxResult = ActionResult<{
  endpoint: string;
  method: "GET" | "POST" | "PATCH" | "DELETE";
  requestBody?: unknown;
  responseBody?: unknown;
  statusCode?: number;
  /** Extra key/value pairs surfaced as highlighted chips in the UI */
  meta?: Record<string, string>;
}>;

/**
 * A real resource from Studio's data used to hydrate a webhook payload with
 * actual IDs, amounts, and customer info so the developer's handler can look up
 * records it already stored. Shared with the offline emulator.
 */
export type SandboxResource = EmulatorResource;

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

/** Recover an HTTP status from "X failed (nnn): ..." error strings. */
function statusFromError(message: string): number | undefined {
  const match = message.match(/\((\d{3})\)/);
  return match ? Number(match[1]) : undefined;
}

/**
 * The four order / authorization mutations differ only in endpoint, success
 * status, and which API-client call they make (authorize also returns an id).
 * Offline each one mutates the stored order and fires its webhook, so a
 * success refreshes the dashboard; a failure recovers the HTTP status from the
 * error string ("Capture failed (422): …") so the UI can tell a
 * business-validation 422 apart from other failures.
 */
async function sandboxOrderMutation(
  endpoint: string,
  statusCode: number,
  call: (
    token: string,
  ) => Promise<{ raw: unknown; authorizationId?: string | null }>,
): Promise<SandboxResult> {
  try {
    const token = await getPayPalToken();
    const { raw, authorizationId } = await call(token);
    refreshDashboard();
    return {
      success: true,
      endpoint,
      method: "POST",
      requestBody: {},
      responseBody: raw,
      statusCode,
      ...(authorizationId ? { meta: { authorizationId } } : {}),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return {
      success: false,
      endpoint,
      method: "POST",
      error: message,
      statusCode: statusFromError(message),
    };
  }
}

export async function sandboxCaptureOrder(
  orderId: string,
): Promise<SandboxResult> {
  return sandboxOrderMutation(
    `/v2/checkout/orders/${orderId}/capture`,
    201,
    (token) => capturePayPalOrder(token, orderId),
  );
}

/**
 * Authorize an approved AUTHORIZE-intent order — the funds-reserving half of
 * the authorize → capture/void flow.
 */
export async function sandboxAuthorizeOrder(
  orderId: string,
): Promise<SandboxResult> {
  return sandboxOrderMutation(
    `/v2/checkout/orders/${orderId}/authorize`,
    201,
    (token) => authorizePayPalOrder(token, orderId),
  );
}

/** Capture a previously-created authorization (moves the reserved funds). */
export async function sandboxCaptureAuthorization(
  authorizationId: string,
): Promise<SandboxResult> {
  return sandboxOrderMutation(
    `/v2/payments/authorizations/${authorizationId}/capture`,
    201,
    (token) => captureAuthorizationById(token, authorizationId),
  );
}

/** Void an authorization (releases the reserved funds). */
export async function sandboxVoidAuthorization(
  authorizationId: string,
): Promise<SandboxResult> {
  return sandboxOrderMutation(
    `/v2/payments/authorizations/${authorizationId}/void`,
    204,
    (token) => voidAuthorizationById(token, authorizationId),
  );
}

// ─── Subscriptions ────────────────────────────────────────────────────────────

export async function sandboxCreateSubscription(
  planId: string,
  email: string,
  givenName: string,
  surname: string,
): Promise<SandboxResult> {
  // The displayed request body must be the request that goes out, so the
  // application_context comes from the same builder the client uses.
  const { returnUrl, cancelUrl } = getApprovalReturnUrls();
  const requestBody = {
    plan_id: planId,
    subscriber: {
      name: { given_name: givenName, surname },
      email_address: email,
    },
    application_context: {
      return_url: returnUrl,
      cancel_url: cancelUrl,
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
    refreshDashboard();
    return {
      success: true,
      endpoint: "/v1/billing/subscriptions",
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
      endpoint: "/v1/billing/subscriptions",
      method: "POST",
      requestBody,
      error: err instanceof Error ? err.message : "Unknown error",
    };
  }
}

// ─── Webhook simulation ───────────────────────────────────────────────────────

/**
 * Uses PayPal's /v1/notifications/simulate-event to deliver a real test event
 * from PayPal's servers to the registered webhook endpoint. Online mode only.
 */
export async function sandboxSimulateWebhook(
  webhookId: string,
  eventType: string,
): Promise<SandboxResult> {
  const requestBody = simulateEventBody(webhookId, eventType);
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
 * How the caller wants the event(s) delivered. Absent means once, in order,
 * immediately — the behaviour every existing caller gets.
 */
export interface MockDelivery {
  mode: DeliveryMode;
  /** `out-of-order` needs a second event to be out of order WITH. */
  secondEventType?: string;
  /** `delayed` holds the delivery back this long. */
  delaySeconds?: number;
}

/** The events a delivery covers, in the order they HAPPENED. */
function eventSequence(
  eventType: string,
  delivery: MockDelivery | undefined,
): string[] {
  if (delivery?.mode !== "out-of-order") return [eventType];
  return [eventType, delivery.secondEventType ?? eventType];
}

/**
 * Fire a webhook straight at STUDIO_FORWARD_URL with no tunnel and no account.
 *
 * When a `resource` is supplied the payload is seeded with that record's real
 * ID, amount, currency, and customer email, and Studio's stored data is moved
 * to match the event (a capture completes the order, an activation creates a
 * subscriber). That keeps the developer's lookups consistent with the events
 * they receive.
 *
 * `delivery` makes it arrive the way PayPal sometimes does — twice, in the
 * wrong order, or late (lib/forward.ts). The lifecycle transitions are
 * ALWAYS applied in the order the events happened; only the delivery is
 * disordered, which is precisely the bug an ordered emulator hides.
 */
export async function sandboxFireMockWebhook(
  eventType: string,
  resource?: SandboxResource,
  delivery?: MockDelivery,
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

  const sequence = eventSequence(eventType, delivery);
  const envelopes = [];
  for (const type of sequence) {
    // Keep stored data consistent with the event before delivering it.
    await applyLifecycleTransition(type, resource);
    envelopes.push(buildWebhookEnvelope(type, resource));
  }

  const mode = delivery?.mode ?? "normal";
  const requestBody = envelopes.length === 1 ? envelopes[0] : envelopes;

  // A delayed delivery is the one mode that must not be awaited: the whole
  // point is that the developer's app carries on without it, and a Server
  // Action that sat there for a minute would model the opposite.
  if (mode === "delayed") {
    const seconds = Math.min(
      MAX_DELIVERY_DELAY_SECONDS,
      Math.max(1, Math.round(delivery?.delaySeconds ?? 5)),
    );
    void deliverWebhookBatch(forwardUrl, envelopes, {
      mode,
      delaySeconds: seconds,
    }).catch(() => undefined);
    refreshDashboard();
    return {
      success: true,
      endpoint: forwardUrl,
      method: "POST",
      requestBody,
      responseBody: {
        message: `Queued — delivering in ${seconds}s. Studio's stored data already moved.`,
      },
      meta: { delivery: `delayed ${seconds}s`, ...resourceMeta(resource) },
    };
  }

  const outcomes = await deliverWebhookBatch(forwardUrl, envelopes, { mode });

  // A lifecycle transition may have changed order/subscriber state.
  refreshDashboard();

  const failed = outcomes.find((outcome) => outcome.status === null);
  if (failed) {
    return {
      success: false,
      endpoint: forwardUrl,
      method: "POST",
      requestBody,
      error: failed.error ?? "Delivery failed",
    };
  }

  const last = outcomes[outcomes.length - 1];
  const ok = outcomes.every((outcome) => outcome.ok);
  const rejected = outcomes.find((outcome) => !outcome.ok);

  return {
    success: ok,
    endpoint: forwardUrl,
    method: "POST",
    requestBody,
    statusCode: last?.status ?? undefined,
    // On failure, also set `error` — programmatic callers (the MCP tool's
    // unwrap) surface that field, and without it a 500 from the handler
    // degrades to a generic "Action failed" with the status detail lost.
    ...(ok ? {} : { error: `Endpoint returned ${rejected?.status}.` }),
    responseBody: {
      message: ok
        ? deliveredMessage(mode, outcomes.length)
        : `Endpoint returned ${rejected?.status}.`,
    },
    meta: {
      ...(mode === "normal" ? {} : { delivery: mode }),
      ...(outcomes.length > 1 || mode === "duplicate"
        ? {
            deliveryOrder: outcomes
              .map((outcome) => outcome.eventId)
              .join(" → "),
          }
        : {}),
      ...resourceMeta(resource),
    },
  };
}

/** What the response console says about a delivery that succeeded. */
function deliveredMessage(mode: DeliveryMode, count: number): string {
  if (mode === "duplicate") {
    return `Delivered to forward URL ${count} times — same event id, so a handler without de-duplication will process it twice.`;
  }
  if (mode === "out-of-order") {
    return `Delivered ${count} events to forward URL in REVERSE order — the later event arrived first.`;
  }
  return "Delivered to forward URL.";
}

/** The resource chips the response console highlights, when there is one. */
function resourceMeta(
  resource: SandboxResource | undefined,
): Record<string, string> {
  if (!resource) return {};
  return {
    resourceId: resource.id,
    ...(resource.type === "order" && resource.customer
      ? { customer: resource.customer }
      : {}),
    ...(resource.type === "subscription" && resource.planName
      ? { plan: resource.planName }
      : {}),
  };
}
