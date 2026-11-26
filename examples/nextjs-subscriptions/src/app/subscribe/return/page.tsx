import Link from "next/link";

import { ACCESS_COPY } from "@/lib/access";
import { getSubscription, isValidPayPalId } from "@/lib/paypal";
import { loadStore } from "@/lib/store";

export const dynamic = "force-dynamic";

/**
 * Where PayPal sends the buyer after they approve. PayPal names the
 * subscription as `subscription_id` (with `ba_token` and `token` beside it,
 * which this app does not need). The page reads the subscription back from
 * PayPal rather than trusting the query: a return URL is a link anyone can
 * open.
 */
export default async function SubscribeReturnPage({
  searchParams,
}: PageProps<"/subscribe/return">) {
  const { subscription_id: value } = await searchParams;
  const subscriptionId = typeof value === "string" ? value : "";
  const store = await loadStore();
  const stored = isValidPayPalId(subscriptionId)
    ? store.subscriptions[subscriptionId]
    : undefined;

  if (!stored) {
    return (
      <main className="page">
        <section className="card" aria-labelledby="return-title">
          <h1 id="return-title">This return link is not one of ours</h1>
          <p className="lead">
            It does not name a subscription this app created. Start from the
            plans page to subscribe.
          </p>
          <Link className="button button-primary" href="/">
            See plans
          </Link>
        </section>
      </main>
    );
  }

  const subscription = await getSubscription(stored.id, crypto.randomUUID());
  return (
    <main className="page">
      <section className="card" aria-labelledby="return-title">
        <p className="eyebrow">Back from PayPal</p>
        {/* PayPal Emulator delivers the activation webhook in the background,
            so the buyer can be back before it lands: the heading follows the
            access the handler recorded, not PayPal's status. */}
        <h1 id="return-title">
          {stored.access === "granted"
            ? "Your subscription is active"
            : "Thanks for subscribing"}
        </h1>
        {subscription.ok ? (
          <p className="lead">
            PayPal reports subscription {stored.id} as{" "}
            <strong>{subscription.value.status}</strong>.
          </p>
        ) : (
          <p className="form-error" role="alert">
            {subscription.message}
          </p>
        )}
        <dl className="summary">
          <div>
            <dt>Access</dt>
            <dd>{ACCESS_COPY[stored.access].label}</dd>
          </div>
        </dl>
        <p>{ACCESS_COPY[stored.access].detail}</p>
        <Link className="button button-primary" href="/account">
          Go to your account
        </Link>
      </section>
    </main>
  );
}
