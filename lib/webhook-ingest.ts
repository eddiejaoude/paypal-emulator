import "server-only";
import { type NextRequest, NextResponse } from "next/server";
import {
  getForwardUrl,
  getUnverifiedForwardOverride,
  isOffline,
} from "@/lib/env";
import {
  hasStoredCredentials,
  readCredentialProfiles,
} from "@/lib/state-store";
import { SET_FORWARD_TARGET_NEXT_STEP } from "@/lib/mode-copy";
import {
  addEventIfNew,
  addAttempt,
  findEventsByPayloadId,
  getEvent,
  payloadEventId,
  resolvePendingVerification,
  setProcessed,
  type ReceivedEvent,
} from "@/lib/webhook-store";
import {
  decideForward,
  FORWARD_BLOCK_REASONS,
  UNVERIFIED_FORWARD_ENV,
  type DeliveryOrigin,
  type EventVerification,
  type ForwardBlockReason,
  type ForwardDecision,
  type ProcessRecord,
} from "@/lib/webhook-policy";
import {
  emitTransfer,
  eventBus,
  REFRESH_UI,
  WEBHOOK_RECEIVED,
} from "@/lib/event-bus";
import {
  getPayPalToken,
  getPayPalTokenForProfile,
  verifyPayPalWebhookSignature,
} from "@/lib/paypal-api";
import { getRegisteredTunnelWebhook } from "@/lib/tunnel";
import {
  forwardToApp,
  buildForwardHeaders,
  FORWARD_TIMEOUT_MS,
} from "@/lib/forward";
import { processWebhookEvent } from "@/lib/webhook-processing";
import {
  isEmulatorCertUrl,
  isPayPalEmulatorTransmissionId,
  PAYPAL_AUTH_ALGO,
  verifyCertDelivery,
  verifyRawDelivery,
} from "@/lib/emulator/signature";
import { EMULATOR_WEBHOOK_ID } from "@/lib/emulator/cert";
import { jsonError } from "@/lib/api-error";
import { nowIso } from "@/lib/now";

/**
 * PayPal Emulator webhook proxy.
 *
 * PayPal sends events here (via the Cloudflare tunnel). PayPal Emulator:
 *   1. Stores the raw payload + headers in the environment's SQLite file
 *      (persisted). One row per PayPal EVENT id, enforced by a UNIQUE index
 *      rather than by a look-before-insert two concurrent redeliveries could
 *      both pass; the transmission id stays the primary key underneath. A
 *      later attempt of a stored event is never stored or processed again,
 *      but a verified one is relayed again (see redelivery).
 *   2. Establishes what the delivery IS (see resolveVerification), on a
 *      5-second budget: PayPal wants its 2xx inside ~30s, and no answer in
 *      that window is the recoverable pending state, not a verdict.
 *   3. Forwards it to PAYPAL_EMULATOR_FORWARD_URL — only if the forward policy allows
 *      it (lib/webhook-policy.ts). A tunnel delivery's forward is awaited
 *      inside ACKNOWLEDGMENT_WINDOW_MS, because the developer's handler's
 *      answer is what PayPal is told (#345); a loopback one is queued.
 *   4. Logs every attempt (status + latency) for the Webhooks UI.
 *   5. Answers PayPal with what happened to the event (#345):
 *        200  the handler accepted it, or there was nothing to forward to,
 *             or the delivery settled as rejected (failed, or terminally
 *             unverified): nothing a retry could change.
 *        502  the handler refused it, timed out, or could not be reached,
 *             so PayPal redelivers on its own schedule and the redelivery
 *             is relayed again. PayPal's retries are the recovery path.
 *        503  PayPal Emulator could not finish in time: verification is pending
 *             (see redelivery), or too little of the window was left to
 *             give the handler MIN_FORWARD_BUDGET_MS.
 *      UI-driven actions use the other methods: PUT re-forwards, PATCH
 *      re-verifies a held delivery.
 *
 * "Received", "verified", "forwarded" and "processed" are INDEPENDENT states.
 * A delivery can be received and rejected; received, forwarded and refused by
 * the handler; or verified and never forwarded. Nothing here reports one as
 * another.
 *
 * Fail-closed rules for the internet-facing path:
 *   • A request carrying a non-loopback `Origin` is refused outright — see
 *     forbiddenOrigin. It is never classified as a local delivery.
 *   • Tunnel-origin deliveries are refused outright when PayPal Emulator has no
 *     registered tunnel webhook — with nothing registered, nothing legitimate
 *     can be arriving, so anything that does is forged.
 *   • A delivery PayPal Emulator could not authenticate is NOT relayed to the
 *     developer's app. PayPal Emulator stores it, shows it with the rejection reason,
 *     and stops there: passing a forged payload on with a "couldn't check
 *     this" header would make PayPal Emulator the attacker's delivery mechanism.
 *   • PayPal Emulator only acts on (mutates its tables for) events whose signature
 *     PayPal confirmed.
 */

/**
 * The only internet-reachable route (via the tunnel), so inbound bodies are
 * untrusted. Real PayPal webhook payloads are a few KB; 1MB is far above any
 * legitimate delivery and stops a flood of large bodies filling the local DB.
 */
export const MAX_BODY_BYTES = 1_000_000;

/**
 * Read the request body with the size limit enforced BEFORE buffering:
 * a declared Content-Length over the cap is rejected without reading at all,
 * and a chunked body is aborted mid-stream the moment it exceeds the cap —
 * an oversized body never occupies memory in full. Returns null when over
 * the limit.
 */
