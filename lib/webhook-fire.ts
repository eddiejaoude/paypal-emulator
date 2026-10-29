import "server-only";

/**
 * A mock webhook fire asked for from outside the dashboard (#1263): the
 * control route `POST /api/paypal-emulator/webhooks/fire` and the MCP tool
 * `fire_mock_webhook`. Both read the request here, resolve the named
 * resource here, and then call the Server Action the Test Lab calls
 * (`sandboxFireMockWebhook`), so the three fire one way.
 *
 * Only the SHAPE is judged here. Whether the event type is one PayPal
 * Emulator tracks and whether the delivery mode exists stay the action's
 * questions, so its refusal sentence is the one every caller reads.
 */

import type { MockDelivery, SandboxResult } from "@/app/actions/sandbox";
import type { EmulatorResource } from "@/lib/emulator/events";
import { isPayPalId } from "@/lib/action-input";
import {
  paymentFireResource,
  subscriberFireResource,
} from "@/lib/fire-resource";
import { FIRE_RESOURCE_TYPES, type FireResourceType } from "@/lib/mock-fire";
import { getPaymentById, getSubscriberById } from "@/lib/sync-store";
import { isRecord } from "@/lib/type-guards";

/** A resource named by id, as the caller sent it. */
export interface FireResourceRef {
  id: string;
  type: FireResourceType;
}

/** A fire request whose shape is sound. */
export interface FireRequest {
  eventType: string;
  resource?: FireResourceRef;
  delivery?: MockDelivery;
}

export type FireRequestParse =
  { ok: true; request: FireRequest } | { ok: false; message: string };

const NOTHING_FIRED = "Nothing was fired.";

const EXAMPLE = '{"eventType": "PAYMENT.CAPTURE.COMPLETED"}';

/** The first key of `value` that is not in `allowed`, if any. */
function unknownKey(
  value: Record<string, unknown>,
  allowed: readonly string[],
): string | undefined {
  return Object.keys(value).find((key) => !allowed.includes(key));
}

function refuse(message: string): FireRequestParse {
  return { ok: false, message: `${message} ${NOTHING_FIRED}` };
}

const REQUEST_KEYS = ["eventType", "resource", "delivery"] as const;
const RESOURCE_KEYS = ["id", "type"] as const;
const DELIVERY_KEYS = [
  "mode",
  "secondEventType",
  "delaySeconds",
  "timeoutSeconds",
] as const;

/**
 * Read a fire request: `{ eventType, resource?, delivery? }`. Every refusal
 * names the field and the form it takes, and ends by saying nothing was
 * fired, because nothing has been at this point.
 */
export function parseFireRequest(body: unknown): FireRequestParse {
  if (!isRecord(body)) {
    return refuse(`Send a JSON object naming the event to fire: ${EXAMPLE}.`);
  }
  const extra = unknownKey(body, REQUEST_KEYS);
  if (extra !== undefined) {
    return refuse(
      `Unknown field "${extra}": the body takes eventType, resource and delivery.`,
    );
  }
  const { eventType } = body;
  if (typeof eventType !== "string" || eventType === "") {
    return refuse(
      "eventType must be the name of the event to fire, such as PAYMENT.CAPTURE.COMPLETED.",
    );
  }
  const request: FireRequest = { eventType };

  if (body.resource !== undefined) {
    const resource = parseResource(body.resource);
    if (typeof resource === "string") return refuse(resource);
    request.resource = resource;
  }
  if (body.delivery !== undefined) {
    const delivery = parseDelivery(body.delivery);
    if (typeof delivery === "string") return refuse(delivery);
    request.delivery = delivery;
  }
  return { ok: true, request };
}

/** The resource, or the sentence that refuses it. */
function parseResource(value: unknown): FireResourceRef | string {
  const shape = `resource must be {"id": "<PayPal id>", "type": ${FIRE_RESOURCE_TYPES.map((type) => `"${type}"`).join(" or ")}}.`;
  if (!isRecord(value)) return shape;
  const extra = unknownKey(value, RESOURCE_KEYS);
  if (extra !== undefined) {
    return `Unknown field "resource.${extra}": ${shape}`;
  }
  if (!isPayPalId(value.id)) {
    return "resource.id must be a PayPal id: letters, digits, hyphens and underscores, such as the id a create call answered.";
  }
  const type = FIRE_RESOURCE_TYPES.find((name) => name === value.type);
  if (type === undefined) {
    return `resource.type must be ${FIRE_RESOURCE_TYPES.map((name) => `"${name}"`).join(" or ")}.`;
  }
  return { id: value.id as string, type };
}

/**
 * The delivery, or the sentence that refuses it. `mode` is only required to
 * be a string: whether lib/forward.ts implements it is the action's call.
 */
