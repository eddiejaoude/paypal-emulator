"use client";

import { useEffect } from "react";

/**
 * The page could not render: most often a configuration the app refuses to
 * start with (src/lib/paypal-login.ts names the variable to fix), or a
 * database it could not open. Production builds hide the message from the
 * browser, so the copy points at the terminal, where Next logs it against
 * the digest shown here.
 */
export default function ErrorPage({
  error,
  retry,
}: {
  error: unknown;
  retry: () => void;
}) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  const digest =
    error instanceof Error &&
    "digest" in error &&
    typeof error.digest === "string"
      ? error.digest
      : null;

  return (
    <main className="page" id="main">
      <section className="card" aria-labelledby="error-title">
        <p className="eyebrow">Log in with PayPal</p>
        <h1 id="error-title">This page could not be loaded</h1>
        <div className="notice notice-error" role="alert">
          <p>
            The app could not read your sign-in state, so nothing changed. The
            terminal running this app names the setting or service to fix. Fix
            it, then retry.
          </p>
          {digest && (
            <p>
              Reference: <span className="mono">{digest}</span>
            </p>
          )}
        </div>
        <div className="auth-action">
          <button type="button" className="primary-button" onClick={retry}>
            Retry loading the page
          </button>
        </div>
      </section>
    </main>
  );
}
