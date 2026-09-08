import Link from "next/link";

export default function CancelPage() {
  return (
    <main className="status-shell">
      <section className="status-card" aria-labelledby="cancel-title">
        <p className="status-eyebrow">Checkout cancelled</p>
        <h1 id="cancel-title">No payment was captured</h1>
        <p className="status-copy">
          Your order remains unpaid. You can return to the shop and begin again
          whenever you are ready.
        </p>
        <Link className="checkout-button compact" href="/">
          <span>Return to shop</span>
          <span aria-hidden="true">→</span>
        </Link>
      </section>
    </main>
  );
}
