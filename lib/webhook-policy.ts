/**
 * Webhook receive policy — the one place that decides what Studio does with a
 * delivery once it holds one.
 *
 * Deliberately pure (no `server-only`, no env reads, no I/O) so the rules can
 * be unit-tested exhaustively and so the route, the retry endpoint, and the UI
 * copy can never disagree about them.
 *
 * Four INDEPENDENT states describe a delivery. None implies another:
 *
 *   received  — Studio stored it. Always true for a stored row.
 *   verified  — how (and whether) its authenticity was established.
 *   forwarded — whether STUDIO_FORWARD_URL accepted it. A delivery can be
 *               received and rejected, received and never forwarded, or
 *               forwarded and refused by the handler.
 *   processed — whether Studio applied it to its own tables.
 *
 * The rule that matters: **a delivery Studio could not authenticate is not
 * relayed to the developer's app.** Studio sits in front of that app; passing
 * a forged payload on with a "we couldn't check this" header makes Studio the
 * attacker's delivery mechanism, and a header is the wrong place to carry a
 * security decision that has already been made.
 */

/**
 * How a delivery's authenticity was established.
 *
 *   verified      — PayPal's verify-webhook-signature API returned SUCCESS.
 *   studio-signed — Studio's own documented offline HMAC scheme
 *                   (lib/emulator/signature.ts) validated the delivery. Only
 *                   ever assigned to LOCAL-origin deliveries: the offline key
 *                   is published, so it proves "this came from Studio's
 *                   emulator, untampered", never "this came from PayPal".
 *   polled        — fetched by Studio from PayPal's webhook-events API over
 *                   authenticated TLS (pull mode). Authentic by provenance;
 *                   there was no delivery to signature-check.
 *   failed        — a signature was presented and did NOT verify. Forged or
 *                   tampered with; the payload is untrusted.
 *   unverified    — verification is not possible for this delivery at all:
 *                   no credentials, offline, no registered tunnel webhook, or
 *                   it carried no signature to check. A terminal state — a
 *                   retry would land in exactly the same place.
 *   verification-pending
 *                 — a plausible signed tunnel delivery that Studio could not
 *                   REACH PayPal to check: a network error, a token failure,
 *                   a timeout, an outage, an unusable response. Distinct from
 *                   `unverified` because it is RECOVERABLE: the answer exists,
 *                   Studio just does not have it yet. Studio answers these
 *                   with a retryable status so PayPal delivers again, and the
 *                   event can also be re-verified on demand from the UI.
 *                   Studio-internal vocabulary — PayPal has no such status.
 */
export type EventVerification =
  | "verified"
  | "studio-signed"
  | "polled"
  | "failed"
  | "unverified"
  | "verification-pending";

/**
 * Where a delivery entered Studio.
 *
 *   tunnel  — arrived over the public Cloudflare tunnel. Internet-reachable,
 *             so anyone can POST it: only PayPal's own verification counts.
 *   local   — arrived on the loopback interface (the emulator, the Sandbox
 *             simulator, the poller, a curl replay). Reaching it already means
 *             code execution on this machine, which is outside Studio's threat
 *             model.
 *   unknown — Studio did not record an origin. Only ever a stored row from
 *             before origin tracking existed: the safe reading of "we have no
 *             idea where this came from" is the strict one, so it is treated
 *             like tunnel traffic rather than trusted like loopback.
 */
export type DeliveryOrigin = "tunnel" | "local" | "unknown";

/** Why the policy refused to relay a delivery. */
export type ForwardBlockReason =
  | "signature-failed"
  | "unverified-tunnel"
  | "unverified-unknown-origin"
  | "verification-pending";

/** Operator-facing explanation for each refusal. Shown in the UI and logs. */
export const FORWARD_BLOCK_REASONS: Record<ForwardBlockReason, string> = {
  "signature-failed":
    "Signature verification returned FAILURE — this payload is forged or was " +
    "modified in transit. Studio stored it for inspection and did not forward it.",
  "unverified-tunnel":
    "Arrived through the public tunnel without a confirmed PayPal signature, " +
    "so Studio cannot tell it apart from a forged delivery. Stored for " +
    "inspection, not forwarded.",
  "unverified-unknown-origin":
    "Stored before Studio recorded where deliveries came from, and its " +
    "signature was never confirmed. Studio cannot tell whether it arrived " +
    "from the public tunnel or from this machine, so it is not forwarded.",
  "verification-pending":
    "Studio could not reach PayPal to check this signature. It is held, not " +
    "rejected: PayPal was asked to deliver again, and you can re-verify it " +
    "from here. Nothing is forwarded until PayPal answers.",
};

