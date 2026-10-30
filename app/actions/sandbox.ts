"use server";

/**
 * Test Lab Server Actions: real sandbox orders, authorizations and
 * subscriptions minted with the stored credentials, plus simulated and mock
 * webhooks. Every one goes through `assertLocalRequest`, so a tunnelled or
 * cross-origin caller is refused here rather than left to proxy.ts alone
 * (#525).
 */

import { getForwardUrl, getApprovalReturnUrls } from "@/lib/env";
import {
  NO_FORWARD_TARGET_ENDPOINT,
  SET_FORWARD_TARGET_NEXT_STEP,
} from "@/lib/mode-copy";
import {
  type ActionResult,
  assertLocalRequest,
  refreshDashboard,
  thrownMessage,
  refuseInSnapshot,
} from "@/app/actions/result";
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
  deliverFaultCase,
  deliverWebhookBatch,
  applyLifecycleTransition,
  resourcePrice,
  type DeliveryOutcome,
  type EmulatorResource,
} from "@/lib/emulator/events";
import { getSubscriberById } from "@/lib/sync-store";
import { MAX_DELIVERY_DELAY_SECONDS, type DeliveryMode } from "@/lib/forward";
import { DELIVERY_MODES } from "@/lib/mock-fire";
import { FAULT_CASES, isFaultCase, type FaultCase } from "@/lib/webhook-policy";
import {
  isEmail,
  isPayPalId,
  isTrackedEventType,
  MAX_NAME,
  parseMoney,
  parseText,
} from "@/lib/action-input";
import { isCurrencyCode } from "@/lib/money";
import { PayPalApiError } from "@/lib/paypal-http";
import { errorIdentifiers } from "@/lib/paypal-errors";

// ─── Shared result type ───────────────────────────────────────────────────────

export type SandboxResult = ActionResult<{
  endpoint: string;
  method: "GET" | "POST" | "PATCH" | "DELETE";
  requestBody?: unknown;
  responseBody?: unknown;
  statusCode?: number;
  /**
   * The identifiers PayPal's error body named (`details[].issue`, then
   * `name`), for a panel that answers one refusal specifically: a 422 is
   * ORDER_NOT_APPROVED or INSTRUMENT_DECLINED, and only the first means the
   * buyer still has to approve.
   */
  issues?: readonly string[];
  /**
   * Extra key/value pairs surfaced as highlighted chips in the UI. The
   * response console decides per target what to chip: on the emulator it
   * drops `approveUrl`, because the panel's in-place approve control is the
   * route there (#1091).
   */
  meta?: Record<string, string>;
  /**
   * The delivery a normal-mode fire made, for a surface that reports it as
   * a result rather than as console chips (Connect's "Fire at my handler",
   * #1248): the stored event id the Webhooks drawer opens, the handler's
   * status (null when nothing answered), how long it took, where it went,
   * and what the handler answered (#1220). Set on the delivered, rejected
   * and unanswered paths; absent on every refusal, because nothing was sent.
   */
  delivery?: FiredDelivery;
  /**
   * A mock webhook fire's event ids, one per POST in the order they went
   * out (a duplicate repeats its id), or the ids queued for a `delayed`
   * delivery. Typed for a caller that reads them (the fire control route,
   * #1263), where `meta.deliveryOrder` is the console's chip text.
   */
  eventIds?: readonly string[];
}>;

/** What {@link SandboxResult.delivery} reports, derived from the outcome. */
export type FiredDelivery = Pick<
  DeliveryOutcome,
  "eventId" | "status" | "latencyMs" | "targetUrl" | "response"
>;

/**
 * A real resource from PayPal Emulator's data used to hydrate a webhook payload with
 * actual IDs, amounts, and customer info so the developer's handler can look up
 * records it already stored. Shared with the offline emulator.
 */
export type SandboxResource = EmulatorResource;

/**
 * A refusal in the shape the response console renders — the panel prints
 * `error` and nothing else needs to be true for it. Every argument these
 * actions refuse is refused HERE, before a token is minted, so a rejected
 * call costs no round trip and reaches no PayPal client.
 *
 * The endpoint is named as its TEMPLATE (`/v2/checkout/orders/{id}/capture`)
 * because the value that failed the check is exactly the value that must not
 * be pasted into a path.
 */
function refuse(
  endpoint: string,
  error: string,
  method: SandboxResult["method"] = "POST",
): SandboxResult {
  return { success: false, endpoint, method, error };
}