function parseDelivery(value: unknown): MockDelivery | string {
  const shape =
    'delivery must be an object with a "mode", such as {"mode": "duplicate"}.';
  if (!isRecord(value)) return shape;
  const extra = unknownKey(value, DELIVERY_KEYS);
  if (extra !== undefined) {
    return `Unknown field "delivery.${extra}": delivery takes mode, secondEventType, delaySeconds and timeoutSeconds.`;
  }
  const { mode, secondEventType, delaySeconds, timeoutSeconds } = value;
  if (typeof mode !== "string" || mode === "") return shape;
  if (secondEventType !== undefined && typeof secondEventType !== "string") {
    return "delivery.secondEventType must be an event name, such as CHECKOUT.ORDER.COMPLETED.";
  }
  for (const [name, seconds] of [
    ["delaySeconds", delaySeconds],
    ["timeoutSeconds", timeoutSeconds],
  ] as const) {
    if (
      seconds !== undefined &&
      (typeof seconds !== "number" || !Number.isFinite(seconds))
    ) {
      return `delivery.${name} must be a number of seconds.`;
    }
  }
  return {
    // Typed as the union the action accepts; the action refuses a name
    // lib/forward.ts does not implement with its own sentence.
    mode: mode as MockDelivery["mode"],
    ...(secondEventType === undefined ? {} : { secondEventType }),
    ...(delaySeconds === undefined ? {} : { delaySeconds }),
    ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
  } as MockDelivery;
}

/**
 * The resource to fire with: the stored order or subscriber, read the way the
 * Test Lab's picker reads it (lib/fire-resource.ts), so the payload carries
 * the record's own amount, currency and customer. An id PayPal Emulator does
 * not store fires with the id alone, as a Test Lab fire with no record does,
 * and its lifecycle transition finds nothing to move.
 */
export async function resolveFireResource(
  ref: FireResourceRef,
): Promise<EmulatorResource> {
  if (ref.type === "order") {
    const payment = await getPaymentById(ref.id);
    return payment ? paymentFireResource(payment) : { ...ref };
  }
  const subscriber = await getSubscriberById(ref.id);
  return subscriber ? subscriberFireResource(subscriber) : { ...ref };
}

/** What the fire route answers for a delivery the action made. */
export interface FireAnswer {
  /**
   * The action's verdict. For an ordinary delivery: every POST was answered
   * 2xx. For a fault case: the handler did what the case tests (refusing a
   * forged payload is the pass), which `message` spells out.
   */
  delivered: boolean;
  /** The last HTTP status the handler answered, or null when it did not answer. */
  status: number | null;
  /** The envelope ids delivered, in delivery order, each once. */
  eventIds: string[];
  forwardUrl: string;
  /** What the Test Lab's response console prints for this delivery. */
  message?: string;
  meta?: Record<string, string>;
  error?: string;
}

export type FireOutcome =
  { kind: "refused"; message: string } | { kind: "fired"; answer: FireAnswer };

/** The `id` of each envelope in the action's request body. */
function envelopeIds(requestBody: unknown): string[] {
  const envelopes = Array.isArray(requestBody) ? requestBody : [requestBody];
  return envelopes.flatMap((envelope) =>
    isRecord(envelope) && typeof envelope.id === "string" ? [envelope.id] : [],
  );
}

/**
 * Read the action's result as the route answers it. A refusal is a result
 * with no request body: the action refused before it built an envelope, so
 * nothing was delivered or stored. Anything with a body was delivered (or,
 * for `delayed` and `dropped`, queued or stored), whatever the handler did.
 */
export function fireOutcome(result: SandboxResult): FireOutcome {
  if (result.requestBody === undefined) {
    return {
      kind: "refused",
      message:
        result.error ??
        "PayPal Emulator did not fire the event and gave no reason.",
    };
  }
  const meta = result.meta ?? {};
  // `deliveryOrder` is the ids as they went out ("A → B"); a fault case
  // names its one event in `eventId`, which is the id it was stored under
  // even when the case tampered with the body.
  const ordered = meta.deliveryOrder
    ? meta.deliveryOrder.split(" → ")
    : meta.eventId
      ? [meta.eventId]
      : envelopeIds(result.requestBody);
  const responseBody = result.responseBody;
  const message =
    isRecord(responseBody) && typeof responseBody.message === "string"
      ? responseBody.message
      : undefined;
  return {
    kind: "fired",
    answer: {
      delivered: result.success,
      status: result.statusCode ?? null,
      eventIds: [...new Set(ordered)],
      forwardUrl: result.endpoint,
      ...(message === undefined ? {} : { message }),
      ...(Object.keys(meta).length === 0 ? {} : { meta }),
      ...(result.error === undefined ? {} : { error: result.error }),
    },
  };
}