/**
 * Refusals the development bypass may lift. `verification-pending` is not one
 * of them: it is not a verdict to override but a missing answer, and the fix
 * is to get the answer (re-verify, or let PayPal redeliver). Forwarding it
 * would also break the exactly-once guarantee on the later upgrade.
 */
const BYPASSABLE: ReadonlySet<ForwardBlockReason> = new Set([
  "signature-failed",
  "unverified-tunnel",
  "unverified-unknown-origin",
]);

/** True when STUDIO_FORWARD_UNVERIFIED is allowed to override this refusal. */
export function isBypassable(reason: ForwardBlockReason): boolean {
  return BYPASSABLE.has(reason);
}

export interface ForwardDecision {
  /** Whether the delivery may be sent to STUDIO_FORWARD_URL. */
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

  // Held, not judged: Studio has not been able to ask PayPal yet. Forwarding
  // now would relay a payload that may still turn out to be forged.
  if (verification === "verification-pending") return "verification-pending";

  // Anything Studio could not authenticate is refused when it came off the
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

  // verified (PayPal), studio-signed (offline HMAC, local only), and polled
  // (fetched by Studio itself) all forward.
  return null;
}

/**
 * Decide whether a delivery may be relayed to the developer's app.
 * `overrideActive` is the resolved STUDIO_FORWARD_UNVERIFIED bypass — see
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

/**
 * State of the development-only bypass.
 *
 * `requested` is what the environment asked for; `active` is what Studio
 * honours. They differ when a gate refused it — `blockedBy` says which.
 */
export interface UnverifiedForwardOverride {
  requested: boolean;
  active: boolean;
  blockedBy: "live-mode" | null;
}

/** The environment variable that requests the bypass. */
export const UNVERIFIED_FORWARD_ENV = "STUDIO_FORWARD_UNVERIFIED";

/**
 * Resolve the bypass from the environment.
 *
 * It exists for one narrow local-development job: exercising your handler's
 * own rejection path against payloads Studio has already judged untrustworthy.
 * Two properties keep it from becoming a foothold:
 *
 *   • It is an environment variable, so only whoever starts the process can
 *     set it — a browser session, or anything that reaches Studio's
 *     unauthenticated UI, can never turn it on (same rule as STUDIO_ALLOW_LIVE).
 *   • It is refused outright whenever Studio points at live PayPal. Forwarding
 *     forged events at production money movement is never a dev convenience.
 *
 * Studio itself only ever binds loopback (see the `dev`/`start` scripts and
 * SECURITY.md), which is what makes "development-only" meaningful here.
 */
export function resolveUnverifiedForwardOverride(opts: {
  /** Raw value of STUDIO_FORWARD_UNVERIFIED. */
  flag: string | undefined;
  /** PAYPAL_ENVIRONMENT, as resolved by getEnvironment(). */
  environment: "sandbox" | "live";
}): UnverifiedForwardOverride {
  const requested = opts.flag === "true";
  if (!requested) return { requested: false, active: false, blockedBy: null };
  if (opts.environment === "live") {
    return { requested: true, active: false, blockedBy: "live-mode" };
  }
  return { requested: true, active: true, blockedBy: null };
}

/** One-line summary of the bypass state, for logs, health checks and the UI. */
export function describeOverride(o: UnverifiedForwardOverride): string {
  if (o.active) {
    return (
      `${UNVERIFIED_FORWARD_ENV}=true — deliveries that fail signature ` +
      `verification ARE being forwarded to your app. Development only: unset ` +
      `it to restore the fail-closed default.`
    );
  }
  if (o.blockedBy === "live-mode") {
    return (
      `${UNVERIFIED_FORWARD_ENV}=true was ignored: Studio is pointed at live ` +
      `PayPal, where forged deliveries are never forwarded.`
    );
  }
  return "Deliveries that fail signature verification are not forwarded.";
}
