"use client";

import Link from "next/link";

export default function ErrorPage({ reset }: { reset: () => void }) {
  return (
    <main className="page">
      <section className="card" aria-labelledby="error-title">
        <h1 id="error-title">This page could not be loaded</h1>
        <p className="lead">
          Check that PayPal Emulator is running and that this app&apos;s data
          directory can be read, then retry the page. The terminal running this
          app logs the reason.
        </p>
        <div className="actions">
          <button
            type="button"
            className="button button-primary"
            onClick={reset}
          >
            Retry this page
          </button>
          <Link className="text-link" href="/">
            Return to plans
          </Link>
        </div>
      </section>
    </main>
  );
}
