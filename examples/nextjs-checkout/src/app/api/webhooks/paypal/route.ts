import { type PayPalResult, verifyWebhookDelivery } from "@/lib/paypal";

const PAYPAL_SIGNATURE_HEADERS = [
  "paypal-auth-algo",
  "paypal-cert-url",
  "paypal-transmission-id",
  "paypal-transmission-sig",
  "paypal-transmission-time",
] as const;

function webhookEventMetadata(value: unknown): {
  eventId: string | null;
  eventType: string | null;
} {
  if (typeof value !== "object" || value === null) {
    return { eventId: null, eventType: null };
  }

  return {
    eventId: "id" in value && typeof value.id === "string" ? value.id : null,
    eventType:
      "event_type" in value && typeof value.event_type === "string"
        ? value.event_type
        : null,
  };
}

function certificateUrlForLog(value: string | null): string | null {
  if (!value) return null;
  if (!URL.canParse(value)) return "invalid";

  const url = new URL(value);
  return `${url.origin}${url.pathname}`;
}

function webhookLogContext(
  request: Request,
  requestId: string,
  webhookEvent: unknown,
) {
  const configuredWebhookId = process.env.PAYPAL_WEBHOOK_ID?.trim();
  const forwardedWebhookId = request.headers.get("x-studio-webhook-id");

  return {
    requestId,
    ...webhookEventMetadata(webhookEvent),
    transmissionId: request.headers.get("paypal-transmission-id"),
    transmissionTime: request.headers.get("paypal-transmission-time"),
    authAlgorithm: request.headers.get("paypal-auth-algo"),
    certificateUrl: certificateUrlForLog(
      request.headers.get("paypal-cert-url"),
    ),
    webhookIdSource: configuredWebhookId
      ? "environment"
      : forwardedWebhookId
        ? "forwarded_header"
        : "missing",
    contentType: request.headers.get("content-type"),
  };
}

function missingSignatureMetadata(headers: Headers): string[] {
  const missing: string[] = PAYPAL_SIGNATURE_HEADERS.filter(
    (header) => !headers.get(header),
  );

  if (
    !process.env.PAYPAL_WEBHOOK_ID?.trim() &&
    !headers.get("x-studio-webhook-id")
  ) {
    missing.push("PAYPAL_WEBHOOK_ID or x-studio-webhook-id");
  }

  return missing;
}

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const requestId = crypto.randomUUID();
  let rawBody: string;

  try {
    rawBody = await request.text();
  } catch (error: unknown) {
    console.error({
      event: "paypal_webhook_body_read_error",
      ...webhookLogContext(request, requestId, null),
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
      ...webhookLogContext(request, requestId, null),
      reason: message,
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
    return Response.json({ message }, { status: 400 });
  }

  const logContext = webhookLogContext(request, requestId, webhookEvent);
  console.info({ event: "paypal_webhook_received", ...logContext });

  let verification: PayPalResult<true>;
  try {
    verification = await verifyWebhookDelivery({
      eventJson: rawBody,
      headers: request.headers,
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
      missingSignatureMetadata: missingSignatureMetadata(request.headers),
    });
    return Response.json({ message: verification.message }, { status: 401 });
  }

  console.info({ event: "paypal_webhook_verified", ...logContext });
  return new Response(null, { status: 204 });
}
