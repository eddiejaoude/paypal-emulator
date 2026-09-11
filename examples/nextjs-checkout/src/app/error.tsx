"use client";

import Link from "next/link";

export default function ErrorPage({ reset }: { reset: () => void }) {
  return (
    <main className="status-shell">
      <section className="status-card" aria-labelledby="error-title">
        <p className="status-eyebrow">Checkout interrupted</p>
        <h1 id="error-title">The checkout could not be loaded</h1>
        <p className="status-copy">
          Check that the payment target shown at the top of the page can be
          reached, then retry this page or return to the shop.
        </p>
        <div className="status-actions">
          <button
            type="button"
            className="checkout-button compact"
            onClick={reset}
          >
            <span>Retry checkout</span>
            <span aria-hidden="true">→</span>
          </button>
          <Link className="text-link" href="/">
            Return to shop
          </Link>
        </div>
      </section>
    </main>
  );
}
