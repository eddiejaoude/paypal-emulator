import { missingSignatureMetadata, verifyWebhookSignature } from "@/lib/paypal";
import { isRecord } from "@/lib/type-guards";
import { applyWebhookEvent } from "@/lib/webhook-events";

// Event ids and types come from a body nobody has verified yet, so the log
// keeps a bounded slice of whatever arrived.
const MAX_LOGGED_FIELD_LENGTH = 64;

function loggedField(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  return value.length <= MAX_LOGGED_FIELD_LENGTH
    ? value
    : `${value.slice(0, MAX_LOGGED_FIELD_LENGTH)}...`;
}

export const dynamic = "force-dynamic";

/**
 * PayPal's webhook, in four steps: read the raw body, refuse what is not
 * JSON (`400`), verify the signature through PayPal (`401` when it fails,
 * `503` when PayPal could not be asked, both before anything is stored),
 * then apply the event and answer `204`. An event this app does not act on
 * is acknowledged with `204` too, because a failure status only makes PayPal
 * deliver it again.
 */
export async function POST(request: Request): Promise<Response> {
  const requestId = crypto.randomUUID();
  const rawBody = await request.text();

  let event: unknown;
  try {
    event = JSON.parse(rawBody) as unknown;
  } catch {
    const message = "The webhook body is not valid JSON.";
    console.warn({
      event: "paypal_webhook_rejected",
      stage: "parse",
      requestId,
      reason: message,
      missingSignatureMetadata: missingSignatureMetadata(request.headers),
    });
    return Response.json({ message }, { status: 400 });
  }

  const logContext = {
    requestId,
    eventId: isRecord(event) ? loggedField(event.id) : null,
    eventType: isRecord(event) ? loggedField(event.event_type) : null,
    transmissionId: request.headers.get("paypal-transmission-id"),
  };

  const verification = await verifyWebhookSignature({
    eventJson: rawBody,
    headers: request.headers,
    requestId,
  });
  if (!verification.ok) {
    console.warn({
      event: "paypal_webhook_rejected",
      stage: "verification",
      ...logContext,
      reason: verification.message,
      missingSignatureMetadata: missingSignatureMetadata(request.headers),
    });
    return Response.json(
      { message: verification.message },
      { status: verification.status },
    );
  }

  const outcome = await applyWebhookEvent(event);
  console.info({
    event: `paypal_webhook_${outcome.kind}`,
    ...logContext,
    ...(outcome.kind === "ignored"
      ? { reason: outcome.reason }
      : { subscriptionId: outcome.subscriptionId }),
  });
  return new Response(null, { status: 204 });
}
