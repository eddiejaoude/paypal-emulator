import Link from "next/link";

/**
 * Where PayPal sends the buyer who leaves the approval page without
 * approving. The subscription stays `APPROVAL_PENDING`, nothing is billed,
 * and no webhook grants access, so there is nothing for this page to undo.
 */
export default function SubscribeCancelPage() {
  return (
    <main className="page">
      <section className="card" aria-labelledby="cancel-title">
        <p className="eyebrow">Back from PayPal</p>
        <h1 id="cancel-title">You did not subscribe</h1>
        <p className="lead">
          The subscription was not approved, so nothing was charged and no
          access was granted. You can subscribe again whenever you are ready.
        </p>
        <Link className="button button-primary" href="/">
          See plans
        </Link>
      </section>
    </main>
  );
}
