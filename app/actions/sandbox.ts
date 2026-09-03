"use server";

import { revalidatePath } from "next/cache";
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
import { getForwardUrl, getApprovalReturnUrls } from "@/lib/env";
import {
  buildWebhookEnvelope,
  deliverWebhookToApp,
  applyLifecycleTransition,
  type EmulatorResource,
} from "@/lib/emulator/events";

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

export async function sandboxCaptureOrder(
  orderId: string,
): Promise<SandboxResult> {
  const endpoint = `/v2/checkout/orders/${orderId}/capture`;
  try {
    const token = await getPayPalToken();
    const { raw } = await capturePayPalOrder(token, orderId);
    // Offline, capture mutates the stored order and fires the webhook, so
    // refresh the dashboard to show the new COMPLETED state.
    revalidatePath("/dashboard", "layout");
    return {
      success: true,
      endpoint,
      method: "POST",
      requestBody: {},
      responseBody: raw,
      statusCode: 201,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    // The API client throws "Capture failed (422): ..." — recover the status
    // so the UI can distinguish a business-validation 422 from other failures.
    const statusMatch = message.match(/\((\d{3})\)/);
    return {
      success: false,
      endpoint,
      method: "POST",
      error: message,
      statusCode: statusMatch ? Number(statusMatch[1]) : undefined,
    };
  }
}

/** Recover an HTTP status from "X failed (nnn): ..." error strings. */
function statusFromError(message: string): number | undefined {
  const match = message.match(/\((\d{3})\)/);
  return match ? Number(match[1]) : undefined;
}

/**
 * Authorize an approved AUTHORIZE-intent order — the funds-reserving half of
 * the authorize → capture/void flow.
 */
export async function sandboxAuthorizeOrder(
  orderId: string,
): Promise<SandboxResult> {
  const endpoint = `/v2/checkout/orders/${orderId}/authorize`;
  try {
    const token = await getPayPalToken();
    const { raw, authorizationId } = await authorizePayPalOrder(token, orderId);
    revalidatePath("/dashboard", "layout");
    return {
      success: true,
      endpoint,
      method: "POST",
      requestBody: {},
      responseBody: raw,
      statusCode: 201,
      meta: authorizationId ? { authorizationId } : undefined,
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

/** Capture a previously-created authorization (moves the reserved funds). */
export async function sandboxCaptureAuthorization(
  authorizationId: string,
): Promise<SandboxResult> {
  const endpoint = `/v2/payments/authorizations/${authorizationId}/capture`;
  try {
    const token = await getPayPalToken();
    const { raw } = await captureAuthorizationById(token, authorizationId);
    revalidatePath("/dashboard", "layout");
    return {
      success: true,
      endpoint,
      method: "POST",
      requestBody: {},
      responseBody: raw,
      statusCode: 201,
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

/** Void an authorization (releases the reserved funds). */
export async function sandboxVoidAuthorization(
  authorizationId: string,
): Promise<SandboxResult> {
  const endpoint = `/v2/payments/authorizations/${authorizationId}/void`;
  try {
    const token = await getPayPalToken();
    const { raw } = await voidAuthorizationById(token, authorizationId);
    revalidatePath("/dashboard", "layout");
    return {
      success: true,
      endpoint,
      method: "POST",
      requestBody: {},
      responseBody: raw,
      statusCode: 204,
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
    revalidatePath("/dashboard", "layout");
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
 * Fire a webhook straight at STUDIO_FORWARD_URL with no tunnel and no account.
 *
 * When a `resource` is supplied the payload is seeded with that record's real
 * ID, amount, currency, and customer email, and Studio's stored data is moved
 * to match the event (a capture completes the order, an activation creates a
 * subscriber). That keeps the developer's lookups consistent with the events
 * they receive.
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

  // Keep stored data consistent with the event before delivering it.
  await applyLifecycleTransition(eventType, resource);

  const envelope = buildWebhookEnvelope(eventType, resource);
  const outcome = await deliverWebhookToApp(forwardUrl, envelope);

  // A lifecycle transition may have changed order/subscriber state.
  revalidatePath("/dashboard", "layout");

  if (outcome.status === null) {
    return {
      success: false,
      endpoint: forwardUrl,
      method: "POST",
      requestBody: envelope,
      error: outcome.error ?? "Delivery failed",
    };
  }

  return {
    success: outcome.ok,
    endpoint: forwardUrl,
    method: "POST",
    requestBody: envelope,
    statusCode: outcome.status,
    // On failure, also set `error` — programmatic callers (the MCP tool's
    // unwrap) surface that field, and without it a 500 from the handler
    // degrades to a generic "Action failed" with the status detail lost.
    ...(outcome.ok ? {} : { error: `Endpoint returned ${outcome.status}.` }),
    responseBody: {
      message: outcome.ok
        ? "Delivered to forward URL."
        : `Endpoint returned ${outcome.status}.`,
    },
    ...(resource && {
      meta: {
        resourceId: resource.id,
        ...(resource.type === "order" && resource.customer
          ? { customer: resource.customer }
          : {}),
        ...(resource.type === "subscription" && resource.planName
          ? { plan: resource.planName }
          : {}),
      },
    }),
  };
}
