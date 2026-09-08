import Link from "next/link";

import { checkoutBelongsToSession } from "@/app/actions";
import { getOrder, isValidOrderId } from "@/lib/paypal";
import { formatProductPrice, PRODUCT } from "@/lib/product";

type SuccessPageProps = {
  searchParams: Promise<{ token?: string | string[] }>;
};

export default async function SuccessPage({ searchParams }: SuccessPageProps) {
  const tokenValue = (await searchParams).token;
  const orderId = typeof tokenValue === "string" ? tokenValue : "";
  const belongsToSession = await checkoutBelongsToSession(orderId);
  const order =
    isValidOrderId(orderId) && belongsToSession
      ? await getOrder(orderId)
      : null;

  const completed = order?.ok && order.value.status === "COMPLETED";

  return (
    <main className="status-shell success-shell">
      <section className="status-card" aria-labelledby="success-title">
        <div className="success-mark" aria-hidden="true">
          ✓
        </div>
        <p className="status-eyebrow">
          {completed ? "Payment captured" : "Checkout status unavailable"}
        </p>
        <h1 id="success-title">
          {completed
            ? "Your morning ritual is on its way"
            : "We could not confirm the order"}
        </h1>
        <p className="status-copy">
          {completed
            ? "The capture completed through Studio. Open Studio to inspect the order request, payment, and forwarded webhook."
            : "Return to the shop and try again. If the problem continues, inspect API Requests in Studio."}
        </p>
        {completed ? (
          <dl className="order-summary">
            <div>
              <dt>Item</dt>
              <dd>{PRODUCT.name}</dd>
            </div>
            <div>
              <dt>Paid</dt>
              <dd>{formatProductPrice()}</dd>
            </div>
            <div>
              <dt>Capture reference</dt>
              <dd className="order-reference">
                {order.value.captureId ?? "Recorded in Studio"}
              </dd>
            </div>
          </dl>
        ) : null}
        <div className="status-actions">
          <Link className="checkout-button compact" href="/">
            <span>Return to shop</span>
            <span aria-hidden="true">→</span>
          </Link>
          <a
            className="text-link"
            href="http://127.0.0.1:2999/dashboard/requests"
          >
            Inspect in Studio
          </a>
        </div>
      </section>
    </main>
  );
}