export async function readBodyCapped(
  req: NextRequest,
  maxBytes: number,
): Promise<string | null> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return null;

  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * The stored profile whose PayPal app owns webhook endpoint `webhookId`, or
 * null when nothing says: the one rule verification, re-verify and processing
 * (processStored) all ask PayPal by, so they cannot drift apart (#837, #840).
 *
 * A webhook endpoint lives inside one PayPal app, and only that app can be
 * asked about a signature for it: verifying the owner's `webhook_id` with the
 * active profile's token made PayPal answer FAILURE for every genuine
 * delivery, so each one was recorded as a signature failure and never
 * forwarded while the header showed a healthy tunnel.
 *
 * `recorded` is the owner stored on the delivery's row at receipt, and wins:
 * a held delivery can outlive the registration that received it, and
 * `getRegisteredTunnelWebhook()` only knows the current one. Otherwise the
 * current registration answers when it is that endpoint. Null for the seeded
 * PAYPAL_EMULATOR_TUNNEL_WEBHOOK_ID, which records no owner, and for a row stored
 * before owners were recorded whose endpoint is no longer registered; both
 * are asked about as the active profile.
 *
 * That fallback is safe for a re-verify because of where rows LIVE, not
 * because of how they are verified: the receive route writes a tunnel
 * delivery into its owner's database file (app/api/webhooks/paypal/route.ts)
 * and `getEvent` reads the active profile's file (`envForDataSource`,
 * lib/state-store.ts), so any row with no recorded owner that a re-verify
 * can see was filed under the active profile. The same routing is why the
 * "owner no longer stored" refusal in `reverifyDelivery` is a guard rather
 * than a state the Webhooks page normally reaches.
 */
function webhookOwner(
  webhookId: string,
  recorded: string | null,
): string | null {
  if (recorded) return recorded;
  const registered = getRegisteredTunnelWebhook();
  return registered?.id === webhookId ? registered.profileId : null;
}

/**
 * Establish what a delivery is. The check depends on where it came from, and
 * the two paths must never be swapped:
 *
 *   tunnel — internet-reachable, so ONLY PayPal's verify-webhook-signature
 *            counts. PayPal Emulator's offline signing key is published (SECURITY.md)
 *            and the emulator's certificate is served to anyone who asks, so
 *            a locally-signed tunnel delivery proves nothing: anyone could
 *            have signed it. Never checked against either local scheme.
 *   local  — reached loopback, which already implies access to this machine.
 *            Two local schemes, tried in that order:
 *              • the CERTIFICATE scheme, when PAYPAL-CERT-URL names the
 *                emulator's cert route — what every emulator and simulator
 *                delivery now carries, verified exactly as a handler would;
 *              • the offline HMAC, for the deliveries PayPal Emulator signs without a
 *                certificate (poll-mode forwards, replayed samples).
 *            So tampering with either is caught, and the untampered ones stop
 *            being reported as "unverified". Anything else local — a replayed
 *            real PayPal delivery, a hand-rolled curl — carries no signature
 *            PayPal Emulator can check and stays "unverified".
 */
export async function resolveVerification(opts: {
  origin: DeliveryOrigin;
  tunnelWebhookId: string | null;
  /**
   * The profile that owns `tunnelWebhookId`, as the caller already knows it:
   * the owner recorded with the stored row for another attempt of a stored
   * event, or the current registration's for a new delivery. Null falls back
   * to the registration lookup in webhookOwner.
   */
  tunnelWebhookOwner: string | null;
  transmissionId: string;
  headers: Record<string, string>;
  rawBody: string;
  /**
   * Timeout and retry budget for PayPal's verify-webhook-signature call —
   * see verifyPayPalWebhookSignature. Bounds how long an answer may take.
   */
  verifyBudget?: { timeoutMs?: number; retries?: number };
  /**
   * Whether this delivery is even a candidate for the pending state — see
   * isPlausiblySigned. Garbage without signature headers is answered
   * definitively, never held.
   */
  recoverable: boolean;
}): Promise<EventVerification> {
  if (opts.origin === "tunnel") {
    // Needs the id of the endpoint PayPal delivered to — the tunnel's
    // auto-registered webhook. With no stored sandbox profile, or while
    // offline, there is no way to ask PayPal, and no retry will change that,
    // so the delivery is terminally unverified (and unrelayed) rather than
    // held.
    if (!opts.tunnelWebhookId) return "unverified";
    if (!hasStoredCredentials() || (await isOffline())) return "unverified";
    let status;
    try {
      // Asked as the app that OWNS the endpoint, not as the active profile:
      // see webhookOwner.
      const owner = webhookOwner(opts.tunnelWebhookId, opts.tunnelWebhookOwner);
      const token = owner
        ? await getPayPalTokenForProfile(owner)
        : await getPayPalToken();
      status = await verifyPayPalWebhookSignature(
        token,
        opts.tunnelWebhookId,
        opts.headers,
        opts.rawBody,
        // Not on API Requests: nobody clicked anything, and the verdict is
        // on the event this delivery becomes (#1239).
        { ...opts.verifyBudget, record: false },
      );
    } catch {
      // Token exchange failed — no verdict, same as an unreachable API.
      status = "UNAVAILABLE" as const;
    }
    if (status === "SUCCESS") return "verified";
    if (status === "FAILURE") return "failed";
    // PayPal refused the QUESTION (400/422): the signature values are junk it
    // will not even evaluate. Terminal — the identical question draws the
    // identical refusal — so it settles as unverified rather than being held.
    // This is the second half of the DoS guard: isPlausiblySigned stops
    // signature-LESS garbage from being held, and this stops garbage wearing
    // junk signature values from being held via PayPal's 400.
    if (status === "REJECTED") return "unverified";
    // No answer from PayPal. For a plausibly-signed delivery that is a
    // temporary condition, not a verdict: hold it and ask for a redelivery.
    return opts.recoverable ? "verification-pending" : "unverified";
  }

  // The certificate scheme signs the webhook id, which PayPal sends no header
  // for: an emulator delivery states it in x-paypal-emulator-webhook-id. Reading it
  // back is safe precisely BECAUSE it is signed — an altered id cannot verify
  // against the delivery's signature, it can only make the check fail.
  if (
    isEmulatorCertUrl(opts.headers["paypal-cert-url"] ?? "") &&
    (opts.headers["paypal-auth-algo"] ?? "") === PAYPAL_AUTH_ALGO
  ) {
    return verifyCertDelivery({
      transmissionId: opts.transmissionId,
      transmissionTime: opts.headers["paypal-transmission-time"] ?? "",
      transmissionSig: opts.headers["paypal-transmission-sig"] ?? "",
      webhookId:
        opts.headers["x-paypal-emulator-webhook-id"] ?? EMULATOR_WEBHOOK_ID,
      rawBody: opts.rawBody,
    })
      ? "paypal-emulator-signed"
      : "failed";
  }

  if (!isPayPalEmulatorTransmissionId(opts.transmissionId)) return "unverified";
  return verifyRawDelivery({
    transmissionId: opts.transmissionId,
    transmissionTime: opts.headers["paypal-transmission-time"] ?? "",
    transmissionSig: opts.headers["paypal-transmission-sig"] ?? "",
    rawBody: opts.rawBody,
  })
    ? "paypal-emulator-signed"
    : "failed";
}

