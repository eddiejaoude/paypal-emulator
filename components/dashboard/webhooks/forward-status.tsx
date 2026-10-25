/**
 * What PayPal Emulator is doing with deliveries right now, said at the top of the page:
 * how many are held awaiting verification, and whether the fail-closed forward
 * policy is being bypassed. Loud on purpose — while the bypass is on, PayPal Emulator
 * relays payloads it has already judged forged.
 */

export function ForwardStatus({
  heldForVerification,
  overrideActive,
}: {
  /** Deliveries PayPal Emulator is holding until PayPal answers — not rejected. */
  heldForVerification: number;
  /** Resolved PAYPAL_EMULATOR_FORWARD_UNVERIFIED bypass (see lib/webhook-policy). */
  overrideActive: boolean;
}) {
  return (
    <>
      {heldForVerification > 0 && (
        <div
          role="alert"
          data-testid="verification-pending-banner"
          className="rounded-lg border border-amber-800 bg-amber-950/40 px-4 py-3"
        >
          <p className="text-sm font-medium text-amber-300">
            {heldForVerification}{" "}
            {heldForVerification === 1 ? "delivery is" : "deliveries are"} held
            awaiting signature verification.
          </p>
          <p className="mt-1 text-xs text-amber-200/80">
            PayPal Emulator could not reach PayPal to check them, so it answered
            with a retryable status instead of accepting them. PayPal will
            deliver them again. Open one and choose{" "}
            <strong>Re-verify signature</strong> to ask PayPal now. Nothing is
            forwarded or applied until an answer arrives.
          </p>
        </div>
      )}

      {/* The bypass is loud on purpose: while it is on, PayPal Emulator relays
            payloads it has already judged forged. */}
      {overrideActive && (
        <div
          role="alert"
          data-testid="unverified-forward-banner"
          className="rounded-lg border border-red-800 bg-red-950/40 px-4 py-3"
        >
          <p className="text-sm font-medium text-red-300">
            PAYPAL_EMULATOR_FORWARD_UNVERIFIED=true: deliveries that fail
            signature verification are being forwarded to your app.
          </p>
          <p className="mt-1 text-xs text-red-200/80">
            Development only. Forwarded rejects carry
            <code className="mx-1 font-mono">
              x-paypal-emulator-forward-override
            </code>
            so your handler can still refuse them. Unset the variable and
            restart PayPal Emulator to restore the fail-closed default.
          </p>
        </div>
      )}
    </>
  );
}