/** What the developer is told when an id could not be one. */
const ID_REFUSAL =
  "That is not a PayPal id: ids are letters, digits, hyphens and " +
  "underscores. Paste the id from the create response.";

/** What they are told when the event type is not one PayPal Emulator can fire. */
const EVENT_TYPE_REFUSAL =
  "Unknown event type. Pick one of the event types PayPal Emulator tracks.";

/**
 * What they are told when a payment event is asked of a subscription whose
 * price nothing stated (#881).
 */
const UNPRICED_SUBSCRIPTION_REFUSAL =
  "PayPal Emulator does not know this subscription's price, so it cannot build a payment event for it. Pick a subscription with a price, or fire one of its BILLING.SUBSCRIPTION events.";

/** Names the surface in `assertLocalRequest`'s refusal. */
const SURFACE = "Test Lab";

// ─── Orders ───────────────────────────────────────────────────────────────────

export async function sandboxCreateOrder(
  amount: string,
  currency: string,
  intent: "CAPTURE" | "AUTHORIZE",
): Promise<SandboxResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Creating a sandbox order");
  if (frozen) return refuse("/v2/checkout/orders", frozen.error);
  const endpoint = "/v2/checkout/orders";
  // Parsed, not forwarded: `amount` arrives from a public POST of its own, and
  // this body goes to Orders v2 at PayPal — an unvalidated value would create
  // a real sandbox order instead of being refused here.
  const value = parseMoney(amount);
  if (value === null) {
    return refuse(
      endpoint,
      "Enter an amount greater than zero with at most two decimal places, e.g. 10.00.",
    );
  }
  if (!isCurrencyCode(currency)) {
    return refuse(
      endpoint,
      "Enter a three-letter ISO-4217 currency code, e.g. USD.",
    );
  }
  if (intent !== "CAPTURE" && intent !== "AUTHORIZE") {
    return refuse(endpoint, "Intent must be CAPTURE or AUTHORIZE.");
  }

  const requestBody = {
    intent,
    purchase_units: [{ amount: { currency_code: currency, value } }],
  };
  try {
    const token = await getPayPalToken();
    const { raw, orderId, approveUrl } = await createPayPalOrder(
      token,
      value,
      currency,
      intent,
    );
    return {
      success: true,
      endpoint,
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
      endpoint,
      method: "POST",
      requestBody,
      error: thrownMessage("create that order", err),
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
 * status, the surface phrase a failure names, and which API-client call they
 * make (authorize also returns an id). Offline each one mutates the stored
 * order and fires its webhook, so a success refreshes the dashboard; a
 * failure recovers the HTTP status from the error string ("Capture failed
 * (422): …") so the UI can tell a business-validation 422 apart from other
 * failures.
 *
 * `surface` is passed rather than derived from `endpoint`: the sentence a
 * messageless throw produces is read by a developer, and "/v2/checkout/
 * orders/{id}/capture" is not what they pressed (#431).
 */
async function sandboxOrderMutation(
  endpoint: string,
  statusCode: number,
  surface: string,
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
    const message = thrownMessage(surface, err);
    return {
      success: false,
      endpoint,
      method: "POST",
      error: message,
      statusCode: statusFromError(message),
      ...(err instanceof PayPalApiError
        ? { issues: errorIdentifiers(err.rawBody()) }
        : {}),
    };
  }
}

export async function sandboxCaptureOrder(
  orderId: string,
): Promise<SandboxResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Capturing a sandbox order");
  if (frozen) return refuse("/v2/checkout/orders/{id}/capture", frozen.error);
  if (!isPayPalId(orderId)) {
    return refuse("/v2/checkout/orders/{id}/capture", ID_REFUSAL);
  }
  return sandboxOrderMutation(
    `/v2/checkout/orders/${orderId}/capture`,
    201,
    "capture that order",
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
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Authorizing a sandbox order");
  if (frozen) return refuse("/v2/checkout/orders/{id}/authorize", frozen.error);
  if (!isPayPalId(orderId)) {
    return refuse("/v2/checkout/orders/{id}/authorize", ID_REFUSAL);
  }
  return sandboxOrderMutation(
    `/v2/checkout/orders/${orderId}/authorize`,
    201,
    "authorize that order",
    (token) => authorizePayPalOrder(token, orderId),
  );
}

/** Capture a previously-created authorization (moves the reserved funds). */
export async function sandboxCaptureAuthorization(
  authorizationId: string,
): Promise<SandboxResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Capturing an authorization");
  if (frozen) {
    return refuse("/v2/payments/authorizations/{id}/capture", frozen.error);
  }
  if (!isPayPalId(authorizationId)) {
    return refuse("/v2/payments/authorizations/{id}/capture", ID_REFUSAL);
  }
  return sandboxOrderMutation(
    `/v2/payments/authorizations/${authorizationId}/capture`,
    201,
    "capture that authorization",
    (token) => captureAuthorizationById(token, authorizationId),
  );
}

/** Void an authorization (releases the reserved funds). */
export async function sandboxVoidAuthorization(
  authorizationId: string,
): Promise<SandboxResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Voiding an authorization");
  if (frozen) {
    return refuse("/v2/payments/authorizations/{id}/void", frozen.error);
  }
  if (!isPayPalId(authorizationId)) {
    return refuse("/v2/payments/authorizations/{id}/void", ID_REFUSAL);
  }
  return sandboxOrderMutation(
    `/v2/payments/authorizations/${authorizationId}/void`,
    204,
    "void that authorization",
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
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Creating a sandbox subscription");
  if (frozen) return refuse("/v1/billing/subscriptions", frozen.error);
  const endpoint = "/v1/billing/subscriptions";
  if (!isPayPalId(planId)) {
    return refuse(endpoint, `Pick a billing plan. ${ID_REFUSAL}`);
  }
  if (!isEmail(email)) {
    return refuse(endpoint, "Enter the subscriber's email address.");
  }
  const given = parseText(givenName, MAX_NAME);
  const family = parseText(surname, MAX_NAME);
  if (given === null || family === null) {
    return refuse(
      endpoint,
      `Enter the subscriber's first and last name (at most ${MAX_NAME} characters each).`,
    );
  }

  // The displayed request body must be the request that goes out, so the
  // application_context comes from the same builder the client uses.
  const { returnUrl, cancelUrl } = getApprovalReturnUrls();
  const requestBody = {
    plan_id: planId,
    subscriber: {
      name: { given_name: given, surname: family },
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
      given,
      family,
    );
    refreshDashboard();
    return {
      success: true,
      endpoint,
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
      endpoint,
      method: "POST",
      requestBody,
      error: thrownMessage("create that subscription", err),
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
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Simulating a webhook");
  if (frozen) return refuse("/v1/notifications/simulate-event", frozen.error);
  const endpoint = "/v1/notifications/simulate-event";
  if (!isPayPalId(webhookId)) {
    return refuse(endpoint, `Pick a registered endpoint. ${ID_REFUSAL}`);
  }
  if (!isTrackedEventType(eventType)) {
    return refuse(endpoint, EVENT_TYPE_REFUSAL);
  }

  const requestBody = simulateEventBody(webhookId, eventType);
  try {
    const token = await getPayPalToken();
    const { raw } = await simulatePayPalWebhook(token, webhookId, eventType);
    return {
      success: true,
      endpoint,
      method: "POST",
      requestBody,
      responseBody: raw,
      statusCode: 202,
    };
  } catch (err) {
    return {
      success: false,
      endpoint,
      method: "POST",
      requestBody,
      error: thrownMessage("ask PayPal to simulate that event", err),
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
  /**
   * `receiver-timeout` waits this long for an answer before giving up, at
   * most FORWARD_TIMEOUT_MS (lib/forward.ts clamps it).
   */
  timeoutSeconds?: number;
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
 * Fire a webhook straight at the forward target with no tunnel and no account.
 *
 * When a `resource` is supplied the payload is seeded with that record's real
 * ID, amount, currency, and customer email, and PayPal Emulator's stored data is moved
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
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Firing a mock webhook");
  if (frozen) return refuse(getForwardUrl(), frozen.error);
  const forwardUrl = getForwardUrl();
  if (!forwardUrl) {
    return {
      success: false,
      endpoint: NO_FORWARD_TARGET_ENDPOINT,
      method: "POST",
      error: `No forward target is set, so PayPal Emulator has nowhere to deliver this event. ${SET_FORWARD_TARGET_NEXT_STEP}`,
    };
  }

  // Both event types are checked against the catalogue the pickers offer
  // (SIMULATABLE_EVENTS is TRACKED_EVENTS filtered), so a fabricated payload
  // can only ever carry a type a handler could really receive — and only the
  // delivery modes lib/forward.ts implements can be asked for.
  if (!isTrackedEventType(eventType)) {
    return refuse(forwardUrl, EVENT_TYPE_REFUSAL);
  }
  if (delivery != null && DELIVERY_MODES[delivery.mode] !== true) {
    return refuse(forwardUrl, "Unknown delivery mode.");
  }
  if (
    delivery?.mode === "out-of-order" &&
    delivery.secondEventType !== undefined &&
    !isTrackedEventType(delivery.secondEventType)
  ) {
    return refuse(forwardUrl, `Second event: ${EVENT_TYPE_REFUSAL}`);
  }
  // A subscription with no stated price (#881) has no amount for a payment
  // event to carry, and the payload builder's stand-in amount would be a
  // charge PayPal never made against it. The stored row decides, not the
  // caller's object: this is a Server Action, so an amount sent for a row
  // PayPal Emulator stores unpriced must not mint a charge. A subscription PayPal Emulator does
  // not store is judged by what the caller states, both halves of it. Its
  // BILLING.SUBSCRIPTION.* events state no price, so those still fire.
  if (
    resource?.type === "subscription" &&
    eventSequence(eventType, delivery).some(
      (type) => !type.startsWith("BILLING.SUBSCRIPTION."),
    )
  ) {
    const stored = await getSubscriberById(resource.id);
    if (!(stored ? stored.price : resourcePrice(resource))) {
      return refuse(forwardUrl, UNPRICED_SUBSCRIPTION_REFUSAL);
    }
  }

  if (delivery && isFaultCase(delivery.mode)) {
    return fireFaultCase(
      forwardUrl,
      eventType,
      resource,
      delivery.mode,
      delivery.timeoutSeconds,
    );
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
      eventIds: envelopes.map((envelope) => envelope.id),
      responseBody: {
        message: `Queued: delivering in ${seconds}s. PayPal Emulator's stored data already moved.`,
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
      eventIds: outcomes.map((outcome) => outcome.eventId),
      error: unansweredError(failed.error),
      // Stored even though nobody answered, so the drawer still opens it.
      ...(mode === "normal" ? { delivery: firedDelivery(failed) } : {}),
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
    eventIds: outcomes.map((outcome) => outcome.eventId),
    statusCode: last?.status ?? undefined,
    // On failure, also set `error` — programmatic callers (the MCP tool's
    // unwrap) surface that field, and without it a 500 from the handler
    // degrades to unwrap's own no-reason sentence, with the status detail
    // lost.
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
    ...(mode === "normal" && last ? { delivery: firedDelivery(last) } : {}),
  };
}

/**
 * The one delivery a normal-mode fire made, as {@link SandboxResult.delivery}
 * reports it. The other modes deliver several times, which a single
 * `delivery` would misreport, so they keep the console's `deliveryOrder`.
 */
function firedDelivery(outcome: DeliveryOutcome): FiredDelivery {
  return {
    eventId: outcome.eventId,
    status: outcome.status,
    latencyMs: outcome.latencyMs,
    targetUrl: outcome.targetUrl,
    ...(outcome.response ? { response: outcome.response } : {}),
  };
}

/** What the response console says about a delivery that succeeded. */
function deliveredMessage(mode: DeliveryMode, count: number): string {
  if (mode === "duplicate") {
    return `Delivered to forward URL ${count} times: same event id, so a handler without de-duplication will process it twice.`;
  }
  if (mode === "out-of-order") {
    return `Delivered ${count} events to forward URL in REVERSE order: the later event arrived first.`;
  }
  return "Delivered to forward URL.";
}

/**
 * The refusal for a delivery the developer's app did not answer at all.
 *
 * `status === null` is no response at all, so the next step is the target
 * rather than PayPal Emulator, and PayPal Emulator's sentence LEADS rather than standing behind
 * a `||`. lib/forward.ts does not phrase this failure usefully: it hands
 * undici's "fetch failed" through (lib/paypal-http.ts is where that surfaces
 * for the API client) or "Network error" for a non-Error value, and either
 * of those would have won a `||` and buried the only actionable half (#495
 * review, 4046468042). The transport's own words are kept AFTER it rather
 * than dropped, because one of them is worth reading: the timeout, which
 * lib/forward.ts writes as `Request timed out after ${timeoutMs / 1000}s`.
 * Named as the interpolation and not as a number, because a comment that
 * quotes the value drifts the moment the deadline changes, and one that
 * quoted the wrong value was this branch's round 2 finding (#495 review,
 * 4046799906).
 */
function unansweredError(transportError: string | undefined): string {
  return (
    "Your app did not answer that delivery. Check that it is running " +
    "at your forward target, then send again." +
    (transportError ? ` The transport reported: ${transportError}.` : "")
  );
}

/**
 * One PayPal Emulator-generated fault case (#359): deliver it, then say what the
 * developer's app did with it in the terms of what the case tests.
 *
 * PayPal Emulator's data moves only for a case that models an event PayPal really
 * sent (dropped, timed out, stale). A tampered or forged payload is not a
 * state change, and PayPal Emulator never applies one, so its transition is skipped.
 *
 * For the two forged cases a REFUSAL is the passing result, so `success`
 * reports whether the handler refused: an app that accepts a payload whose
 * signature does not verify has the bug these cases exist to find.
 */
async function fireFaultCase(
  forwardUrl: string,
  eventType: string,
  resource: SandboxResource | undefined,
  fault: FaultCase,
  timeoutSeconds: number | undefined,
): Promise<SandboxResult> {
  const { label, testsRefusal } = FAULT_CASES[fault];
  if (!testsRefusal) await applyLifecycleTransition(eventType, resource);
  const envelope = buildWebhookEnvelope(eventType, resource);
  const outcome = await deliverFaultCase(forwardUrl, envelope, fault, {
    timeoutSeconds,
  });
  refreshDashboard();

  const heading = `PayPal Emulator-generated test: ${label}.`;
  const base = {
    endpoint: forwardUrl,
    method: "POST" as const,
    // What the handler was given, tampering included.
    requestBody: JSON.parse(outcome.wireBody) as unknown,
    // The id it was stored under, even when the case tampered with the body.
    eventIds: [outcome.eventId],
    ...(outcome.status === null ? {} : { statusCode: outcome.status }),
    meta: {
      delivery: fault,
      traffic: "PayPal Emulator-generated test",
      eventId: outcome.eventId,
      ...resourceMeta(resource),
    },
  };

  if (!outcome.attempted) {
    return {
      ...base,
      success: true,
      responseBody: {
        message:
          `${heading} The event is in the Webhooks feed, and no HTTP ` +
          "delivery was attempted. PayPal Emulator's stored data already moved, so " +
          "your app has to notice the missing event and read the resource " +
          "to recover.",
      },
    };
  }

  if (outcome.timedOut) {
    return {
      ...base,
      success: true,
      responseBody: {
        message:
          `${heading} Your app did not answer within ` +
          `${outcome.timeoutSeconds}s, so PayPal Emulator stopped waiting and ` +
          "recorded the delivery as failed. PayPal delivers an event it got " +
          "no answer to again, with the same id: Retry forward, in the " +
          "event's drawer on the Webhooks page, does that here.",
      },
    };
  }

  if (outcome.status === null) {
    return { ...base, success: false, error: unansweredError(outcome.error) };
  }

  if (fault === "receiver-timeout") {
    return {
      ...base,
      success: true,
      responseBody: {
        message:
          `${heading} Your app answered ${outcome.status} in ` +
          `${outcome.latencyMs}ms, inside the ${outcome.timeoutSeconds}s ` +
          "deadline, so no timeout happened. Make the handler take longer " +
          "than the deadline to exercise its timeout path.",
      },
    };
  }

  if (fault === "stale-timestamp") {
    return {
      ...base,
      success: true,
      responseBody: {
        message: outcome.ok
          ? `${heading} Your app accepted it (${outcome.status}). The ` +
            "signature is valid and only the transmission time is an hour " +
            "old, so only a handler that checks PAYPAL-TRANSMISSION-TIME " +
            "refuses it."
          : `${heading} Your app refused it (${outcome.status}): the ` +
            "signature is valid, and the transmission time is an hour old.",
      },
    };
  }

  // tampered-body and invalid-signature: refusing is the pass.
  const why =
    fault === "tampered-body"
      ? "its body no longer matches its signature"
      : "its signature was not made by the signing certificate";
  if (outcome.ok) {
    const error =
      `${heading} Your app accepted a delivery whose signature does not ` +
      `verify (${outcome.status}): ${why}. Verify PAYPAL-TRANSMISSION-SIG ` +
      "before acting on a webhook, and refuse this one.";
    return { ...base, success: false, error, responseBody: { message: error } };
  }
  return {
    ...base,
    success: true,
    responseBody: {
      message:
        `${heading} Your app refused it (${outcome.status}), which is the ` +
        `expected outcome: ${why}.`,
    },
  };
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