/**
 * The headers PayPal signs every genuine delivery with. All five are needed
 * to even ASK verify-webhook-signature a meaningful question.
 */
const SIGNATURE_HEADERS = [
  "paypal-transmission-id",
  "paypal-transmission-time",
  "paypal-transmission-sig",
  "paypal-cert-url",
  "paypal-auth-algo",
] as const;

/**
 * Gate for the pending state: only a delivery that LOOKS like a real signed
 * PayPal event may be held for re-verification.
 *
 * Without this, any internet sender could post signature-less junk at the
 * tunnel during a PayPal outage and have PayPal Emulator answer 503 forever, growing an
 * unresolvable queue behind a retryable status. Unsigned garbage gets a
 * definitive answer (unverified → blocked) and a 2xx, so it is stored once,
 * never forwarded, and never retried at us.
 */
export function isPlausiblySigned(
  headers: Record<string, string>,
  bodyParsed: boolean,
): boolean {
  if (!bodyParsed) return false;
  return SIGNATURE_HEADERS.every((h) => (headers[h] ?? "").trim().length > 0);
}

export interface ForwardStoredOpts {
  rowId: string;
  headers: Record<string, string>;
  rawBody: string;
  verification: EventVerification;
  decision: ForwardDecision;
  /**
   * The endpoint id this delivery was signed as, as stored on the row. Not
   * optional: every forwarding path has to answer for it, or a receiver that
   * verifies for itself gets the first delivery and not the retry (#343).
   * null for an emulator delivery, whose source headers already state it.
   */
  verificationWebhookId: string | null;
  /**
   * How long the app gets to answer. Defaults to FORWARD_TIMEOUT_MS; the
   * tunnel path passes what is left of ACKNOWLEDGMENT_WINDOW_MS when that
   * is less (see relayToApp).
   */
  timeoutMs?: number;
}

/** Forward a stored delivery to the app and record the attempt. */
export async function forwardStored(opts: ForwardStoredOpts): Promise<boolean> {
  const forwardUrl = getForwardUrl();
  if (!forwardUrl || !opts.decision.forward) return false;
  const result = await forwardToApp(
    forwardUrl,
    buildForwardHeaders(
      opts.headers,
      {
        "x-paypal-emulator-signature-verification": opts.verification,
        // A relayed-despite-rejection delivery says so on the wire, so a
        // handler can refuse it even if the developer forgot the flag is on.
        ...(opts.decision.overridden
          ? {
              "x-paypal-emulator-forward-override":
                opts.decision.blockReason ?? "",
            }
          : {}),
      },
      opts.verificationWebhookId,
    ),
    opts.rawBody,
    opts.timeoutMs,
  );
  await addAttempt(opts.rowId, result.attempt);
  // The attempt needs a nudge of its own. The receive path broadcasts
  // WEBHOOK_RECEIVED when the delivery is STORED, before this forward's
  // outcome exists (a loopback forward is fire-and-forget from there, see
  // queueForwardStored, and a tunnel one still takes the handler's time), so
  // its outcome lands on the row after that broadcast has been and gone.
  // Without this, a journey page showing the handler step sits on "waiting"
  // until some unrelated nudge happens along, and the developer refreshes by
  // hand to see a result PayPal Emulator already had (#444).
  eventBus.emit(REFRESH_UI);
  return result.ok;
}

/**
 * Start a loopback delivery's forward WITHOUT waiting for it, and report
 * whether one was started. A loopback caller (curl, a script) is not PayPal:
 * nothing redelivers on a non-2xx, so there is no answer worth holding its
 * request open for. The attempt lands on the row when it completes, and the
 * Webhooks feed shows it either way, including a failure, which is exactly
 * what the UI retry is for. Tunnel deliveries use relayToApp instead.
 */
export function queueForwardStored(opts: ForwardStoredOpts): boolean {
  if (!getForwardUrl() || !opts.decision.forward) return false;
  void forwardStored(opts).catch(() => undefined);
  return true;
}

/**
 * How long a tunnel delivery may take to answer, measured from arrival.
 *
 * PayPal counts an attempt it gets no answer to within roughly 30 seconds as
 * failed and redelivers it; 25 leaves room for the tunnel and the network on
 * either side. The 5-second verification budget and FORWARD_TIMEOUT_MS
 * normally keep a delivery near 10 seconds, so the window only bites when
 * something before the forward (a slow token exchange, say) has already
 * spent most of it.
 */
export const ACKNOWLEDGMENT_WINDOW_MS = 25_000;

/**
 * The least time worth giving a handler. Below this a forward cannot be
 * answered, and its attempt would read "timed out" and blame a handler that
 * never had a chance, so relayToApp leaves the attempt to PayPal's
 * redelivery instead.
 */
export const MIN_FORWARD_BUDGET_MS = 1_000;

