/**
 * Webhooks v1 — endpoint management, the stored deliveries, and signature
 * verification. https://developer.paypal.com/docs/api/webhooks/v1/
 *
 * Three surfaces an integration touches offline:
 *   • endpoints — register, list and delete them programmatically. Offline
 *     DELIVERY still goes to STUDIO_FORWARD_URL; registered endpoints are
 *     stored and listable, matching how Studio's own UI manages them.
 *   • events — read a delivery back and ask for it again (`self` and
 *     `resend`, the two links every delivery carries).
 *   • verify-webhook-signature — real work, not a stub: Studio signs every
 *     delivery, so an untampered one verifies and any modification fails.
 */

import {
  getSyncedWebhookEndpoints,
  insertWebhookEndpoint,
  removeWebhookEndpoint,
} from "@/lib/sync-store";
import { resendWebhookDelivery } from "@/lib/emulator/events";
import { getEvent } from "@/lib/webhook-store";
import { verifyWebhookDelivery } from "@/lib/emulator/signature";
import {
  conforms,
  required,
  requiredList,
  validate,
} from "@/lib/emulator/validate";
import {
  buildWebhookEndpoint,
  notFound,
  nowIso,
  randomId,
  type EmulatorResponse,
  type Json,
} from "@/lib/emulator/wire";

/** True only for an absolute http(s) URL — PayPal accepts nothing else. */
function isDeliverableUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export async function handleCreateWebhookEndpoint(
  body: Json,
): Promise<EmulatorResponse> {
  const invalid = validate([
    required(
      "/url",
      body.url,
      "The endpoint PayPal delivers events to. Real PayPal requires HTTPS; the emulator also accepts http:// for localhost work.",
    ),
    conforms(
      "/url",
      body.url,
      isDeliverableUrl,
      "The url must be an absolute http(s) URL.",
    ),
    requiredList(
      "/event_types",
      body.event_types,
      'The event types to subscribe to, e.g. [{ "name": "PAYMENT.CAPTURE.COMPLETED" }]. Use [{ "name": "*" }] for all of them.',
    ),
  ]);
  if (invalid) return invalid;

  const url = String(body.url);
  const eventTypes = (body.event_types as Array<{ name?: string }>)
    .map((event) => String(event?.name ?? ""))
    .filter(Boolean);

  const endpoint = {
    id: `WH-MOCK-EP-${randomId(10)}`,
    url,
    events: eventTypes.length > 0 ? eventTypes : ["*"],
    createdAt: nowIso(),
  };
  await insertWebhookEndpoint(endpoint);

  return {
    status: 201,
    body: buildWebhookEndpoint({
      id: endpoint.id,
      url: endpoint.url,
      events: endpoint.events,
      createTime: endpoint.createdAt,
    }),
  };
}

export async function handleListWebhookEndpoints(): Promise<EmulatorResponse> {
  const endpoints = await getSyncedWebhookEndpoints();
  return {
    status: 200,
    body: {
      webhooks: endpoints.map((e) =>
        buildWebhookEndpoint({
          id: e.id,
          url: e.url,
          events: e.events,
          createTime: e.createdAt,
        }),
      ),
    },
  };
}

export async function handleDeleteWebhookEndpoint(
  id: string,
): Promise<EmulatorResponse> {
  const endpoints = await getSyncedWebhookEndpoints();
  if (!endpoints.some((e) => e.id === id)) {
    return notFound(`Webhook ${id} not found`);
  }
  await removeWebhookEndpoint(id);
  return { status: 204, body: null };
}

// ─── Webhook event notifications ─────────────────────────────────────────────
//
// The two routes every delivery links to. Emitting `self` and `resend` links
// that 404 was the drift; serving them means a handler can re-read the event
// it was sent, and ask for it again.

/**
 * `GET /v1/notifications/webhooks-events/{id}` — the delivery as PayPal
 * stored it. Studio keeps the exact body it signed, so this returns the
 * envelope byte-for-byte rather than rebuilding it.
 * https://developer.paypal.com/docs/api/webhooks/v1/#event_get
 */
export async function handleGetWebhookEvent(
  id: string,
): Promise<EmulatorResponse> {
  const event = await getEvent(id);
  if (!event) return notFound(`Webhook event ${id} not found`);

  const envelope: unknown = JSON.parse(event.rawBody);
  return { status: 200, body: envelope };
}

/**
 * `POST /v1/notifications/webhooks-events/{id}/resend` — re-deliver a stored
 * event to STUDIO_FORWARD_URL and record the attempt against it. 202
 * Accepted with no body, exactly like production: the delivery is
 * asynchronous, so the caller polls the event rather than reading a result
 * here.
 * https://developer.paypal.com/docs/api/webhooks/v1/#event_resend
 */
export async function handleResendWebhookEvent(
  id: string,
): Promise<EmulatorResponse> {
  const event = await getEvent(id);
  if (!event) return notFound(`Webhook event ${id} not found`);

  // Fire-and-forget, like the webhooks the money-moving endpoints emit: a
  // slow handler must never stall the API response.
  resendWebhookDelivery(event.id, event.rawBody).catch(() => undefined);
  return { status: 202, body: null };
}

// ─── Webhook signature verification ─────────────────────────────────────────────

export function handleVerifyWebhookSignature(body: Json): EmulatorResponse {
  // All seven fields are required at real PayPal, and an emulator that
  // answers SUCCESS to a request missing four of them is the worst possible
  // lie: the integration ships a verification call that can never pass.
  const invalid = validate([
    required(
      "/auth_algo",
      body.auth_algo,
      "The algorithm PayPal used to sign the delivery — the PAYPAL-AUTH-ALGO header.",
    ),
    required(
      "/cert_url",
      body.cert_url,
      "The signing certificate URL — the PAYPAL-CERT-URL header.",
    ),
    required(
      "/transmission_id",
      body.transmission_id,
      "The delivery's id — the PAYPAL-TRANSMISSION-ID header.",
    ),
    required(
      "/transmission_sig",
      body.transmission_sig,
      "The delivery's signature — the PAYPAL-TRANSMISSION-SIG header.",
    ),
    required(
      "/transmission_time",
      body.transmission_time,
      "The delivery's timestamp — the PAYPAL-TRANSMISSION-TIME header.",
    ),
    required(
      "/webhook_id",
      body.webhook_id,
      "The id of the webhook endpoint PayPal delivered to.",
    ),
    required(
      "/webhook_event",
      body.webhook_event,
      "The delivery body you received, unmodified.",
    ),
  ]);
  if (invalid) return invalid;

  // Studio signs every delivery with a deterministic HMAC, so this endpoint
  // does real work: an untampered delivery verifies SUCCESS, and ANY
  // modification — payload, transmission id, timestamp, signature — returns
  // FAILURE, exactly like production. (webhook_id and cert_url are required
  // but not checked: offline has no webhook registration and no certificate.)
  // Pass the parsed body you received as webhook_event, unmodified.
  const ok = verifyWebhookDelivery({
    transmissionId:
      typeof body.transmission_id === "string" ? body.transmission_id : "",
    transmissionTime:
      typeof body.transmission_time === "string" ? body.transmission_time : "",
    transmissionSig:
      typeof body.transmission_sig === "string" ? body.transmission_sig : "",
    webhookEvent: body.webhook_event,
  });
  return {
    status: 200,
    body: { verification_status: ok ? "SUCCESS" : "FAILURE" },
  };
}
