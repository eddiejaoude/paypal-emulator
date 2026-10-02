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
  invalid,
  required,
  requiredList,
  validate,
  validationFailure,
} from "@/lib/emulator/validate";
import { MALFORMED_BODY } from "@/lib/emulator/openapi/schema";
import {
  asObject,
  asString,
  buildWebhookEndpoint,
  legacyNotFound,
  legacyRefusal,
  notFound,
  randomId,
  serverError,
  type EmulatorResponse,
  type Json,
} from "@/lib/emulator/wire";
import { nowIso } from "@/lib/now";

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
    }),
  };
}

/**
 * `GET /v1/notifications/webhooks/{id}` — the endpoint its own `self` link
 * points at, and the read PayPal's own console follows after a create.
 * https://developer.paypal.com/docs/api/webhooks/v1/#webhooks_get
 *
 * Served because the endpoint ADVERTISES it: every registration answers with
 * a `self` link, and a link to a route the emulator does not route is the
 * drift this module already learned once with the event `resend` links.
 */
export async function handleGetWebhookEndpoint(
  id: string,
): Promise<EmulatorResponse> {
  const endpoints = await getSyncedWebhookEndpoints();
  const endpoint = endpoints.find((e) => e.id === id);
  if (!endpoint) return legacyNotFound();
  return {
    status: 200,
    body: buildWebhookEndpoint({
      id: endpoint.id,
      url: endpoint.url,
      events: endpoint.events,
      // A read — PayPal reports each event type's status here and on the list.
      read: true,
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
          // A read, like the single-endpoint GET: PayPal reports each event
          // type's status on both, and on neither the create nor the PATCH.
          read: true,
        }),
      ),
    },
  };
}

/**
 * `PATCH /v1/notifications/webhooks/{id}` — edit a registered endpoint in
 * place, keeping its id.
 * https://developer.paypal.com/docs/api/webhooks/v1/#webhooks_update
 *
 * PayPal's own description of this endpoint is the whole contract: it
 * "supports only the `replace` operation", against `/url` (a string) or
 * `/event_types` (a list of `{ name }`). Anything else is refused here for
 * the reason every emulator refusal exists — an integration must not learn a
 * patch offline that real PayPal answers 400 to.
 *
 * A 200 carrying the updated endpoint, exactly as PayPal answers it: the
 * caller's next list must agree with what it was just handed.
 */
export async function handlePatchWebhookEndpoint(
  id: string,
  body: Json,
): Promise<EmulatorResponse> {
  const endpoints = await getSyncedWebhookEndpoints();
  const endpoint = endpoints.find((e) => e.id === id);
  if (!endpoint) return legacyNotFound();

  // The patch body is a JSON ARRAY, exactly as PATCH /v1/billing/plans is —
  // readBody hands arrays through unchanged.
  const operations: unknown[] = Array.isArray(body) ? body : [];

  // One of two patch routes that refuse a no-op, and PayPal's own name for
  // it: sandbox answers `[]` here with `400 WEBHOOK_PATCH_REQUEST_NO_CHANGE`
  // while the plan, subscription and product patches answer 204 (#418,
  // credentialed, three probe rounds). So the refusal stays and the three
  // others went, which is why this rule is per handler rather than shared:
  // a shared one would have flattened the difference the probe found. The
  // other refusal is the tracker patch, `handlePatchTracker` in
  // lib/emulator/handlers/tracking.ts, which sandbox answers `[]` with
  // `400 INVALID_REQUEST` at `/op`, MISSING_REQUIRED_PARAMETER (#433).
  //
  // The 400 wears this family's LEGACY envelope, where the code is the
  // `name` and `details[]` is empty. #418 inferred that from this family's
  // own 404 (#218 B.2), and #613's probe observed it. lib/emulator/wire.ts
  // `legacyRefusal` carries the split.
  if (operations.length === 0) {
    return legacyRefusal(
      400,
      "WEBHOOK_PATCH_REQUEST_NO_CHANGE",
      "The patch request asks for no change. Send a replace operation for " +
        "/url or /event_types.",
    );
  }

  // A `path` that is not a string, which sandbox splits by its JSON TYPE
  // (#613, credentialed, 2026-10-01, three probe rounds, the same answer
  // every round). The slice hands `patch.path` to this handler
  // (`handlerOwned` in scripts/vendor-openapi.mjs) because neither answer is
  // the gate's to give.
  //
  // A structure first, and across every member before any of them is
  // applied: `{}` and `["/url"]` are `400 INVALID_REQUEST` at `/0/path`,
  // MALFORMED_REQUEST_JSON, the deserializer's refusal, which is the layer
  // the gate stands in for and so the one that answers ahead of a rule
  // about any single operation. Sandbox echoes no `value` here. Member 0 is
  // MEASURED; the index for a later member (`/1/path`, ...) is INFERRED from
  // that deserializer-layer reading, since every probe sent the structure
  // as the first operation, so the next probe should hold that row open.
  const structured = operations.findIndex((raw) => {
    const path = asObject(raw).path;
    return typeof path === "object" && path !== null;
  });
  if (structured !== -1) {
    return validationFailure(
      invalid("MALFORMED_REQUEST_JSON", `/${structured}/path`, MALFORMED_BODY),
    );
  }

  let url = endpoint.url;
  let events = endpoint.events;

  for (const raw of operations) {
    const op = asObject(raw);
    if (op.op !== "replace") {
      return validationFailure(
        invalid(
          "INVALID_PATCH_OPERATION",
          "op",
          `The operation cannot be honored: a webhook supports only "replace" (got "${asString(op.op) || String(op.op)}").`,
          op.op,
        ),
      );
    }

    // A scalar, `null`, or no `path` at all: the LEGACY envelope, as the
    // no-op above, with an empty `details[]`, so a client branches on
    // `name`. `42`, `true`, `null` and an absent `path` all measured this,
    // and so did a second operation carrying `path: 42` after a valid
    // first one. The message is sandbox's, verbatim.
    if (typeof op.path !== "string") {
      return legacyRefusal(
        400,
        "INVALID_WEBHOOK_PATCH_REQUEST",
        "The patch request is malformed",
      );
    }

    if (op.path === "/url") {
      const next = asString(op.value);
      if (!isDeliverableUrl(next)) {
        return validationFailure(
          invalid(
            "INVALID_PARAMETER_SYNTAX",
            "/url",
            "The url must be an absolute http(s) URL.",
            op.value,
          ),
        );
      }
      url = next;
      continue;
    }

    if (op.path === "/event_types") {
      const list = Array.isArray(op.value) ? op.value : null;
      const names = (list ?? [])
        .map((entry) => asString(asObject(entry).name))
        .filter(Boolean);
      if (!list || names.length === 0) {
        return validationFailure(
          invalid(
            "INVALID_PARAMETER_VALUE",
            "/event_types",
            'event_types must be a non-empty list of { "name": "…" } objects. Use [{ "name": "*" }] for all of them.',
            op.value,
          ),
        );
      }
      events = names;
      continue;
    }

    return validationFailure(
      invalid(
        "FIELD_NOT_PATCHABLE",
        // `|| "path"` keeps an empty `path` from going out as `field: ""`.
        // What sandbox answers for a non-pointer string is #692's to measure.
        op.path || "path",
        `Field cannot be patched: a webhook accepts /url and /event_types (got "${op.path}").`,
        op.path,
      ),
    );
  }

  // Stored by upsert (insertWebhookEndpoint is INSERT OR REPLACE), so the id
  // and create time survive the edit — which is the point of PATCH over
  // delete-and-recreate.
  await insertWebhookEndpoint({ ...endpoint, url, events });

  return {
    status: 200,
    body: buildWebhookEndpoint({ id: endpoint.id, url, events }),
  };
}