/**
 * Relay one tunnel attempt to the developer's app and answer PayPal with
 * what the app did with it (#345): 200 when it accepted the event (or there
 * was nothing to forward to, or the policy blocked the forward), 502 when it
 * refused, timed out, or could not be reached. A 502 is how PayPal learns
 * the event was not handled, so its documented retries (up to 25 over three
 * days) are what recover a failing handler, on PayPal's schedule rather than
 * one PayPal Emulator made up.
 *
 * Bounded: the forward gets FORWARD_TIMEOUT_MS or whatever is left of the
 * window, whichever is less. With less than MIN_FORWARD_BUDGET_MS left, it
 * does not start at all and PayPal gets a 503: the row is stored, verified
 * and visibly unforwarded, and PayPal's redelivery relays it. #17's rule
 * stands, restated: a hung handler can delay the answer by at most the
 * forward timeout, never past PayPal's window.
 */
async function relayToApp(
  opts: ForwardStoredOpts,
  ackDeadlineEpochMs: number,
  body: Record<string, unknown>,
): Promise<NextResponse> {
  if (!getForwardUrl() || !opts.decision.forward) {
    return NextResponse.json(body, { status: 200 });
  }
  // Bounded twice: never longer than FORWARD_TIMEOUT_MS, never past the
  // acknowledgment deadline, which ACKNOWLEDGMENT_WINDOW_MS keeps under
  // PayPal's roughly 30 seconds.
  const forwardBudgetMs = Math.min(
    FORWARD_TIMEOUT_MS,
    ackDeadlineEpochMs - Date.now(),
  );
  if (forwardBudgetMs < MIN_FORWARD_BUDGET_MS) {
    console.warn(
      `[paypal-emulator] Not forwarding ${opts.rowId} on this attempt: less than ` +
        `${MIN_FORWARD_BUDGET_MS / 1000}s of PayPal's acknowledgment window ` +
        "was left for your handler. PayPal will redeliver it.",
    );
    return NextResponse.json(body, {
      status: 503,
      headers: { "Retry-After": "60" },
    });
  }
  const accepted = await forwardStored({
    ...opts,
    timeoutMs: forwardBudgetMs,
  });
  return NextResponse.json(body, { status: accepted ? 200 : 502 });
}

/**
 * The stored row this delivery is another attempt of, if any.
 *
 * Matched against ALL rows sharing the event id in the body, not just the
 * oldest: an older imposter row wearing this id must not shadow the row this
 * attempt actually belongs to. The match is byte equality of the body and
 * nothing else. A different payload claiming the same event id is somebody
 * else's and must not touch the stored row, while the per-attempt signature
 * headers are EXPECTED to differ (PayPal re-signs each attempt), as are the
 * certificate and algorithm, because a certificate rotation between two
 * attempts of one event must not make the second look like a new delivery.
 */
async function storedAttemptOf(
  rawBody: string,
): Promise<ReceivedEvent | undefined> {
  const eventId = payloadEventId(rawBody);
  const candidates = eventId ? await findEventsByPayloadId(eventId) : [];
  return candidates.find((c) => c.rawBody === rawBody);
}

/**
 * Apply a verified event to PayPal Emulator's own tables, recording the outcome as an
 * explicit true/false with its reason. Fire-and-forget: the delivery is
 * already stored, and PayPal Emulator's own processing has no time bound and is not
 * PayPal's concern, so it must not stall the acknowledgment. The handler's
 * answer is the one thing that does wait, bounded (see relayToApp).
 *
 * A throw is logged with the row id and event type, never the body, and
 * recorded as "failed"; the drawer points at this log line by that id. A
 * failure to record the outcome is logged too: there is nobody to rethrow to.
 *
 * `owner` is the profile the delivery was verified as (webhookOwner), null
 * for the active profile: any PayPal read the processing needs, such as a
 * plan PayPal Emulator has not synced, asks as that same app, because it is the app
 * the delivery's subscriptions live in.
 */
export function processStored(
  rowId: string,
  eventType: string,
  rawBody: string,
  owner: string | null,
) {
  processWebhookEvent(
    eventType,
    rawBody,
    owner ? () => getPayPalTokenForProfile(owner) : getPayPalToken,
  )
    .catch((error: unknown): ProcessRecord => {
      console.warn(
        "[paypal-emulator] webhook processing failed",
        { rowId, eventType },
        error,
      );
      return { outcome: "failed" };
    })
    .then((record) => setProcessed(rowId, record))
    .catch((error: unknown) => {
      console.warn(
        "[paypal-emulator] could not record webhook processing outcome",
        { rowId },
        error,
      );
    });
}

/** One line per refusal (or bypassed refusal) in the server log. */
export function logForwardDecision(
  transmissionId: string,
  eventType: string,
  reason: ForwardBlockReason,
  overridden: boolean,
): void {
  const what = `${eventType} (${transmissionId})`;
  if (overridden) {
    console.warn(
      `[paypal-emulator] FORWARDING REJECTED WEBHOOK ${what}: ${FORWARD_BLOCK_REASONS[reason]} ` +
        `Relayed anyway because ${UNVERIFIED_FORWARD_ENV}=true. Development only.`,
    );
    return;
  }
  console.warn(
    `[paypal-emulator] Not forwarding ${what}: ${FORWARD_BLOCK_REASONS[reason]} ` +
      `Inspect it on /dashboard/webhooks.`,
  );
}

