import { type NextRequest, NextResponse } from "next/server";
import {
  getEnvironment,
  getForwardUrl,
  getUnverifiedForwardOverride,
  hasCredentials,
  isOffline,
} from "@/lib/env";
import { withDbEnv } from "@/lib/db";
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
} from "@/lib/webhook-policy";
import { eventBus, WEBHOOK_RECEIVED } from "@/lib/event-bus";
import { getRegisteredWebhookId } from "@/lib/tunnel";
import { getPayPalToken, verifyPayPalWebhookSignature } from "@/lib/paypal-api";
import { forwardToApp, buildForwardHeaders } from "@/lib/forward";
import { processWebhookEvent } from "@/lib/webhook-processing";
import {
  isEmulatorCertUrl,
  isStudioTransmissionId,
  PAYPAL_AUTH_ALGO,
  verifyCertDelivery,
  verifyRawDelivery,
} from "@/lib/emulator/signature";
import { EMULATOR_WEBHOOK_ID } from "@/lib/emulator/cert";
import { forbiddenOrigin, isLocalHostHeader } from "@/lib/request-origin";

/**
 * The only internet-reachable route (via the tunnel), so inbound bodies are
 * untrusted. Real PayPal webhook payloads are a few KB; 1MB is far above any
 * legitimate delivery and stops a flood of large bodies filling the local DB.
 */
const MAX_BODY_BYTES = 1_000_000;

/**
 * Read the request body with the size limit enforced BEFORE buffering:
 * a declared Content-Length over the cap is rejected without reading at all,
 * and a chunked body is aborted mid-stream the moment it exceeds the cap —
 * an oversized body never occupies memory in full. Returns null when over
 * the limit.
 */
