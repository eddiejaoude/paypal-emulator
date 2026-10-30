/**
 * Webhook receive policy — the one place that decides what PayPal Emulator does with a
 * delivery once it holds one.
 *
 * Deliberately pure (no `server-only`, no env reads, no I/O) so the rules can
 * be unit-tested exhaustively and so the route, the retry endpoint, and the UI
 * copy can never disagree about them.
 *
 * Four INDEPENDENT states describe a delivery. None implies another:
 *
 *   received  — PayPal Emulator stored it. Always true for a stored row.
 *   verified  — how (and whether) its authenticity was established.
 *   forwarded — whether PAYPAL_EMULATOR_FORWARD_URL accepted it. A delivery can be
 *               received and rejected, received and never forwarded, or
 *               forwarded and refused by the handler.
 *   processed — whether PayPal Emulator applied it to its own tables.
 *
 * The rule that matters: **a delivery PayPal Emulator could not authenticate is not
 * relayed to the developer's app.** PayPal Emulator sits in front of that app; passing
 * a forged payload on with a "we couldn't check this" header makes PayPal Emulator the
 * attacker's delivery mechanism, and a header is the wrong place to carry a
 * security decision that has already been made.
 */

/**
 * How a delivery's authenticity was established.
 *
 *   verified      — PayPal's verify-webhook-signature API returned SUCCESS.
 *   paypal-emulator-signed — PayPal Emulator's own documented offline HMAC scheme
 *                   (lib/emulator/signature.ts) validated the delivery. Only
 *                   ever assigned to LOCAL-origin deliveries: the offline key
 *                   is published, so it proves "this came from PayPal Emulator's
 *                   emulator, untampered", never "this came from PayPal".
 *   polled        — fetched by PayPal Emulator from PayPal's webhook-events API over
 *                   authenticated TLS (pull mode). Authentic by provenance;
 *                   there was no delivery to signature-check.
 *   failed        — a signature was presented and did NOT verify. Forged or
 *                   tampered with; the payload is untrusted.
 *   unverified    — verification is not possible for this delivery at all:
 *                   no credentials, offline, no registered tunnel webhook, or
 *                   it carried no signature to check. A terminal state — a
 *                   retry would land in exactly the same place.
 *   verification-pending
 *                 — a plausible signed tunnel delivery that PayPal Emulator could not
 *                   REACH PayPal to check: a network error, a token failure,
 *                   a timeout, an outage, an unusable response. Distinct from
 *                   `unverified` because it is RECOVERABLE: the answer exists,
 *                   PayPal Emulator just does not have it yet. PayPal Emulator answers these
 *                   with a retryable status so PayPal delivers again, and the
 *                   event can also be re-verified on demand from the UI.
 *                   PayPal Emulator-internal vocabulary — PayPal has no such status.
 */
export type EventVerification =
  | "verified"
  | "paypal-emulator-signed"
  | "polled"
  | "failed"
  | "unverified"
  | "verification-pending";

/**
 * Where a delivery entered PayPal Emulator.
 *
 *   tunnel  — arrived over the public Cloudflare tunnel. Internet-reachable,
 *             so anyone can POST it: only PayPal's own verification counts.
 *   local   — arrived on the loopback interface (the emulator, the Sandbox
 *             simulator, the poller, a curl replay). Reaching it already means
 *             code execution on this machine, which is outside PayPal Emulator's threat
 *             model.
 *   unknown — PayPal Emulator did not record an origin. Only ever a stored row from
 *             before origin tracking existed: the safe reading of "we have no
 *             idea where this came from" is the strict one, so it is treated
 *             like tunnel traffic rather than trusted like loopback.
 */
export type DeliveryOrigin = "tunnel" | "local" | "unknown";

/**
 * What sent one forward attempt. "delivery": an arriving delivery was
 * relayed (PayPal's first attempt or a redelivery, the emulator, a poll, a
 * loopback caller). "retry": PayPal Emulator's Retry forward re-sent the stored
 * delivery, which the handler sees as `x-paypal-emulator-retry`.
 */
export type ForwardTrigger = "delivery" | "retry";

/**
 * The most of a handler's answer body one forward attempt keeps (#1220).
 * Enough for a stack trace's first frames, a JSON error object or the top of
 * a framework's error page; small enough that a handler answering with a
 * megabyte of HTML costs the store nothing. Here rather than in
 * lib/forward.ts, which is server-only, because the drawer states the cap.
 */
export const HANDLER_RESPONSE_BODY_MAX_BYTES = 4096;

