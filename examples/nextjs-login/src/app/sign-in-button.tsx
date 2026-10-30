"use client";

import { useState } from "react";

import { authClient } from "@/lib/auth-client";
import { PAYPAL_PROVIDER_ID } from "@/lib/paypal-login";
import { signInStartError } from "@/lib/sign-in-errors";

type Status =
  { kind: "idle" } | { kind: "starting" } | { kind: "failed"; message: string };

/**
 * Starts Log in with PayPal through Better Auth's client: `signIn.social`
 * asks the server for the provider's authorization URL, then navigates the
 * browser there. Better Auth's callback brings the browser back to `/`,
 * signed in or with `?error=`, so this component only ever reports a sign-in
 * that never started.
 */
export function SignInButton() {
  const [status, setStatus] = useState<Status>({ kind: "idle" });

  async function signIn() {
    if (status.kind === "starting") return;
    setStatus({ kind: "starting" });
    try {
      const { error } = await authClient.signIn.social({
        provider: PAYPAL_PROVIDER_ID,
        callbackURL: "/",
        errorCallbackURL: "/",
      });
      if (error) {
        console.error("Log in with PayPal could not start", error);
        setStatus({ kind: "failed", message: signInStartError(error.status) });
      }
    } catch (thrown: unknown) {
      console.error("Log in with PayPal could not start", thrown);
      setStatus({ kind: "failed", message: signInStartError(undefined) });
    }
  }

  return (
    <div className="auth-action">
      <button
        type="button"
        className="primary-button"
        onClick={signIn}
        aria-disabled={status.kind === "starting"}
      >
        Log in with PayPal
      </button>
      <p className="action-status" role="status" aria-live="polite">
        {status.kind === "starting" ? "Opening the PayPal sign-in page." : ""}
      </p>
      {status.kind === "failed" && (
        <p className="notice notice-error" role="alert">
          {status.message}
        </p>
      )}
    </div>
  );
}