async function readBodyCapped(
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
 * PayPal Studio webhook proxy.
 *
 * PayPal sends events here (via the Cloudflare tunnel). Studio:
 *   1. Stores the raw payload + headers in the environment's SQLite file
 *      (persisted). One row per PayPal EVENT id, enforced by a UNIQUE index
 *      rather than by a look-before-insert two concurrent redeliveries could
 *      both pass; the transmission id stays the primary key underneath. A
 *      duplicate is acknowledged and nothing else — not stored, forwarded,
 *      or processed again.
 *   2. Establishes what the delivery IS (see resolveVerification), on a
 *      5-second budget: PayPal wants its 2xx inside ~30s, and no answer in
 *      that window is the recoverable pending state, not a verdict.
 *   3. Forwards it to STUDIO_FORWARD_URL — only if the forward policy allows
 *      it (lib/webhook-policy.ts), and without waiting for the developer's
 *      handler, which is on nobody's clock but its own.
 *   4. Logs every attempt (status + latency) for the Webhooks UI.
 *   5. Answers PayPal with a 2xx for every SETTLED outcome — verified,
 *      failed, or terminally unverified — so PayPal stops redelivering.
 *      The one exception is a delivery held as verification-pending, which
 *      gets a 503 so PayPal redelivers and the recovery path can resolve it.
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
 *   • Tunnel-origin deliveries are refused outright when Studio has no
 *     registered tunnel webhook — with nothing registered, nothing legitimate
 *     can be arriving, so anything that does is forged.
 *   • A delivery Studio could not authenticate is NOT relayed to the
 *     developer's app. Studio stores it, shows it with the rejection reason,
 *     and stops there: passing a forged payload on with a "couldn't check
 *     this" header would make Studio the attacker's delivery mechanism.
 *   • Studio only acts on (mutates its tables for) events whose signature
 *     PayPal confirmed.
 */

/**
 * Drive-by guard for every method on this route — `forbiddenOrigin` from
 * lib/request-origin, the same 403 the emulator and the API proxy return.
 *
 * A browser attaches `Origin` to every cross-origin request, and CORS gates
 * whether a page may READ the answer — not whether it may send the request.
 * So a page the developer visits can POST a forged delivery here, or PUT a
 * retry that re-forwards a stored one, unless it is refused on arrival.
 *
 * Refused rather than downgraded to tunnel-grade untrusted: a non-loopback
 * Origin on this route has no legitimate sender — PayPal's delivery agent is
 * not a browser and sends no Origin — and classifying such a request as
 * `"local"` is exactly what let an attacker's payload reach
 * STUDIO_FORWARD_URL, since the local branch forwards unverified deliveries.
 *
 * The refusal carries the shared `{ name, message }` body, not the `{ error }`
 * envelope this route's own 4xx answers use — see the note on
 * `forbiddenOrigin` for why the sibling gates win that tie.
 */
export async function POST(req: NextRequest): Promise<Response> {
  const crossOrigin = forbiddenOrigin(req, "webhook route");
  if (crossOrigin) return crossOrigin;

  const isTunnelOrigin = !isLocalHostHeader(req.headers.get("host") ?? "");
  const tunnelWebhookId = getRegisteredWebhookId();

  // Tunnel traffic with no registered webhook can only be forged or stray —
  // reject it before reading anything. Empty 404, matching the host gate.
  if (isTunnelOrigin && !tunnelWebhookId) {
    return new NextResponse(null, { status: 404 });
  }

  const origin: DeliveryOrigin = isTunnelOrigin ? "tunnel" : "local";

  // A tunnel delivery is a REAL PayPal webhook — it must be written to the real
  // environment's database file, not whatever mode is on screen. A subscriber
  // event arriving through the tunnel while the UI sits in offline mode belongs
  // in sandbox.db (or live.db); misfiling it into offline.db would silently
  // lose data PayPal can never hand back. Local-origin deliveries (the emulator
  // and Sandbox simulator) follow the current mode via the default resolution.
  if (isTunnelOrigin) {
    const deliveryEnv = getEnvironment() === "live" ? "live" : "sandbox";
    return withDbEnv(deliveryEnv, () =>
      handleDelivery(req, tunnelWebhookId, origin),
    );
  }
  return handleDelivery(req, tunnelWebhookId, origin);
}

/**
 * Establish what a delivery is. The check depends on where it came from, and
 * the two paths must never be swapped:
 *
 *   tunnel — internet-reachable, so ONLY PayPal's verify-webhook-signature
 *            counts. Studio's offline signing key is published (SECURITY.md)
 *            and the emulator's certificate is served to anyone who asks, so
 *            a locally-signed tunnel delivery proves nothing: anyone could
 *            have signed it. Never checked against either local scheme.
 *   local  — reached loopback, which already implies access to this machine.
 *            Two local schemes, tried in that order:
 *              • the CERTIFICATE scheme, when PAYPAL-CERT-URL names the
 *                emulator's cert route — what every emulator and simulator
 *                delivery now carries, verified exactly as a handler would;
 *              • the offline HMAC, for the deliveries Studio signs without a
 *                certificate (poll-mode forwards, replayed samples).
 *            So tampering with either is caught, and the untampered ones stop
 *            being reported as "unverified". Anything else local — a replayed
 *            real PayPal delivery, a hand-rolled curl — carries no signature
 *            Studio can check and stays "unverified".
 */
async function resolveVerification(opts: {
  origin: DeliveryOrigin;
  tunnelWebhookId: string | null;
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
    // auto-registered webhook. Without credentials or while offline there is
    // no way to ask PayPal, and no retry will change that, so the delivery is
    // terminally unverified (and unrelayed) rather than held.
    if (!opts.tunnelWebhookId) return "unverified";
    if (!hasCredentials() || (await isOffline())) return "unverified";
    let status;
    try {
      const token = await getPayPalToken();
      status = await verifyPayPalWebhookSignature(
        token,
        opts.tunnelWebhookId,
        opts.headers,
        opts.rawBody,
        opts.verifyBudget,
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
  // for: an emulator delivery states it in x-studio-webhook-id. Reading it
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
      webhookId: opts.headers["x-studio-webhook-id"] ?? EMULATOR_WEBHOOK_ID,
      rawBody: opts.rawBody,
    })
      ? "studio-signed"
      : "failed";
  }

  if (!isStudioTransmissionId(opts.transmissionId)) return "unverified";
  return verifyRawDelivery({
    transmissionId: opts.transmissionId,
    transmissionTime: opts.headers["paypal-transmission-time"] ?? "",
    transmissionSig: opts.headers["paypal-transmission-sig"] ?? "",
    rawBody: opts.rawBody,
  })
    ? "studio-signed"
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
 * tunnel during a PayPal outage and have Studio answer 503 forever, growing an
 * unresolvable queue behind a retryable status. Unsigned garbage gets a
 * definitive answer (unverified → blocked) and a 2xx, so it is stored once,
 * never forwarded, and never retried at us.
 */
function isPlausiblySigned(
  headers: Record<string, string>,
  bodyParsed: boolean,
): boolean {
  if (!bodyParsed) return false;
  return SIGNATURE_HEADERS.every((h) => (headers[h] ?? "").trim().length > 0);
}

interface ForwardStoredOpts {
  rowId: string;
  headers: Record<string, string>;
  rawBody: string;
  verification: EventVerification;
  decision: ForwardDecision;
}

/** Forward a stored delivery to the app and record the attempt. */
async function forwardStored(opts: ForwardStoredOpts): Promise<boolean> {
  const forwardUrl = getForwardUrl();
  if (!forwardUrl || !opts.decision.forward) return false;
  const result = await forwardToApp(
    forwardUrl,
    buildForwardHeaders(opts.headers, {
      "x-studio-signature-verification": opts.verification,
      // A relayed-despite-rejection delivery says so on the wire, so a
      // handler can refuse it even if the developer forgot the flag is on.
      ...(opts.decision.overridden
        ? { "x-studio-forward-override": opts.decision.blockReason ?? "" }
        : {}),
    }),
    opts.rawBody,
  );
  await addAttempt(opts.rowId, result.attempt);
  return result.ok;
}

/**
 * Start the initial forward WITHOUT waiting for it, and report whether one
 * was started. Fire-and-forget for the same reason as processStored: the
 * delivery is already stored, and PayPal acknowledges on a ~30s clock that a
 * slow or hanging developer handler must not be allowed to spend. The attempt
 * lands on the row when it completes, and the Webhooks feed shows it either
 * way — including a failure, which is exactly what the UI retry is for.
 */
function queueForwardStored(opts: ForwardStoredOpts): boolean {
  if (!getForwardUrl() || !opts.decision.forward) return false;
  void forwardStored(opts).catch(() => undefined);
  return true;
}

/**
 * Apply a verified event to Studio's own tables, recording the outcome as an
 * explicit true/false. Fire-and-forget: the delivery is already stored, and a
 * slow handler must not stall the acknowledgement PayPal is waiting for.
 */
function processStored(rowId: string, eventType: string, rawBody: string) {
  processWebhookEvent(eventType, rawBody)
    .then(() => setProcessed(rowId, true))
    .catch(() => setProcessed(rowId, false).catch(() => undefined));
}

/** One line per refusal (or bypassed refusal) in the server log. */
function logForwardDecision(
  transmissionId: string,
  eventType: string,
  reason: ForwardBlockReason,
  overridden: boolean,
): void {
  const what = `${eventType} (${transmissionId})`;
  if (overridden) {
    console.warn(
      `[studio] FORWARDING REJECTED WEBHOOK ${what}: ${FORWARD_BLOCK_REASONS[reason]} ` +
        `Relayed anyway because ${UNVERIFIED_FORWARD_ENV}=true — development only.`,
    );
    return;
  }
  console.warn(
    `[studio] Not forwarding ${what}: ${FORWARD_BLOCK_REASONS[reason]} ` +
      `Inspect it on /dashboard/webhooks.`,
  );
}

/**
 * A redelivery of an event Studio already has a row for.
 *
 * Two jobs, and the order matters:
 *
 *   1. An event that already reached a verdict — verified, failed, or
 *      terminally unverified — is acknowledged and nothing else. No second
 *      forward, no second processing pass. This is what keeps PayPal's
 *      at-least-once delivery from becoming at-least-twice handling.
 *   2. An event still HELD for verification is resolved by this attempt: if
 *      PayPal now answers SUCCESS the row is promoted and the app finally
 *      gets it; if FAILURE, it becomes terminally failed; if there is still
 *      no answer, Studio keeps holding and asks for another redelivery.
 *
 * Exactly-once, honestly scoped: the conditional UPDATE in
 * resolvePendingVerification means only one concurrent redelivery can promote
 * the row, so only one forwards. It is not exactly-once ACROSS A CRASH — if
 * Studio dies between the promotion and the forward, the row is left verified
 * and unforwarded, visible in the UI with retry available. That is the honest
 * trade: a visible, retryable gap rather than a silent double-delivery.
 */
async function redelivery(opts: {
  existing: ReceivedEvent;
  verification: EventVerification;
  eventType: string;
  headers: Record<string, string>;
  rawBody: string;
}): Promise<NextResponse> {
  const { existing, verification, eventType, headers, rawBody } = opts;

  if (existing.verification !== "verification-pending") {
    // Settled already. Acknowledge so PayPal stops, and touch nothing.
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
      const decision = decideForward({
        verification: "verified",
        origin: "tunnel",
      });
      await forwardStored({
        rowId: existing.id,
        headers,
        rawBody,
        verification: "verified",
        decision,
      });
      processStored(existing.id, eventType, rawBody);
      eventBus.emit(WEBHOOK_RECEIVED);
      console.warn(
        `[studio] Verification recovered for ${eventType} (${existing.id}): ` +
          `PayPal confirmed the signature on redelivery; forwarded once.`,
      );
    }
    return NextResponse.json(
      { received: true, verification: "verified", recovered: won },
      { status: 200 },
    );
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

async function handleDelivery(
  req: NextRequest,
  tunnelWebhookId: string | null,
  origin: DeliveryOrigin,
): Promise<NextResponse> {
  const rawBody = await readBodyCapped(req, MAX_BODY_BYTES);
  if (rawBody === null) {
    return NextResponse.json({ error: "Payload too large" }, { status: 413 });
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
    req.headers.get("paypal-transmission-id") ?? `studio-${Date.now()}`;

  // ── Is this a redelivery of an event Studio already holds? ──────────────
  // PayPal redelivers any event it did not get a 2xx for, which is exactly
  // what Studio answers while a verification is pending. Keyed on the event
  // id in the BODY, the identifier that survives across attempts.
  //
  // Looked up BEFORE asking PayPal anything: a redelivery of an event that
  // already reached a verdict needs no verification call at all, so a
  // redelivery storm cannot become a storm of verify-webhook-signature calls.
  let held: ReceivedEvent | undefined;
  if (origin === "tunnel") {
    const eventId = payloadEventId(rawBody);
    const candidates = eventId ? await findEventsByPayloadId(eventId) : [];
    // Match against ALL rows sharing the event id, not just the oldest: an
    // older imposter row wearing this id must not shadow the row this
    // redelivery actually belongs to. The match is byte equality of the body
    // and nothing else — a different payload claiming the same event id is
    // somebody else's and must not touch the held row, while the per-attempt
    // signature headers are EXPECTED to differ (PayPal re-signs each
    // attempt), as are the certificate and algorithm, because a certificate
    // rotation between two attempts of one event must not make the second
    // look like a new delivery.
    const existing = candidates.find((c) => c.rawBody === rawBody);
    if (existing) {
      if (existing.verification !== "verification-pending") {
        // Settled already. Acknowledge so PayPal stops, and touch nothing.
        return NextResponse.json(
          { received: true, duplicate: true },
          { status: 200 },
        );
      }
      held = existing;
    }
  }

  const verification = await resolveVerification({
    origin,
    tunnelWebhookId,
    transmissionId,
    headers,
    rawBody,
    recoverable: isPlausiblySigned(headers, bodyParsed),
    // PayPal drops the connection and redelivers if it does not get a 2xx
    // within ~30 seconds, and the slowest case is exactly the one that ends
    // in UNAVAILABLE. One attempt, 5 seconds: no answer inside that budget
    // is already the recoverable pending state, which the 503 + Retry-After
    // below turns into a redelivery Studio can resolve properly. The
    // re-verify PATCH path keeps the client's generous defaults — it answers
    // to an operator watching a button, not to PayPal's clock.
    verifyBudget: { timeoutMs: 5000, retries: 0 },
  });

  if (held) {
    return redelivery({
      existing: held,
      verification,
      eventType,
      headers,
      rawBody,
    });
  }

  // What may leave Studio is decided ONCE, here, and recorded on the event.
  const override = getUnverifiedForwardOverride();
  const decision = decideForward({
    verification,
    origin,
    overrideActive: override.active,
  });

  const event: ReceivedEvent = {
    id: transmissionId,
    type: eventType,
    receivedAt: new Date().toISOString(),
    headers,
    rawBody,
    forwarded: false,
    attempts: [],
    verification,
    origin,
    // Which endpoint id PayPal delivered to, so a held delivery can be
    // re-verified against the same one later.
    verificationWebhookId: origin === "tunnel" ? tunnelWebhookId : null,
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

  // Forward to the developer's app — only when the policy allows it, and
  // never on the acknowledgement's clock (see queueForwardStored).
  const forwarding = queueForwardStored({
    rowId: transmissionId,
    headers,
    rawBody,
    verification,
    decision,
  });

  // Notify all connected SSE clients so the UI updates without polling
  eventBus.emit(WEBHOOK_RECEIVED);

  // Act on the event only when PayPal confirmed the signature — a forged,
  // held, or unverifiable delivery must not mutate Studio's tables. (The
  // event is still stored above and visible in the UI with its state.)
  // Locally Studio-signed deliveries are NOT processed here: the emulator
  // action that fired one already applied its own transition.
  if (verification === "verified") {
    processStored(transmissionId, eventType, rawBody);
  }

  // A delivery Studio could not get a verdict for is NOT acknowledged: a 2xx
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

  // Tunnel-origin callers get a bare acknowledgement — Studio owes an
  // unauthenticated sender nothing beyond "your bytes arrived". Local callers
  // (curl, the emulator, your own scripts) get the outcome, so a refusal is
  // never mistaken for a successful delivery.
  if (origin === "tunnel") {
    return NextResponse.json({ received: true }, { status: 200 });
  }
  return NextResponse.json(
    {
      received: true,
      verification,
      // `forwarding`, not `forwarded`: the relay is now queued rather than
      // awaited, so at this point Studio knows only whether it started one.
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
 * The tunnel is allowed to reach exactly one thing: POST (a delivery). The
 * host gate in proxy.ts already refuses everything else, and these management
 * endpoints refuse it a second time — an empty 404, same as the gate — so
 * neither layer is the only thing standing between the internet and Studio's
 * own controls.
 */
function refuseTunnelOrigin(req: NextRequest): NextResponse | null {
  if (isLocalHostHeader(req.headers.get("host") ?? "")) return null;
  return new NextResponse(null, { status: 404 });
}

/**
 * Retry endpoint — re-sends a stored event's payload to STUDIO_FORWARD_URL.
 * Called from the Webhooks UI retry button. Does not involve PayPal at all.
 *
 * Obeys the SAME forward policy as the receive path: a delivery Studio
 * refused to relay cannot be relayed by clicking retry either. Re-deciding it
 * here (rather than trusting the stored flag alone) also means an event
 * blocked while the bypass was off becomes retryable once it is on, and stops
 * being retryable the moment it is turned back off.
 *
 * Body: { eventId: string }
 */
export async function PUT(req: NextRequest): Promise<Response> {
  const crossOrigin = forbiddenOrigin(req, "webhook route");
  if (crossOrigin) return crossOrigin;

  const guard = refuseTunnelOrigin(req);
  if (guard) return guard;

  let body: { eventId?: string };
  try {
    body = (await req.json()) as { eventId?: string };
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!body.eventId) {
    return NextResponse.json({ error: "Missing eventId" }, { status: 400 });
  }

  const event = await getEvent(body.eventId);
  if (!event) {
    return NextResponse.json({ error: "Event not found" }, { status: 404 });
  }

  const forwardUrl = getForwardUrl();
  if (!forwardUrl) {
    return NextResponse.json(
      { error: "STUDIO_FORWARD_URL not configured" },
      { status: 422 },
    );
  }

  // Recompute from what the delivery IS — its verification and its origin —
  // rather than trusting the block reason stored on the row. That column
  // records what was decided AT RECEIPT, and it is NULL for every event
  // stored before it existed: trusting it would let a pre-upgrade `failed`
  // delivery retry straight past the policy. An origin Studio never recorded
  // reads as "unknown", which fails closed.
  const override = getUnverifiedForwardOverride();
  const verification = event.verification ?? "unverified";
  const origin = event.origin ?? "unknown";
  const decision = decideForward({
    verification,
    origin,
    overrideActive: override.active,
  });

  if (!decision.forward) {
    return NextResponse.json(
      {
        error: decision.blockReason
          ? FORWARD_BLOCK_REASONS[decision.blockReason]
          : "Studio will not forward this delivery.",
        blockReason: decision.blockReason,
        verification,
        origin,
      },
      { status: 403 },
    );
  }

  const result = await forwardToApp(
    forwardUrl,
    buildForwardHeaders(event.headers, {
      "x-studio-retry": "1",
      "x-studio-signature-verification": verification,
      ...(decision.overridden && decision.blockReason
        ? { "x-studio-forward-override": decision.blockReason }
        : {}),
    }),
    event.rawBody,
  );
  if (decision.overridden && decision.blockReason) {
    logForwardDecision(body.eventId, event.type, decision.blockReason, true);
  }
  await addAttempt(body.eventId, result.attempt);

  if (!result.ok && result.status === null) {
    return NextResponse.json(
      { ok: false, attempt: result.attempt },
      { status: 502 },
    );
  }
  return NextResponse.json({ ok: result.ok, attempt: result.attempt });
}

/**
 * Re-verify endpoint — asks PayPal AGAIN about a delivery Studio is holding.
 * Called from the Webhooks UI's "Re-verify signature" button, which replaces
 * the retry button for held events: a retry would only re-send a payload
 * whose authenticity is still unknown, and no amount of forwarding can
 * establish a signature. This is the action that actually resolves one.
 *
 * Body: { eventId: string }
 */
export async function PATCH(req: NextRequest): Promise<Response> {
  const crossOrigin = forbiddenOrigin(req, "webhook route");
  if (crossOrigin) return crossOrigin;

  const guard = refuseTunnelOrigin(req);
  if (guard) return guard;

  let body: { eventId?: string };
  try {
    body = (await req.json()) as { eventId?: string };
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!body.eventId) {
    return NextResponse.json({ error: "Missing eventId" }, { status: 400 });
  }

  const event = await getEvent(body.eventId);
  if (!event) {
    return NextResponse.json({ error: "Event not found" }, { status: 404 });
  }
  if (event.verification !== "verification-pending") {
    return NextResponse.json(
      {
        error:
          "Only a delivery awaiting verification can be re-verified. This " +
          `one is already ${event.verification ?? "unverified"}.`,
        verification: event.verification ?? "unverified",
      },
      { status: 409 },
    );
  }
  if (!hasCredentials() || (await isOffline())) {
    return NextResponse.json(
      {
        error:
          "Re-verification asks PayPal directly, so it needs credentials and " +
          "an online mode.",
        verification: event.verification,
      },
      { status: 409 },
    );
  }
  // PayPal's signature covers the webhook id, so the check has to use the id
  // of the endpoint that received THIS delivery. A newer tunnel's id would
  // answer FAILURE for a delivery that is perfectly good — better to say we
  // cannot check than to record a verdict that isn't one.
  if (!event.verificationWebhookId) {
    return NextResponse.json(
      {
        error:
          "Studio did not record which webhook endpoint received this " +
          "delivery, so it cannot re-verify it against the right one.",
        verification: event.verification,
      },
      { status: 409 },
    );
  }

  let status;
  try {
    const token = await getPayPalToken();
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
      });
      processStored(event.id, event.type, event.rawBody);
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
  return NextResponse.json(
    {
      verification: "verification-pending",
      error:
        "PayPal still could not be reached to verify this delivery. It is " +
        "held, not rejected — try again, or wait for PayPal to redeliver.",
    },
    { status: 503, headers: { "Retry-After": "60" } },
  );
}