/**
 * Another attempt of an event PayPal Emulator already has a row for.
 *
 * Three cases, by what the row already is:
 *
 *   1. VERIFIED. The attempt reaches the app, as it would with no PayPal Emulator in
 *      between, and the app's answer is what PayPal is told (relayToApp).
 *      That is what lets a handler's de-duplication meet PayPal's real
 *      redeliveries, and what lets PayPal's retries recover a handler that
 *      failed the first time (#345). It is relayed with its OWN signature
 *      headers, so it is verified for itself first: the body matching a
 *      verified event says nothing about the headers riding with it. An
 *      attempt that does not verify is acknowledged and dropped; one PayPal
 *      could not be asked about gets a 503 so PayPal tries again. Nothing is
 *      stored again and PayPal Emulator does not process the event again.
 *   2. Rejected (failed, or terminally unverified). Acknowledged and nothing
 *      else: no redelivery can make it forwardable.
 *   3. HELD for verification. This attempt resolves it: if PayPal now answers
 *      SUCCESS the row is promoted, processed, and the attempt relayed; if
 *      FAILURE, it becomes terminally failed; if there is still no answer,
 *      PayPal Emulator keeps holding and asks for another redelivery.
 *
 * PayPal Emulator's side stays once per event under concurrency: the conditional
 * UPDATE in resolvePendingVerification means only one concurrent attempt can
 * promote the row, so only one processes it. Every verified attempt is
 * relayed, the losers included, because PayPal would have delivered each of
 * them. Not once ACROSS A CRASH: if PayPal Emulator dies between the promotion and the
 * forward, the row is left verified and unforwarded, visible in the UI with
 * retry available, and PayPal, which never got its 2xx, redelivers it.
 */
export async function redelivery(opts: {
  existing: ReceivedEvent;
  verification: EventVerification;
  eventType: string;
  headers: Record<string, string>;
  rawBody: string;
  /** When PayPal's answer is due, epoch ms: see ACKNOWLEDGMENT_WINDOW_MS. */
  ackDeadlineEpochMs: number;
}): Promise<NextResponse> {
  const {
    existing,
    verification,
    eventType,
    headers,
    rawBody,
    ackDeadlineEpochMs,
  } = opts;
  const relay = (body: Record<string, unknown>) =>
    relayToApp(
      {
        rowId: existing.id,
        headers,
        rawBody,
        verification: "verified",
        decision: decideForward({ verification: "verified", origin: "tunnel" }),
        // The row's own id, not the current registration: this attempt
        // carries the signature the stored endpoint issued.
        verificationWebhookId: existing.verificationWebhookId ?? null,
      },
      ackDeadlineEpochMs,
      body,
    );

  if (existing.verification === "verified") {
    if (verification === "verified") {
      return relay({ received: true, duplicate: true });
    }
    if (verification === "verification-pending") {
      return NextResponse.json(
        { received: true, duplicate: true, verification },
        { status: 503, headers: { "Retry-After": "60" } },
      );
    }
    console.warn(
      `[paypal-emulator] Not relaying another attempt of ${eventType} (${existing.id}): ` +
        `its own signature came back ${verification}. The stored event is unchanged.`,
    );
    return NextResponse.json(
      { received: true, duplicate: true },
      { status: 200 },
    );
  }

  if (existing.verification !== "verification-pending") {
    // Rejected already. Acknowledge so PayPal stops, and touch nothing.
    return NextResponse.json(
      { received: true, duplicate: true },
      { status: 200 },
    );
  }

  if (verification === "verified") {
    const won = await resolvePendingVerification(existing.id, {
      verification: "verified",
      blockReason: null,
      // The attempt that verified carries its own transmission id, time and
      // signature — store those, so a later re-forward sends headers the
      // developer's handler can verify against PayPal itself.
      headers,
    });
    if (won) {
      processStored(
        existing.id,
        eventType,
        rawBody,
        existing.verificationWebhookId
          ? webhookOwner(
              existing.verificationWebhookId,
              existing.verificationProfileId ?? null,
            )
          : null,
      );
      eventBus.emit(WEBHOOK_RECEIVED);
      emitTransfer({ kind: "webhook", direction: "inbound", outcome: "ok" });
      console.warn(
        `[paypal-emulator] Verification recovered for ${eventType} (${existing.id}): ` +
          `PayPal confirmed the signature on redelivery.`,
      );
    } else if ((await getEvent(existing.id))?.verification !== "verified") {
      // A concurrent attempt settled the row some other way first. This
      // attempt verified, but the row it would be relayed as is not.
      return NextResponse.json(
        { received: true, verification: "verified", recovered: false },
        { status: 200 },
      );
    }
    return relay({ received: true, verification: "verified", recovered: won });
  }

  if (verification === "failed") {
    // A FAILURE verdict on a matching redelivery is trusted and settles the
    // row. Accepted trade: someone who knows the held delivery's EXACT body
    // bytes could replay it with a junk signature, draw FAILURE, and settle
    // the row before PayPal's genuine retry (which then acks as a duplicate).
    // Only the original sender can know those bytes, so the capability adds
    // nothing an attacker doesn't already have — and a mistaken settle stays
    // visible in the UI rather than being forwarded.
    await resolvePendingVerification(existing.id, {
      verification: "failed",
      blockReason: "signature-failed",
      headers,
    });
    eventBus.emit(WEBHOOK_RECEIVED);
    return NextResponse.json(
      { received: true, verification: "failed" },
      { status: 200 },
    );
  }

  // Still no verdict — keep holding and ask PayPal to try again.
  return NextResponse.json(
    { received: true, verification: "verification-pending" },
    { status: 503, headers: { "Retry-After": "60" } },
  );
}

