import "server-only";

import type { ForwardAttempt } from "@/lib/webhook-store";
import {
  HANDLER_RESPONSE_BODY_MAX_BYTES,
  NON_TEXT_BODY_PLACEHOLDER,
  type FaultCase,
  type ForwardAttemptResponse,
  type HandlerVerification,
} from "@/lib/webhook-policy";
import { nowIso } from "@/lib/now";
import {
  maskHeaderValue,
  redactForStorage,
  TRUNCATED_SUFFIX,
} from "@/lib/redact";

/**
 * Shared webhook-forwarding client.
 *
 * One implementation of "POST this webhook body to the developer's app within
 * a per-call timeout (at most FORWARD_TIMEOUT_MS) and record what happened"
 * — used by the tunnel route (initial delivery, PayPal's redeliveries and
 * the UI-driven retry) and the emulator's own deliveries, so the timeout,
 * error normalisation, and attempt shape can never drift apart.
 */

export const FORWARD_TIMEOUT_MS = 5_000;

// ─── The handler's answer ────────────────────────────────────────────────────
//
// PayPal treats any non-2xx as "a problem with the listener app/script or its
// webserver configuration [that] must be troubleshooted there" and shows the
// developer nothing of the answer. PayPal Emulator's handler is local, so the
// answer is the one clue worth keeping: the first HANDLER_RESPONSE_BODY_MAX_BYTES
// of its body, its content type and a short list of headers (#1220).
// https://developer.paypal.com/api/rest/webhooks/rest/#troubleshooting-delivery-problems

/**
 * The handler answer headers an attempt records. An allow-list, so a cookie
 * (`set-cookie`), an `authorization` echo or anything else a framework adds
 * is never stored: widening it is a decision, the way FORWARD_REQUEST_HEADERS
 * in lib/proxy-headers.ts is.
 */
export const HANDLER_RESPONSE_HEADERS = [
  "content-type",
  "content-length",
  "retry-after",
  "location",
  "www-authenticate",
  "x-request-id",
] as const;

/** The longest recorded header value, in characters. */
export const HANDLER_RESPONSE_HEADER_MAX_CHARS = 256;

/**
 * The media types whose body is stored as text. No content type at all
 * counts as text too: a bare `res.end("boom")` sends none.
 */
function isTextual(contentType: string | undefined): boolean {
  const type = (contentType?.split(";")[0] ?? "").trim().toLowerCase();
  return (
    type === "" ||
    type.startsWith("text/") ||
    type === "application/json" ||
    type === "application/xml" ||
    type === "application/x-www-form-urlencoded" ||
    (type.startsWith("application/") &&
      (type.endsWith("+json") || type.endsWith("+xml")))
  );
}

/**
 * Read at most `maxBytes + 1` bytes of a body, then stop. `complete` is
 * false when the body ran past the cap, and when the read failed or was
 * aborted part way: either way what came back is not the whole answer.
 * Never throws, because by the time it runs a status has arrived, and an
 * answer that arrived is never downgraded to a transport error.
 */
async function readCapped(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; complete: boolean }> {
  if (!body) return { bytes: new Uint8Array(0), complete: true };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  let complete = true;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.byteLength;
      if (received > maxBytes) {
        complete = false;
        break;
      }
    }
  } catch {
    complete = false;
  }
  // Nothing past the cap is wanted, so the rest of the stream is dropped
  // rather than left for the deadline to tear down.
  await reader.cancel().catch(() => undefined);
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, complete };
}

/**
 * The longest prefix of `text` that fits in `maxBytes` of UTF-8, cut between
 * characters: a multi-byte character at the cap is left out whole rather
 * than split into a replacement character.
 */