/**
 * What a handler body that is not text is stored as: its bytes are never
 * kept. Client-safe beside the cap, so the drawer can tell this stand-in
 * from a body it shows.
 */
export const NON_TEXT_BODY_PLACEHOLDER = "(non-text body, not stored)";

/**
 * What the developer's handler answered on one forward attempt, as stored
 * (lib/forward.ts, readHandlerResponse). Present only when an HTTP status
 * arrived: a transport error, a timeout before any status, and every attempt
 * recorded before #1220 carry none.
 *
 *   body         the first HANDLER_RESPONSE_BODY_MAX_BYTES of the body,
 *                credentials masked by lib/redact.ts. "" for an empty body,
 *                a placeholder for a body that is not text.
 *   truncated    true when the body shown is not the whole answer: it ran
 *                past the cap, or stopped arriving before it ended.
 *   contentType  the answer's content-type, when it sent one.
 *   headers      the allow-listed answer headers (HANDLER_RESPONSE_HEADERS
 *                in lib/forward.ts), lowercased, values masked and capped.
 */
export interface ForwardAttemptResponse {
  body: string;
  truncated: boolean;
  contentType?: string;
  headers: Record<string, string>;
}

/** Why the policy refused to relay a delivery. */
export type ForwardBlockReason =
  | "signature-failed"
  | "unverified-tunnel"
  | "unverified-unknown-origin"
  | "verification-pending";

/** Operator-facing explanation for each refusal. Shown in the UI and logs. */
export const FORWARD_BLOCK_REASONS: Record<ForwardBlockReason, string> = {
  "signature-failed":
    "Signature verification returned FAILURE: this payload is forged or was " +
    "modified in transit. PayPal Emulator stored it for inspection and did not forward it.",
  "unverified-tunnel":
    "Arrived through the public tunnel without a confirmed PayPal signature, " +
    "so PayPal Emulator cannot tell it apart from a forged delivery. Stored for " +
    "inspection, not forwarded.",
  "unverified-unknown-origin":
    "Stored before PayPal Emulator recorded where deliveries came from, and its " +
    "signature was never confirmed. PayPal Emulator cannot tell whether it arrived " +
    "from the public tunnel or from this machine, so it is not forwarded.",
  "verification-pending":
    "PayPal Emulator could not reach PayPal to check this signature. It is held, not " +
    "rejected: PayPal was asked to deliver again, and you can re-verify it " +
    "from here. Nothing is forwarded until PayPal answers.",
};

/**
 * Refusals the development bypass may lift. `verification-pending` is not one
 * of them: it is not a verdict to override but a missing answer, and the fix
 * is to get the answer (re-verify, or let PayPal redeliver). Forwarding it
 * would also send an event on before the one promotion that decides whether
 * it is genuine (resolvePendingVerification).
 */
const BYPASSABLE: ReadonlySet<ForwardBlockReason> = new Set([
  "signature-failed",
  "unverified-tunnel",
  "unverified-unknown-origin",
]);

/** True when PAYPAL_EMULATOR_FORWARD_UNVERIFIED is allowed to override this refusal. */
export function isBypassable(reason: ForwardBlockReason): boolean {
  return BYPASSABLE.has(reason);
}

export interface ForwardDecision {
  /** Whether the delivery may be sent to PAYPAL_EMULATOR_FORWARD_URL. */
  forward: boolean;
  /**
   * Set whenever the default policy refuses the delivery — including when the
   * development bypass then let it through, so the event feed can say that a
   * rejected payload was relayed anyway.
   */
  blockReason: ForwardBlockReason | null;
  /** True when the bypass overrode a refusal. */
  overridden: boolean;
}

/**
 * The default refusal rule, independent of any bypass.
 *
 * Returns null when the delivery may be forwarded.
 */
export function forwardBlockReason(
  verification: EventVerification,
  origin: DeliveryOrigin,
): ForwardBlockReason | null {
  // A presented signature that did not verify is a forgery, wherever it came
  // from. Never relayed by default.
  if (verification === "failed") return "signature-failed";

  // Held, not judged: PayPal Emulator has not been able to ask PayPal yet. Forwarding
  // now would relay a payload that may still turn out to be forged.
  if (verification === "verification-pending") return "verification-pending";

  // Anything PayPal Emulator could not authenticate is refused when it came off the
  // internet. Locally, "unverified" only means nobody signed it — the sender
  // already had loopback access, so relaying it changes no trust boundary and
  // keeps hand-rolled `curl` deliveries working.
  if (verification === "unverified") {
    if (origin === "tunnel") return "unverified-tunnel";
    // An event stored before origin tracking existed could have come off the
    // tunnel. "We don't know" is not "it's fine": fail closed, and say which
    // of the two refusals this is so the UI can explain it honestly.
    if (origin === "unknown") return "unverified-unknown-origin";
  }

  // verified (PayPal), paypal-emulator-signed (offline HMAC, local only), and polled
  // (fetched by PayPal Emulator itself) all forward.
  return null;
}