export async function handleDelivery(
  req: NextRequest,
  tunnelWebhookId: string | null,
  origin: DeliveryOrigin,
): Promise<NextResponse> {
  // PayPal's clock starts when the request arrives, not when PayPal Emulator is ready
  // to forward it.
  const ackDeadlineEpochMs = Date.now() + ACKNOWLEDGMENT_WINDOW_MS;
  const rawBody = await readBodyCapped(req, MAX_BODY_BYTES);
  if (rawBody === null) {
    return jsonError(
      413,
      "PAYPAL_EMULATOR_PAYLOAD_TOO_LARGE",
      `A webhook delivery may not exceed ${MAX_BODY_BYTES} bytes. Real ` +
        "PayPal payloads are a few KB.",
    );
  }

  // Capture all PayPal-specific headers
  const headers: Record<string, string> = {};
  req.headers.forEach((value, key) => {
    headers[key] = value;
  });

  // Parse event type from body — fail gracefully if malformed
  let eventType = "UNKNOWN";
  let bodyParsed = false;
  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    bodyParsed = true;
    if (typeof parsed.event_type === "string") eventType = parsed.event_type;
  } catch {
    // keep UNKNOWN
  }

  const transmissionId =
    req.headers.get("paypal-transmission-id") ??
    `paypal-emulator-${Date.now()}`;

  // ── Is this another attempt of an event PayPal Emulator already has? ─────────────
  // PayPal redelivers any event it did not get a 2xx for: one held for
  // verification, one the developer's handler refused, and occasionally one
  // that was fine. Keyed on the event id in the BODY, the identifier that
  // survives across attempts (see storedAttemptOf).
  //
  // Looked up BEFORE asking PayPal anything: a redelivery of a REJECTED event
  // needs no verification call at all, since nothing it says can make the
  // event forwardable, so a redelivery storm of one cannot become a storm of
  // verify-webhook-signature calls. A verified event's redelivery does cost
  // one, because it is relayed under its own signature (see redelivery), and
  // only a sender holding a verified event's exact bytes can cause it.
  let known: ReceivedEvent | undefined;
  if (origin === "tunnel") {
    const existing = await storedAttemptOf(rawBody);
    if (
      existing &&
      existing.verification !== "verified" &&
      existing.verification !== "verification-pending"
    ) {
      return NextResponse.json(
        { received: true, duplicate: true },
        { status: 200 },
      );
    }
    known = existing;
  }

  // Whose app the endpoint lives in, decided once, so a new delivery is
  // verified as the same profile it is recorded with (webhookOwner).
  const tunnelWebhookOwner = known
    ? (known.verificationProfileId ?? null)
    : origin === "tunnel" && tunnelWebhookId
      ? webhookOwner(tunnelWebhookId, null)
      : null;

  const verification = await resolveVerification({
    origin,
    // Another attempt is asked about with the endpoint the STORED row was
    // verified against, the same rule reverifyDelivery follows. The current
    // registration would be a different question about the same bytes: the
    // webhook id is inside the signature, so a tunnel that re-registered
    // between the two attempts would make PayPal answer FAILURE for a
    // genuine event, and the id PayPal Emulator then forwards would not be the one it
    // checked.
    tunnelWebhookId: known?.verificationWebhookId ?? tunnelWebhookId,
    tunnelWebhookOwner,
    transmissionId,
    headers,
    rawBody,
    recoverable: isPlausiblySigned(headers, bodyParsed),
    // PayPal drops the connection and redelivers if it does not get a 2xx
    // within ~30 seconds, and the slowest case is exactly the one that ends
    // in UNAVAILABLE. One attempt, 5 seconds: no answer inside that budget
    // is already the recoverable pending state, which the 503 + Retry-After
    // below turns into a redelivery PayPal Emulator can resolve properly. The
    // re-verify PATCH path keeps the client's generous defaults — it answers
    // to an operator watching a button, not to PayPal's clock.
    verifyBudget: { timeoutMs: 5000, retries: 0 },
  });

  if (known) {
    return redelivery({
      existing: known,
      verification,
      eventType,
      headers,
      rawBody,
      ackDeadlineEpochMs,
    });
  }

  // What may leave PayPal Emulator is decided ONCE, here, and recorded on the event.
  const decision = decideForward({
    verification,
    origin,
    overrideActive: getUnverifiedForwardOverride(),
  });

  const event: ReceivedEvent = {
    id: transmissionId,
    type: eventType,
    receivedAt: nowIso(),
    headers,
    rawBody,
    forwarded: false,
    attempts: [],
    verification,
    origin,
    // Which endpoint id PayPal delivered to, and the profile whose app owns
    // it, so a held delivery can be re-verified against the same endpoint
    // as the same app later.
    verificationWebhookId: origin === "tunnel" ? tunnelWebhookId : null,
    verificationProfileId: tunnelWebhookOwner,
    forwardBlockReason: decision.blockReason,
    // Tracked from here on: an explicit false, never the NULL that means
    // "this row predates processing tracking".
    processed: false,
  };

  // Persist BEFORE forwarding. The transmission id is attacker-controllable,
  // so a replayed or colliding id must never overwrite the stored original —
  // and a replay must not trigger a second forward or processing pass.
  const isNew = await addEventIfNew(event);
  if (!isNew) {
    // Lost the insert to a concurrent attempt of the SAME event, which found
    // no row when this one looked: handled as the redelivery it is, so both
    // attempts reach the app and PayPal Emulator still stores and processes once. A
    // colliding transmission id on different bytes has no stored attempt and
    // is acknowledged and dropped.
    const twin =
      origin === "tunnel" ? await storedAttemptOf(rawBody) : undefined;
    if (twin) {
      return redelivery({
        existing: twin,
        verification,
        eventType,
        headers,
        rawBody,
        ackDeadlineEpochMs,
      });
    }
    return NextResponse.json({ received: true, duplicate: true });
  }

  if (decision.blockReason) {
    logForwardDecision(
      transmissionId,
      eventType,
      decision.blockReason,
      decision.overridden,
    );
  }

  // Notify all connected SSE clients so the UI updates without polling
  eventBus.emit(WEBHOOK_RECEIVED);
  emitTransfer({ kind: "webhook", direction: "inbound", outcome: "ok" });

  // Act on the event only when PayPal confirmed the signature — a forged,
  // held, or unverifiable delivery must not mutate PayPal Emulator's tables. (The
  // event is still stored above and visible in the UI with its state.)
  // Locally PayPal Emulator-signed deliveries are NOT processed here: the emulator
  // action that fired one already applied its own transition.
  if (verification === "verified") {
    processStored(transmissionId, eventType, rawBody, tunnelWebhookOwner);
  }

  // A delivery PayPal Emulator could not get a verdict for is NOT acknowledged: a 2xx
  // would tell PayPal the event is handled and it would never send it again,
  // stranding a legitimate event behind a temporary outage. 503 asks PayPal
  // to redeliver (up to 25 times over 3 days, per its documented retry
  // policy), and the redelivery branch above completes the recovery.
  if (verification === "verification-pending") {
    return NextResponse.json(
      { received: true, verification },
      { status: 503, headers: { "Retry-After": "60" } },
    );
  }

  // Tunnel-origin callers get a bare body — PayPal Emulator owes an unauthenticated
  // sender nothing beyond "your bytes arrived" — and a status that is the
  // developer's handler's answer (relayToApp). Local callers (curl, the
  // emulator, your own scripts) get the outcome, so a refusal is never
  // mistaken for a successful delivery.
  const forward: ForwardStoredOpts = {
    rowId: transmissionId,
    headers,
    rawBody,
    verification,
    decision,
    verificationWebhookId: event.verificationWebhookId ?? null,
  };
  if (origin === "tunnel") {
    return relayToApp(forward, ackDeadlineEpochMs, { received: true });
  }
  const forwarding = queueForwardStored(forward);
  return NextResponse.json(
    {
      received: true,
      verification,
      // `forwarding`, not `forwarded`: a loopback relay is queued rather than
      // awaited, so at this point PayPal Emulator knows only whether it started one.
      // Whether the app ACCEPTED it lands on the row as a forward attempt —
      // read it from the event, or from the Webhooks feed.
      forwarding,
      ...(decision.blockReason
        ? {
            blocked: !decision.forward,
            blockReason: decision.blockReason,
            detail: FORWARD_BLOCK_REASONS[decision.blockReason],
            ...(decision.overridden ? { overridden: true } : {}),
          }
        : {}),
    },
    { status: 200 },
  );
}

