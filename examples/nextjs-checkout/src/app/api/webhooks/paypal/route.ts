import {
  type PayPalResult,
  type WebhookSignatureDiagnostics,
  verifyWebhookDelivery,
  webhookSignatureDiagnostics,
  webhookVerificationTarget,
} from "@/lib/paypal";
import { isRecord } from "@/lib/type-guards";

// A PayPal event id is "WH-" and roughly thirty characters, and these fields
// come from a body nobody has verified yet, so the log takes a bounded slice
// of whatever arrived.
const MAX_LOGGED_EVENT_FIELD_LENGTH = 64;
const UNPARSEABLE_CERTIFICATE_URL = "unparseable";

type WebhookLogContext = {
  requestId: string;
  eventId: string | null;
  eventType: string | null;
  transmissionId: string | null;
  transmissionTime: string | null;
  authAlgorithm: string | null;
  certificateUrl: string | typeof UNPARSEABLE_CERTIFICATE_URL | null;
  webhookIdSource: WebhookSignatureDiagnostics["webhookIdSource"];
  contentType: string | null;
};

// An empty string is reported as absent, the same as a missing field: `""` in
// a log reads as a value that is there, and no PayPal event carries one.
function loggedEventField(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  if (value.length <= MAX_LOGGED_EVENT_FIELD_LENGTH) return value;

  return `${value.slice(0, MAX_LOGGED_EVENT_FIELD_LENGTH)}...`;
}

function webhookEventMetadata(value: unknown): {
  eventId: string | null;
  eventType: string | null;
} {
  if (!isRecord(value)) return { eventId: null, eventType: null };

  return {
    eventId: loggedEventField(value.id),
    eventType: loggedEventField(value.event_type),
  };
}

// The certificate URL is a PayPal address, but its query string can carry
// delivery tokens, so only the origin and path reach the log.
function certificateUrlForLog(
  value: string | null,
): string | typeof UNPARSEABLE_CERTIFICATE_URL | null {
  if (!value) return null;
  if (!URL.canParse(value)) return UNPARSEABLE_CERTIFICATE_URL;

  const url = new URL(value);
  return `${url.origin}${url.pathname}`;
}

function webhookLogContext(
  request: Request,
  requestId: string,
  diagnostics: WebhookSignatureDiagnostics,
  webhookEvent: unknown,
): WebhookLogContext {
  return {
    requestId,
    ...webhookEventMetadata(webhookEvent),
    transmissionId: request.headers.get("paypal-transmission-id"),
    transmissionTime: request.headers.get("paypal-transmission-time"),
    authAlgorithm: request.headers.get("paypal-auth-algo"),
    certificateUrl: certificateUrlForLog(
      request.headers.get("paypal-cert-url"),
    ),
    webhookIdSource: diagnostics.webhookIdSource,
    contentType: request.headers.get("content-type"),
  };
}

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const requestId = crypto.randomUUID();
  const diagnostics = webhookSignatureDiagnostics(request.headers);
  let rawBody: string;

  try {
    rawBody = await request.text();
  } catch (error: unknown) {
    console.error({
      event: "paypal_webhook_body_read_error",
      ...webhookLogContext(request, requestId, diagnostics, null),
      error,
    });
    throw error;
  }

  let webhookEvent: unknown;
  try {
    webhookEvent = JSON.parse(rawBody) as unknown;
  } catch (error: unknown) {
    const message = "The webhook body is not valid JSON.";
    console.warn({
      event: "paypal_webhook_rejected",
      stage: "parse",
      ...webhookLogContext(request, requestId, diagnostics, null),
      reason: message,
      missingSignatureMetadata: diagnostics.missingSignatureMetadata,
      // Only the name: a JSON parse message quotes the input it choked on.
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
    return Response.json({ message }, { status: 400 });
  }

  const logContext = webhookLogContext(
    request,
    requestId,
    diagnostics,
    webhookEvent,
  );
  console.info({ event: "paypal_webhook_received", ...logContext });

  let verification: PayPalResult<true>;
  try {
    verification = await verifyWebhookDelivery({
      eventJson: rawBody,
      headers: request.headers,
      requestId,
      target: webhookVerificationTarget(request.headers),
    });
  } catch (error: unknown) {
    console.error({
      event: "paypal_webhook_verification_error",
      ...logContext,
      error,
    });
    throw error;
  }

  if (!verification.ok) {
    console.warn({
      event: "paypal_webhook_rejected",
      stage: "verification",
      ...logContext,
      reason: verification.message,
      missingSignatureMetadata: diagnostics.missingSignatureMetadata,
    });
    return Response.json({ message: verification.message }, { status: 401 });
  }

  console.info({ event: "paypal_webhook_verified", ...logContext });
  return new Response(null, { status: 204 });
}