export async function handleDeleteWebhookEndpoint(
  id: string,
): Promise<EmulatorResponse> {
  const endpoints = await getSyncedWebhookEndpoints();
  if (!endpoints.some((e) => e.id === id)) return legacyNotFound();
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
  // `notFound`, not the legacy envelope the ENDPOINT routes answer with: the
  // legacy shape was observed for `/v1/notifications/webhooks/{id}` on
  // sandbox (issue #218 B.2) and this route was never probed, so mirroring it
  // here would be guessing that the two share a gateway. Left as it is,
  // knowingly, until a credentialed run says otherwise.
  if (!event) return notFound(`Webhook event ${id} not found`);

  // A stored body is not guaranteed to be JSON. The ingest route keeps an
  // unparseable delivery VERBATIM on purpose — the malformed bytes are the
  // evidence a developer needs (app/api/webhooks/paypal/route.ts) — so this
  // read has to survive one.
  //
  // 500, not the 422 this module answers a bad request with: nothing is
  // wrong with the call. PayPal holds a resource it cannot serialise, which
  // is a server fault and is exactly what its INTERNAL_SERVER_ERROR means.
  // Nor `parseJson(rawBody, {})`: answering 200 with an empty envelope would
  // report a delivery Studio DOES hold as one carrying nothing, which is a
  // lie an integration cannot debug.
  try {
    const envelope: unknown = JSON.parse(event.rawBody);
    return { status: 200, body: envelope };
  } catch {
    return serverError(
      `Webhook event ${id} is stored with a body that is not JSON, so it ` +
        "cannot be served as an event envelope. Studio keeps a malformed " +
        "delivery exactly as it arrived. Read the raw body on the Webhooks " +
        "page.",
    );
  }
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
      "The algorithm PayPal used to sign the delivery: the PAYPAL-AUTH-ALGO header.",
    ),
    required(
      "/cert_url",
      body.cert_url,
      "The signing certificate URL: the PAYPAL-CERT-URL header.",
    ),
    required(
      "/transmission_id",
      body.transmission_id,
      "The delivery's id: the PAYPAL-TRANSMISSION-ID header.",
    ),
    required(
      "/transmission_sig",
      body.transmission_sig,
      "The delivery's signature: the PAYPAL-TRANSMISSION-SIG header.",
    ),
    required(
      "/transmission_time",
      body.transmission_time,
      "The delivery's timestamp: the PAYPAL-TRANSMISSION-TIME header.",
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