/**
 * Retry a stored delivery — re-sends its payload to PAYPAL_EMULATOR_FORWARD_URL.
 * Driven by the Webhooks UI retry button (PUT). Does not involve PayPal at
 * all.
 *
 * Obeys the SAME forward policy as the receive path: a delivery PayPal Emulator
 * refused to relay cannot be relayed by clicking retry either. Re-deciding it
 * here (rather than trusting the stored flag alone) also means an event
 * blocked while the bypass was off becomes retryable once it is on, and stops
 * being retryable the moment it is turned back off.
 */
export async function retryForward(eventId: string): Promise<NextResponse> {
  const event = await getEvent(eventId);
  if (!event) {
    return jsonError(
      404,
      "PAYPAL_EMULATOR_EVENT_NOT_FOUND",
      `PayPal Emulator has no stored delivery with id ${eventId}.`,
    );
  }

  const forwardUrl = getForwardUrl();
  if (!forwardUrl) {
    return jsonError(
      422,
      "PAYPAL_EMULATOR_FORWARD_URL_MISSING",
      `No forward target is set, so there is nowhere to re-send this ` +
        `delivery. ${SET_FORWARD_TARGET_NEXT_STEP}`,
    );
  }

  // Recompute from what the delivery IS — its verification and its origin —
  // rather than trusting the block reason stored on the row. That column
  // records what was decided AT RECEIPT, and it is NULL for every event
  // stored before it existed: trusting it would let a pre-upgrade `failed`
  // delivery retry straight past the policy. An origin PayPal Emulator never recorded
  // reads as "unknown", which fails closed.
  const verification = event.verification ?? "unverified";
  const origin = event.origin ?? "unknown";
  const decision = decideForward({
    verification,
    origin,
    overrideActive: getUnverifiedForwardOverride(),
  });

  if (!decision.forward) {
    return jsonError(
      403,
      "PAYPAL_EMULATOR_FORWARD_BLOCKED",
      decision.blockReason
        ? FORWARD_BLOCK_REASONS[decision.blockReason]
        : "PayPal Emulator will not forward this delivery.",
      { blockReason: decision.blockReason, verification, origin },
    );
  }

  const result = await forwardToApp(
    forwardUrl,
    buildForwardHeaders(
      event.headers,
      {
        "x-paypal-emulator-retry": "1",
        "x-paypal-emulator-signature-verification": verification,
        ...(decision.overridden && decision.blockReason
          ? { "x-paypal-emulator-forward-override": decision.blockReason }
          : {}),
      },
      // A real PayPal delivery carries no id of its own, so without this the
      // retry is the one forward a self-verifying receiver cannot check.
      event.verificationWebhookId ?? null,
    ),
    event.rawBody,
  );
  if (decision.overridden && decision.blockReason) {
    logForwardDecision(eventId, event.type, decision.blockReason, true);
  }
  await addAttempt(eventId, result.attempt);
  /* The drawer that asked for this retry refreshes itself from the response,
     but a journey open in another tab is showing the same attempt history
     and has nothing to tell it. The emulator's own retry path already pairs
     addAttempt with this emit (lib/emulator/events.ts), so this is the same
     rule applied to the manual one (#444). */
  eventBus.emit(REFRESH_UI);

  if (!result.ok && result.status === null) {
    // No HTTP status came back at all — the forward target refused the
    // connection or timed out. `ok`/`attempt` stay for the drawer's success
    // path; the envelope is what gives the failure a sentence to show.
    return jsonError(
      502,
      "PAYPAL_EMULATOR_FORWARD_UNREACHABLE",
      result.attempt.error ??
        `${forwardUrl} could not be reached, so the delivery was not ` +
          "re-sent.",
      { ok: false, attempt: result.attempt },
    );
  }
  return NextResponse.json({ ok: result.ok, attempt: result.attempt });
}