/**
 * Decide whether a delivery may be relayed to the developer's app.
 * `overrideActive` is the resolved PAYPAL_EMULATOR_FORWARD_UNVERIFIED bypass — see
 * resolveUnverifiedForwardOverride, which is the only thing allowed to set it.
 */
export function decideForward(input: {
  verification: EventVerification;
  origin: DeliveryOrigin;
  overrideActive?: boolean;
}): ForwardDecision {
  const blockReason = forwardBlockReason(input.verification, input.origin);
  if (!blockReason) {
    return { forward: true, blockReason: null, overridden: false };
  }
  if (input.overrideActive && isBypassable(blockReason)) {
    return { forward: true, blockReason, overridden: true };
  }
  return { forward: false, blockReason, overridden: false };
}

// ─── PayPal Emulator-generated fault cases (#359) ─────────────────────────────────────

/**
 * A delivery the developer asked PayPal Emulator to get wrong, from the Test Lab, so a
 * handler's recovery and rejection paths can be exercised on demand. PayPal's
 * own simulator cannot do this: its events are tied to no app or real
 * transaction, cannot be resent, and cannot be checked through the postback
 * endpoint (https://developer.paypal.com/api/rest/webhooks/simulator).
 *
 *   dropped            recorded, never sent: the event PayPal did not deliver.
 *   receiver-timeout   sent with a short, bounded deadline, so a slow handler
 *                      is cut off the way an unanswered delivery is.
 *   stale-timestamp    validly signed, but PAYPAL-TRANSMISSION-TIME is old.
 *   tampered-body      signed over one body, sent with another.
 *   invalid-signature  the body is untouched; the signature is not one the
 *                      signing certificate made.
 *
 * Always local and always PayPal Emulator's own traffic: none of these touch PayPal,
 * the tunnel, or a delivery PayPal Emulator received from anyone else.
 */
export type FaultCase =
  | "dropped"
  | "receiver-timeout"
  | "stale-timestamp"
  | "tampered-body"
  | "invalid-signature";

export interface FaultCaseInfo {
  /** The short name the feed's chip carries. */
  label: string;
  /** What PayPal Emulator did, in full. Shown in the drawer. */
  detail: string;
  /**
   * The case exists to test a REFUSAL: what it sends does not verify, and a
   * correct handler refuses it. These are the only deliveries PayPal Emulator sends
   * that its own forward policy refuses (see decideFaultForward).
   */
  testsRefusal: boolean;
}

export const FAULT_CASES: Record<FaultCase, FaultCaseInfo> = {
  dropped: {
    label: "dropped",
    detail:
      "When this test was fired, PayPal Emulator recorded the event and sent " +
      "nothing, as if PayPal never delivered it. PayPal Emulator's stored data " +
      "moved anyway, so your app has to notice the missing event and read " +
      "the resource to recover. Retry forward, in this event's drawer on " +
      "the Webhooks page, is an ordinary delivery of the same event id.",
    testsRefusal: false,
  },
  "receiver-timeout": {
    label: "receiver timeout",
    detail:
      "PayPal Emulator gave your app the " +
      "deadline chosen in the Test Lab and recorded what it observed. PayPal " +
      "treats a delivery it gets no answer to as failed and delivers the " +
      "same event again. Retry forward, in this event's drawer on the " +
      "Webhooks page, delivers the same event id again.",
    testsRefusal: false,
  },
  "stale-timestamp": {
    label: "stale timestamp",
    detail:
      "The signature is valid, but " +
      "PAYPAL-TRANSMISSION-TIME is an hour before the delivery. Only a " +
      "handler that checks the transmission time refuses it.",
    testsRefusal: false,
  },
  "tampered-body": {
    label: "tampered body",
    detail:
      "PayPal Emulator signed the original " +
      "body, then changed the amount (or the summary, for an event with no " +
      "amount) and sent the changed body with the original signature. A " +
      "handler that verifies the signature refuses it.",
    testsRefusal: true,
  },
  "invalid-signature": {
    label: "invalid signature",
    detail:
      "The body is untouched, but " +
      "PAYPAL-TRANSMISSION-SIG was not made by the signing certificate. A " +
      "handler that verifies the signature refuses it.",
    testsRefusal: true,
  },
};