function utf8Prefix(text: string, maxBytes: number): string {
  const encoded = new TextEncoder().encode(text);
  if (encoded.byteLength <= maxBytes) return text;
  // A UTF-8 continuation byte is 10xxxxxx: step back past them to the start
  // of the character the cap landed in, and cut before it.
  let end = maxBytes;
  while (end > 0 && ((encoded[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return new TextDecoder().decode(encoded.subarray(0, end));
}

/** The allow-listed answer headers, lowercased, masked and capped. */
function recordedHandlerHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of HANDLER_RESPONSE_HEADERS) {
    const value = headers.get(name);
    if (value === null) continue;
    out[name] = maskHeaderValue(name, value).slice(
      0,
      HANDLER_RESPONSE_HEADER_MAX_CHARS,
    );
  }
  return out;
}

/**
 * What the handler answered, as an attempt stores it.
 *
 * The body is masked by the proxy's own rule (redactForStorage) rather than
 * a second one beside it, and masked BEFORE it is cut to the cap, so the cut
 * can never fall where the masking rule needs to see the whole value.
 * Bytes the read collected past the cap are decoded with the rest for the
 * same reason, then dropped by the cut.
 */
async function readHandlerResponse(
  res: Response,
): Promise<ForwardAttemptResponse> {
  const contentType = res.headers.get("content-type") ?? undefined;
  const headers = recordedHandlerHeaders(res.headers);
  const { bytes, complete } = await readCapped(
    res.body,
    HANDLER_RESPONSE_BODY_MAX_BYTES,
  );
  const answer = (body: string, truncated: boolean) => ({
    body,
    truncated,
    ...(contentType === undefined ? {} : { contentType }),
    headers,
  });

  if (bytes.byteLength === 0) return answer("", !complete);
  if (!isTextual(contentType)) return answer(NON_TEXT_BODY_PLACEHOLDER, false);

  // `stream: true` holds back a character the read stopped half way
  // through, instead of decoding it as a replacement character.
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes, {
    stream: !complete,
  });
  const masked = redactForStorage({
    path: "",
    requestBody: "",
    responseBody: text,
  }).responseBody;
  const shown = utf8Prefix(masked, HANDLER_RESPONSE_BODY_MAX_BYTES);
  const truncated = !complete || shown.length < masked.length;
  return answer(truncated ? `${shown}${TRUNCATED_SUFFIX}` : shown, truncated);
}

// ─── Unhappy delivery ────────────────────────────────────────────────────────
//
// PayPal's webhook delivery is at-least-once and unordered. PayPal Emulator's was
// neither: every simulated journey delivered each event exactly once, in the
// order it happened, so a handler with no de-duplication and a handler with
// perfect de-duplication behaved identically — and the difference only
// surfaced in production, as a double-shipped order or a subscription
// reactivated by a stale CANCELLED that arrived last.
//
// These modes make the three ways real delivery goes wrong reproducible:
//
//   duplicate      the same event, twice, with the SAME id — the redelivery
//                  PayPal makes when it is unsure the first one landed.
//   out-of-order   two events delivered in the reverse of the order they
//                  happened in.
//   delayed        one event held back, so it arrives after whatever the
//                  handler did next.
//
// https://developer.paypal.com/api/rest/webhooks/
//
// The fault cases (#359, FaultCase in lib/webhook-policy.ts) are the other
// half: a delivery that never arrives, a receiver cut off at a deadline, a
// stale transmission time, a tampered body and a forged signature. Each is
// one event, delivered at most once, so `deliveryOrder` treats them as it
// treats `normal`; what they change is the delivery itself
// (deliverFaultCase in lib/emulator/events.ts).

export type DeliveryMode =
  "normal" | "duplicate" | "out-of-order" | "delayed" | FaultCase;

export interface DeliveryOptions {
  mode?: DeliveryMode;
  /** How long `delayed` holds the delivery back. */
  delaySeconds?: number;
}

/**
 * The longest a delayed delivery can be held. A minute is past every
 * "surely the webhook arrived by now" assumption worth testing, and short
 * enough that a forgotten delivery still lands within one sitting.
 */
export const MAX_DELIVERY_DELAY_SECONDS = 60;

/**
 * The longest a `receiver-timeout` delivery waits. The ordinary ceiling, so a
 * fault case can shorten the wait but never leave a request open longer than
 * any other delivery does.
 */
export const MAX_RECEIVER_TIMEOUT_SECONDS = FORWARD_TIMEOUT_MS / 1000;

/**
 * A requested receiver deadline as whole seconds in [1, MAX]. Anything that
 * is not a finite number (the value arrives through a Server Action) gets the
 * Test Lab's default of 2s rather than a NaN deadline.
 */
export function receiverTimeoutSeconds(requested: number | undefined): number {
  const seconds =
    requested !== undefined && Number.isFinite(requested) ? requested : 2;
  return Math.min(
    MAX_RECEIVER_TIMEOUT_SECONDS,
    Math.max(1, Math.round(seconds)),
  );
}

/**
 * How far before the delivery a `stale-timestamp` delivery says it was
 * transmitted. An hour is well past any freshness window a handler would
 * choose.
 */
export const STALE_TRANSMISSION_AGE_MS = 60 * 60 * 1000;

/**
 * What actually goes over the wire, from what the caller asked to send.
 *
 * Pure, and separate from the POSTing, because the interesting part of an
 * unhappy delivery is the SEQUENCE: `duplicate` sends each item twice,
 * `out-of-order` sends them last-first, and every other mode sends them once in
 * order. Everything downstream — signing, storing, the attempt rows the
 * Webhooks feed shows — just walks the list this returns.
 */
export function deliveryOrder<T>(items: readonly T[], mode: DeliveryMode): T[] {
  if (mode === "duplicate") return items.flatMap((item) => [item, item]);
  if (mode === "out-of-order") return [...items].reverse();
  return [...items];
}

export interface ForwardResult {
  /** True when the app ACCEPTED the event (2xx). */
  ok: boolean;
  status: number | null;
  /** True when PayPal Emulator gave up waiting at the deadline. */
  timedOut: boolean;
  attempt: ForwardAttempt;
}

// ─── Forwards on the wire, until their attempt is stored (#1268) ─────────────
//
// A handler verifies a delivery WHILE it handles it: it calls
// verify-webhook-signature (or fetches the signing certificate), either
// before it answers or, the fast-ack shape, right after answering 2xx. In
// both cases the attempt is not stored yet, and for the first delivery of an
// emulator event neither is the row: the caller writes both once the forward
// has resolved. So the forward itself is what the verify call has to find,
// and this map is where it looks, from the moment the forward is sent until
// the store has written its attempt (stampFromAttempt in
// lib/webhook-store.ts releases it).
//
// Keyed by the transmission id the forward carries, the one id a postback
// repeats from the delivery's headers. Process-global like the emulator's
// idempotency cache (app/api/mock/[...path]/route.ts), because the handler's
// verify call arrives as a separate request to the same process.

/** One forward that has been sent and whose attempt is not stored yet. */
export interface InFlightForward {
  readonly transmissionId: string;
  /** The headers on the wire, PayPal's and PayPal Emulator's markers. */
  readonly headers: Readonly<Record<string, string>>;
  /** The exact body on the wire. */
  readonly rawBody: string;
  /**
   * The handler's postback verdict on this delivery, the latest call
   * winning, until the store writes it onto the delivery's row.
   */
  verdict: HandlerVerification | null;
  /** True once the handler answered (or the forward failed). */
  settled: boolean;
}

const globalForForwards = globalThis as unknown as {
  __paypalEmulatorInFlightForwards?: Map<string, InFlightForward>;
};

function inFlightForwardMap(): Map<string, InFlightForward> {
  return (globalForForwards.__paypalEmulatorInFlightForwards ??= new Map());
}

/** The forward whose attempt is not stored yet that carries this id. */
export function inFlightForward(
  transmissionId: string,
): InFlightForward | undefined {
  return inFlightForwardMap().get(transmissionId);
}

/** Every forward whose attempt is not stored yet. A handful at most. */
export function inFlightForwards(): InFlightForward[] {
  return [...inFlightForwardMap().values()];
}

/**
 * Drop a forward from the map once its attempt is stored, and only that
 * forward: a newer one with the same transmission id keeps its place.
 */
export function releaseInFlightForward(entry: InFlightForward): void {
  const forwards = inFlightForwardMap();
  if (forwards.get(entry.transmissionId) === entry) {
    forwards.delete(entry.transmissionId);
  }
}

/**
 * POST a delivery. `timeoutMs` is the deadline, FORWARD_TIMEOUT_MS unless a
 * `receiver-timeout` fault case asks for a shorter one, or the tunnel path
 * passes less because PayPal's acknowledgment window has less than that
 * left: the app's answer is what PayPal is told (lib/webhook-ingest.ts,
 * #345). Either way the request is aborted there, so nothing is left running
 * in the background.
 *
 * The deadline covers the whole exchange, the answer's body included: the
 * timer keeps running while the first HANDLER_RESPONSE_BODY_MAX_BYTES are
 * read. A status that arrived is never downgraded, though. A body that fails
 * or stalls past the deadline keeps the status, records the bytes that did
 * arrive and is marked truncated, and the attempt is neither an error nor a
 * timeout. `latencyMs` is still the time to the status, which is when the
 * handler answered.
 *
 * The attempt records which delivery went out, read from the headers that
 * went on the wire, so every path labels its attempts the same way and the
 * feed can tell PayPal's redelivery from the original and from a retry.
 *
 * The forward is findable by its transmission id (inFlightForward above)
 * from the moment it is sent until the store writes its attempt, so a
 * handler's postback before it answers, or right after a fast 2xx, is
 * parked on it. The verdict comes back on the attempt as
 * `handlerVerification`, and the store applies the latest one when it
 * writes the attempt (addAttempt and addEvent in lib/webhook-store.ts),
 * then releases the entry. A caller whose store write fails never gets
 * there, so the entry also removes itself FORWARD_TIMEOUT_MS after the
 * forward resolved. A second forward with the same transmission id replaces
 * the first in the map and is the one a verify call finds; each removes
 * only its own entry, as the emulator's idempotency reservations do.
 */
export async function forwardToApp(
  targetUrl: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number = FORWARD_TIMEOUT_MS,
): Promise<ForwardResult> {
  const transmissionId = headers["paypal-transmission-id"];
  if (!transmissionId) {
    return postDelivery(targetUrl, headers, body, timeoutMs);
  }
  const entry: InFlightForward = {
    transmissionId,
    headers,
    rawBody: body,
    verdict: null,
    settled: false,
  };
  inFlightForwardMap().set(transmissionId, entry);
  try {
    const result = await postDelivery(targetUrl, headers, body, timeoutMs);
    return entry.verdict
      ? {
          ...result,
          attempt: { ...result.attempt, handlerVerification: entry.verdict },
        }
      : result;
  } finally {
    entry.settled = true;
    // The fallback for a caller whose store write never reaches
    // stampFromAttempt; unref'd, so it never holds a process open.
    setTimeout(() => releaseInFlightForward(entry), FORWARD_TIMEOUT_MS).unref();
  }
}

/** The POST itself, and the attempt it records. */
async function postDelivery(
  targetUrl: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
): Promise<ForwardResult> {
  const start = Date.now();
  const sent: Pick<ForwardAttempt, "transmissionId" | "trigger"> = {
    ...(headers["paypal-transmission-id"]
      ? { transmissionId: headers["paypal-transmission-id"] }
      : {}),
    trigger: headers["x-paypal-emulator-retry"] ? "retry" : "delivery",
  };
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(targetUrl, {
      method: "POST",
      headers,
      body,
      cache: "no-store",
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timeoutId);
    // The signal, not the error text, says whether the deadline fired: a
    // transport error that merely mentions "abort" is not a timeout.
    const timedOut = controller.signal.aborted;
    const error = timedOut
      ? `Request timed out after ${Number((timeoutMs / 1000).toFixed(1))}s`
      : err instanceof Error
        ? err.message
        : "Network error";
    return {
      ok: false,
      status: null,
      timedOut,
      attempt: {
        timestamp: nowIso(),
        targetUrl,
        status: null,
        latencyMs: Date.now() - start,
        error,
        ...sent,
      },
    };
  }

  const latencyMs = Date.now() - start;
  const response = await readHandlerResponse(res);
  clearTimeout(timeoutId);
  return {
    ok: res.ok,
    status: res.status,
    timedOut: false,
    attempt: {
      timestamp: nowIso(),
      targetUrl,
      status: res.status,
      latencyMs,
      ...sent,
      response,
    },
  };
}

/**
 * Build the forward headers: content-type, PayPal's signature headers passed
 * through so the app can verify the delivery itself, plus PayPal Emulator's markers.
 *
 * `x-paypal-emulator-webhook-id` states the endpoint id the delivery was SIGNED as.
 * PayPal's certificate scheme signs that id and sends no header for it, so a
 * receiver has no way to learn it from the wire: an emulator delivery states
 * it in its own source headers, and a real PayPal one arrives with nothing.
 * `verificationWebhookId` is the id PayPal Emulator resolved and stored for that
 * delivery (`ReceivedEvent.verificationWebhookId`), so passing it closes the
 * gap for tunnel traffic without the developer configuring anything.
 *
 * The stored id WINS over a source header. They can only disagree when a
 * sender made up an `x-paypal-emulator-webhook-id`, and the stored one is the id
 * PayPal Emulator checked the delivery against, whatever verdict that produced.
 *
 * It is per delivery, never the currently registered endpoint: the id is
 * inside the signature, so re-stating a newer registration on an older
 * delivery would turn a valid signature into a forgery.
 *
 * Required, not defaulted: every caller has to answer for the id, so a new
 * forwarding path cannot omit it by accident. `null` is the honest answer
 * where PayPal Emulator has none, which is a polled event and a row stored before
 * the id was recorded.
 */
export function buildForwardHeaders(
  source: Record<string, string>,
  extra: Record<string, string>,
  verificationWebhookId: string | null,
): Record<string, string> {
  const webhookId =
    verificationWebhookId ?? source["x-paypal-emulator-webhook-id"];
  return {
    "content-type": source["content-type"] ?? "application/json",
    "paypal-transmission-id": source["paypal-transmission-id"] ?? "",
    "paypal-transmission-sig": source["paypal-transmission-sig"] ?? "",
    "paypal-transmission-time": source["paypal-transmission-time"] ?? "",
    "paypal-cert-url": source["paypal-cert-url"] ?? "",
    "paypal-auth-algo": source["paypal-auth-algo"] ?? "",
    ...(webhookId ? { "x-paypal-emulator-webhook-id": webhookId } : {}),
    "x-paypal-emulator-forwarded": "1",
    ...extra,
  };
}