/**
 * Re-verify a held delivery — asks PayPal AGAIN about a delivery PayPal Emulator is
 * holding. Driven by the Webhooks UI's "Re-verify signature" button (PATCH),
 * which replaces the retry button for held events: a retry would only re-send
 * a payload whose authenticity is still unknown, and no amount of forwarding
 * can establish a signature. This is the action that actually resolves one.
 */
export async function reverifyDelivery(eventId: string): Promise<NextResponse> {
  const event = await getEvent(eventId);
  if (!event) {
    return jsonError(
      404,
      "PAYPAL_EMULATOR_EVENT_NOT_FOUND",
      `PayPal Emulator has no stored delivery with id ${eventId}.`,
    );
  }
  if (event.verification !== "verification-pending") {
    return jsonError(
      409,
      "PAYPAL_EMULATOR_NOT_AWAITING_VERIFICATION",
      "Only a delivery awaiting verification can be re-verified. This " +
        `one is already ${event.verification ?? "unverified"}.`,
      { verification: event.verification ?? "unverified" },
    );
  }
  if (!hasStoredCredentials() || (await isOffline())) {
    return jsonError(
      409,
      "PAYPAL_EMULATOR_REVERIFY_NEEDS_PAYPAL",
      "Re-verification asks PayPal directly, so it needs a saved sandbox " +
        "profile and an online mode.",
      { verification: event.verification },
    );
  }
  // PayPal's signature covers the webhook id, so the check has to use the id
  // of the endpoint that received THIS delivery. A newer tunnel's id would
  // answer FAILURE for a delivery that is perfectly good — better to say we
  // cannot check than to record a verdict that isn't one.
  if (!event.verificationWebhookId) {
    return jsonError(
      409,
      "PAYPAL_EMULATOR_VERIFICATION_ENDPOINT_UNKNOWN",
      "PayPal Emulator did not record which webhook endpoint received this " +
        "delivery, so it cannot re-verify it against the right one.",
      { verification: event.verification },
    );
  }

  // Asked as the app that OWNS the endpoint, exactly as the first
  // verification was (webhookOwner). An owner that is no longer a stored
  // profile cannot be asked as, and asking as the active profile instead
  // would draw FAILURE for a genuine delivery and settle it for good, so the
  // delivery stays held and the refusal names why. A guard more than a
  // path: see webhookOwner for why the UI rarely reaches it. It promises no
  // recovery, because there is none: a re-added sandbox gets a new id, and
  // the row stays in the removed sandbox's database file.
  const owner = webhookOwner(
    event.verificationWebhookId,
    event.verificationProfileId ?? null,
  );
  if (owner && !readCredentialProfiles().some((p) => p.id === owner)) {
    return jsonError(
      409,
      "PAYPAL_EMULATOR_VERIFICATION_OWNER_UNKNOWN",
      "The sandbox app that received this delivery is no longer saved in " +
        "PayPal Emulator, so PayPal cannot be asked about its signature as that app. " +
        "The delivery stays held with that sandbox's data and is not " +
        "forwarded.",
      { verification: event.verification },
    );
  }

  let status;
  try {
    const token = owner
      ? await getPayPalTokenForProfile(owner)
      : await getPayPalToken();
    status = await verifyPayPalWebhookSignature(
      token,
      event.verificationWebhookId,
      event.headers,
      event.rawBody,
    );
  } catch {
    status = "UNAVAILABLE" as const;
  }

  if (status === "SUCCESS") {
    const won = await resolvePendingVerification(event.id, {
      verification: "verified",
      blockReason: null,
    });
    let forwarded = false;
    if (won) {
      const decision = decideForward({
        verification: "verified",
        origin: event.origin ?? "tunnel",
      });
      forwarded = await forwardStored({
        rowId: event.id,
        headers: event.headers,
        rawBody: event.rawBody,
        verification: "verified",
        decision,
        verificationWebhookId: event.verificationWebhookId ?? null,
      });
      processStored(event.id, event.type, event.rawBody, owner);
    }
    eventBus.emit(WEBHOOK_RECEIVED);
    return NextResponse.json({
      verification: "verified",
      recovered: won,
      forwarded,
    });
  }

  if (status === "FAILURE") {
    await resolvePendingVerification(event.id, {
      verification: "failed",
      blockReason: "signature-failed",
    });
    eventBus.emit(WEBHOOK_RECEIVED);
    logForwardDecision(event.id, event.type, "signature-failed", false);
    return NextResponse.json({
      verification: "failed",
      blocked: true,
      blockReason: "signature-failed",
      detail: FORWARD_BLOCK_REASONS["signature-failed"],
    });
  }

  if (status === "REJECTED") {
    // PayPal refused the question itself (400/422): these signature values
    // will never be evaluated, so holding the row would leave it stuck
    // forever behind a re-verify that always draws the same refusal. Settled
    // as terminally unverified — blocked, but not "failed": PayPal returned
    // no verdict on the signature.
    await resolvePendingVerification(event.id, {
      verification: "unverified",
      blockReason: "unverified-tunnel",
    });
    eventBus.emit(WEBHOOK_RECEIVED);
    logForwardDecision(event.id, event.type, "unverified-tunnel", false);
    return NextResponse.json({
      verification: "unverified",
      blocked: true,
      blockReason: "unverified-tunnel",
      detail:
        "PayPal rejected the verification request itself (invalid signature " +
        "fields), so this delivery's authenticity can never be established. " +
        "It is stored for inspection and will not be forwarded.",
    });
  }

  // Still no answer — the delivery stays held, and stays re-verifiable.
  return jsonError(
    503,
    "PAYPAL_EMULATOR_VERIFICATION_UNAVAILABLE",
    "PayPal still could not be reached to verify this delivery. It is " +
      "held, not rejected. Try again, or wait for PayPal to redeliver.",
    { verification: "verification-pending" },
    { headers: { "Retry-After": "60" } },
  );
}