/** True for the fault-case names, and for nothing else a caller can send. */
export function isFaultCase(value: string): value is FaultCase {
  return Object.hasOwn(FAULT_CASES, value);
}

/**
 * Whether a fault case may send what it built, judged by the SAME rule every
 * other delivery is: the policy's own verdict for a local delivery with this
 * verification. Only a case that exists to test the refusal itself sends a
 * delivery that verdict refuses, only for a FAILED signature (the refusal
 * such a case is about), and `blockReason` still records the refusal so the
 * feed can say so. `overridden` stays false: that flag means the
 * PAYPAL_EMULATOR_FORWARD_UNVERIFIED bypass, which is not involved here.
 *
 * Why sending those is safe when relaying a forged tunnel delivery is not:
 * PayPal Emulator built this payload itself, on this machine, for the developer's own
 * handler. The fail-closed rule exists so PayPal Emulator never becomes a delivery
 * mechanism for somebody ELSE's forgery.
 */
export function decideFaultForward(
  fault: FaultCase,
  verification: EventVerification,
): ForwardDecision {
  const blockReason = forwardBlockReason(verification, "local");
  if (!blockReason) {
    return { forward: true, blockReason: null, overridden: false };
  }
  return {
    forward:
      FAULT_CASES[fault].testsRefusal && blockReason === "signature-failed",
    blockReason,
    overridden: false,
  };
}

// ─── The developer's handler verifying a delivery (#1268) ────────────────────

/**
 * What PayPal Emulator saw the developer's HANDLER do about a delivery's
 * signature. Independent of `EventVerification`, which is PayPal Emulator's
 * own verdict on the delivery: this one is the handler's.
 *
 *   verified       the handler's verify-webhook-signature call about this
 *                  delivery answered SUCCESS.
 *   failed         it answered FAILURE.
 *   self-verified  the handler fetched the signing certificate while a
 *                  forward of this delivery was in flight, and then accepted
 *                  it: PayPal's self-verification method. PayPal Emulator
 *                  cannot see the check itself, only the fetch, and a handler
 *                  caches the certificate, so only the delivery that caused
 *                  the fetch can carry this.
 *
 * NULL in the store, and null on a read, when nothing was seen.
 */
export type HandlerVerificationState = "verified" | "failed" | "self-verified";

/**
 * Why a verify-webhook-signature call answered FAILURE, worked out from the
 * delivery PayPal Emulator signed (lib/emulator/verification-diagnosis.ts).
 * PayPal's own answer gives no reason, and the wire body stays exactly as
 * PayPal's: the reason travels in the `x-paypal-emulator-verification-reason`
 * response header and in PayPal Emulator's own UI.
 */
export type VerificationFailureReason =
  | "unknown-event"
  | "unknown-transmission-id"
  | "fault-case"
  | "cert-scheme-mismatch"
  | "transmission-time-mismatch"
  | "webhook-id-mismatch"
  | "body-modified"
  | "signature-mismatch";

/** One sentence per reason: what is wrong and what to send instead. */
export const VERIFICATION_FAILURE_TEXT: Record<
  VerificationFailureReason,
  string
> = {
  "unknown-event":
    "webhook_event.id is not an event PayPal Emulator delivered. Post back the body of a delivery you received.",
  "unknown-transmission-id":
    "transmission_id is not one this delivery was sent with. Use the PAYPAL-TRANSMISSION-ID header from the delivery.",
  "fault-case":
    "This delivery is a Test Lab fault case built to fail verification, so FAILURE is the correct answer.",
  "cert-scheme-mismatch":
    "cert_url or auth_algo is not what this delivery was sent with. Use the PAYPAL-CERT-URL and PAYPAL-AUTH-ALGO headers from the delivery.",
  "transmission-time-mismatch":
    "transmission_time is not the one this delivery was signed with. Use the PAYPAL-TRANSMISSION-TIME header from the delivery.",
  "webhook-id-mismatch":
    "webhook_id is not the endpoint id this delivery was signed for. Use the x-paypal-emulator-webhook-id header from the delivery.",
  "body-modified":
    "webhook_event is not the body you received, byte for byte. Post it back exactly as received: parsing and re-serializing it can change it.",
  "signature-mismatch":
    "Every other field matches the delivery, so transmission_sig is not the signature it was sent with. Use the PAYPAL-TRANSMISSION-SIG header from the delivery.",
};

