import "server-only";

import {
  diagnoseVerificationFailure,
  pickDelivery,
  type DiagnosableDelivery,
  type VerifyPostback,
} from "@/lib/emulator/verification-diagnosis";
import { asString } from "@/lib/emulator/wire";
import { inFlightForwards, type InFlightForward } from "@/lib/forward";
import {
  isFaultCase,
  type VerificationFailureReason,
} from "@/lib/webhook-policy";
import {
  findEventsByPayloadId,
  payloadEventId,
  recordHandlerVerification,
} from "@/lib/webhook-store";

/**
 * The two things PayPal Emulator does with a verify-webhook-signature call
 * besides answering it (#1268): say why a FAILURE failed, and stamp the
 * delivery the developer's handler asked about. Shared by the emulator's own
 * handler (lib/emulator/handlers/webhooks.ts) and the recording proxy, which
 * answers poll-mode calls itself and relays the sandbox's verdict on the
 * rest (app/api/paypal/[...path]/route.ts).
 *
 * Both are observations of the call, so neither may break it: a store that
 * cannot answer costs the reason or the stamp, logged, and the caller still
 * gets PayPal's answer.
 */

/**
 * The seven fields of a verify call's body. A field that is not a string
 * reads as "", which no delivery was signed with, as the emulator has
 * always read them (asString).
 */
export function readVerifyPostback(
  body: Readonly<Record<string, unknown>>,
): VerifyPostback {
  return {
    authAlgo: asString(body.auth_algo),
    certUrl: asString(body.cert_url),
    transmissionId: asString(body.transmission_id),
    transmissionSig: asString(body.transmission_sig),
    transmissionTime: asString(body.transmission_time),
    webhookId: asString(body.webhook_id),
    webhookEvent: body.webhook_event,
  };
}

/** `webhook_event.id`, the PayPal event id the call is about, or "". */
function postbackEventId(postback: VerifyPostback): string {
  const event = postback.webhookEvent;
  if (typeof event !== "object" || event === null || !("id" in event)) {
    return "";
  }
  return typeof event.id === "string" ? event.id : "";
}

/**
 * A forward still on the wire, read as a delivery. Its headers are the ones
 * the handler received, PayPal Emulator's markers included: the endpoint id
 * it was signed for and, for a Test Lab fault case, which case it is.
 */
function inFlightDelivery(forward: InFlightForward): DiagnosableDelivery {
  const testCase = forward.headers["x-paypal-emulator-test-case"] ?? "";
  return {
    headers: forward.headers,
    rawBody: forward.rawBody,
    attempts: [{ transmissionId: forward.transmissionId }],
    faultCase: isFaultCase(testCase) ? testCase : null,
  };
}

/**
 * Why this FAILURE failed, or null when the store could not be read. Looks
 * at the forwards on the wire first, because a handler usually verifies
 * before it answers, and the first delivery of an emulator event has no row
 * until it has.
 */
export async function explainVerificationFailure(
  postback: VerifyPostback,
): Promise<VerificationFailureReason | null> {
  const eventId = postbackEventId(postback);
  try {
    const candidates: DiagnosableDelivery[] = eventId
      ? [
          ...inFlightForwards()
            .filter((forward) => payloadEventId(forward.rawBody) === eventId)
            .map(inFlightDelivery),
          ...(await findEventsByPayloadId(eventId)),
        ]
      : [];
    return diagnoseVerificationFailure(
      postback,
      pickDelivery(candidates, postback.transmissionId),
    );
  } catch (error) {
    console.warn(
      "%s",
      "[paypal-emulator] could not work out why a verify-webhook-signature " +
        "call answered FAILURE; it was answered without a reason",
      { eventId, transmissionId: postback.transmissionId },
      error,
    );
    return null;
  }
}

/**
 * Stamp the delivery the developer's handler asked about with its verdict
 * (recordHandlerVerification in lib/webhook-store.ts). Only for a call the
 * handler made: callers check that it carried no PayPal Emulator origin.
 */
export async function stampHandlerVerdict(
  postback: VerifyPostback,
  verdict: "verified" | "failed",
  reason: VerificationFailureReason | null,
): Promise<void> {
  const eventId = postbackEventId(postback);
  try {
    await recordHandlerVerification({
      transmissionId: postback.transmissionId,
      eventId,
      verdict,
      reason,
    });
  } catch (error) {
    console.warn(
      "%s",
      "[paypal-emulator] could not record the handler's verify-webhook-signature " +
        "verdict on its delivery",
      { eventId, transmissionId: postback.transmissionId, verdict },
      error,
    );
  }
}
