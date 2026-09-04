/**
 * Webhooks v1 — endpoint management, the stored deliveries, the signing
 * certificate, and signature verification.
 * https://developer.paypal.com/docs/api/webhooks/v1/
 *
 * Four surfaces an integration touches offline:
 *   • endpoints — register, list and delete them programmatically. Offline
 *     DELIVERY still goes to STUDIO_FORWARD_URL; registered endpoints are
 *     stored and listable, matching how Studio's own UI manages them.
 *   • events — read a delivery back and ask for it again (`self` and
 *     `resend`, the two links every delivery carries).
 *   • certs — the certificate `PAYPAL-CERT-URL` points at, so a handler can
 *     verify a delivery ITSELF, with no API call, exactly as PayPal's own
 *     Node sample does.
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
import {
  isEmulatorCertUrl,
  PAYPAL_AUTH_ALGO,
  verifyCertDelivery,
  verifyWebhookDelivery,
} from "@/lib/emulator/signature";
import { signingMaterial } from "@/lib/emulator/cert";
import {
  conforms,
  required,
  requiredList,
  validate,
} from "@/lib/emulator/validate";
import {
  asString,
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

// ─── The signing certificate ────────────────────────────────────────────────

/**
 * `GET /v1/notifications/certs/{id}` — the PEM certificate every emulator
 * delivery's `PAYPAL-CERT-URL` points at.
 *
 * Unauthenticated, like PayPal's certificate CDN: the handler fetching it is
 * in the middle of verifying a delivery and has no bearer token to offer (the
 * official Node sample fetches the URL and caches it to disk, nothing more).
 * Served as `application/x-pem-file` text, not JSON — `await res.text()` has
 * to yield something OpenSSL can parse.
 *
 * A request for any other id 404s rather than serving the current
 * certificate: a handler holding a certificate from a previous install has to
 * learn that it is stale, not silently verify against a new key.
 */
export function handleGetWebhookCert(id: string): EmulatorResponse {
  const { certId, certPem } = signingMaterial();
  if (id !== certId) return notFound(`Certificate ${id} not found`);
  return {
    status: 200,
    body: certPem,
    headers: {
      "content-type": "application/x-pem-file",
      // Immutable: the id is the certificate's own fingerprint, so this body
      // can never change. Encourages the caching PayPal asks handlers to do.
      "cache-control": "public, max-age=31536000, immutable",
    },
  };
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

  const transmissionId = asString(body.transmission_id);
  const transmissionTime = asString(body.transmission_time);
  const transmissionSig = asString(body.transmission_sig);

  // Two schemes, and the delivery itself says which one it wears. A cert_url
  // pointing at the emulator's certificate route means the certificate
  // scheme: SHA256withRSA over
  // `transmission_id|transmission_time|webhook_id|crc32(body)`, the string
  // the delivery was really signed with — so webhook_id is CHECKED here, not
  // merely required. Anything else (a poll-mode forward, a replayed sample)
  // is judged against Studio's offline HMAC, which does not cover the
  // webhook id: those forwards belong to no registered endpoint.
  //
  // Either way this endpoint does real work: an untampered delivery verifies
  // SUCCESS and ANY modification — payload, transmission id, timestamp,
  // webhook id, signature — returns FAILURE, exactly like production. Pass
  // the parsed body you received as webhook_event, unmodified.
  // The algorithm has to say SHA256withRSA as well: a delivery claiming some
  // other algorithm was not signed the way this scheme verifies.
  const ok =
    isEmulatorCertUrl(asString(body.cert_url)) &&
    asString(body.auth_algo) === PAYPAL_AUTH_ALGO
      ? verifyCertDelivery({
          transmissionId,
          transmissionTime,
          transmissionSig,
          webhookId: asString(body.webhook_id),
          rawBody: JSON.stringify(body.webhook_event),
        })
      : verifyWebhookDelivery({
          transmissionId,
          transmissionTime,
          transmissionSig,
          webhookEvent: body.webhook_event,
        });
  return {
    status: 200,
    body: { verification_status: ok ? "SUCCESS" : "FAILURE" },
  };
}