/** True for the reason codes, and for nothing else a header or column can hold. */
export function isVerificationFailureReason(
  value: string,
): value is VerificationFailureReason {
  return Object.hasOwn(VERIFICATION_FAILURE_TEXT, value);
}

/**
 * The handler's verdict on one delivery, as stored. `at` is when PayPal
 * Emulator saw it: the postback, or for `self-verified` the certificate
 * fetch. `reason` is set only on a `failed` the emulator could explain; a
 * sandbox FAILURE carries none, because PayPal gives none.
 */
export interface HandlerVerification {
  state: HandlerVerificationState;
  at: string;
  reason: VerificationFailureReason | null;
}

// ─── Processing outcome (#876) ───────────────────────────────────────────────

/**
 * Why PayPal Emulator did not apply an event it was entitled to act on, decided by
 * processWebhookEvent (lib/webhook-processing.ts).
 *
 *   body-not-json           the body does not parse.
 *   no-resource             the body parses but carries no `resource`
 *                           object (`null`, an array, a scalar, or an
 *                           envelope with the field missing).
 *   no-subscription-id      a subscription event, or a subscription sale,
 *                           whose resource names no subscription.
 *   no-price                an activation for a subscriber PayPal Emulator does not
 *                           have, with no last payment, on a plan whose
 *                           price neither PayPal Emulator's synced plans nor PayPal
 *                           state: storing it would invent a price.
 *   unsupported-event-type  an event type PayPal Emulator does not mirror.
 */
export type ProcessSkipReason =
  | "body-not-json"
  | "no-resource"
  | "no-subscription-id"
  | "no-price"
  | "unsupported-event-type";

/**
 * What processing one event came to. A real fault (a database error, a
 * PayPal plan read that failed) is a throw, not an outcome.
 */
export type ProcessOutcome =
  { outcome: "applied" } | { outcome: "skipped"; reason: ProcessSkipReason };

/** What a caller records for one event: the outcome, or the throw. */
export type ProcessRecord = ProcessOutcome | { outcome: "failed" };

/** Why a row reads "not applied". NULL in the store means nobody said. */
export type ProcessedReason = ProcessSkipReason | "failed";

/**
 * Operator-facing explanation for each reason. Shown in the drawer. "failed"
 * never carries the error itself: the message, SQL or stack goes to the
 * server log, keyed by the row id the drawer shows.
 */
export const PROCESSED_REASONS: Record<ProcessedReason, string> = {
  "body-not-json":
    "PayPal Emulator did not apply this event to its own tables: its body is not JSON.",
  "no-resource":
    "PayPal Emulator did not apply this event to its own tables: its body has no resource to apply.",
  "no-subscription-id":
    "PayPal Emulator did not apply this event to its own tables: its resource names no subscription.",
  "no-price":
    "PayPal Emulator did not apply this event to its own tables: it carries no last payment and no price is known for its plan, so storing the subscription would invent one.",
  "unsupported-event-type":
    "PayPal Emulator did not apply this event to its own tables: it does not act on this event type.",
  failed:
    "PayPal Emulator hit an error applying this event. The server log has the details under this event id.",
};

/** True for the stored reason names, and for nothing else a row can hold. */
export function isProcessedReason(value: string): value is ProcessedReason {
  return Object.hasOwn(PROCESSED_REASONS, value);
}

/** The environment variable that requests the bypass. */
export const UNVERIFIED_FORWARD_ENV = "PAYPAL_EMULATOR_FORWARD_UNVERIFIED";

/**
 * Whether the bypass is on, from the raw environment value.
 *
 * It exists for one narrow local-development job: exercising your handler's
 * own rejection path against payloads PayPal Emulator has already judged untrustworthy.
 * What keeps it from becoming a foothold is that it is an environment
 * variable, so only whoever starts the process can set it — a browser
 * session, or anything that reaches PayPal Emulator's unauthenticated UI, can never
 * turn it on.
 *
 * PayPal Emulator itself only ever binds loopback (see the `dev`/`start` scripts and
 * SECURITY.md), which is what makes "development-only" meaningful here.
 */
export function resolveUnverifiedForwardOverride(
  flag: string | undefined,
): boolean {
  return flag === "true";
}

/** One-line summary of the bypass state, for logs, health checks and the UI. */
export function describeOverride(active: boolean): string {
  if (active) {
    return (
      `${UNVERIFIED_FORWARD_ENV}=true. Deliveries that fail signature ` +
      `verification ARE being forwarded to your app. Development only: unset ` +
      `it to restore the fail-closed default.`
    );
  }
  return "Deliveries that fail signature verification are not forwarded.";
}
