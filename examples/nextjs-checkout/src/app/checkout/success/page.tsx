import Link from "next/link";

import { checkoutBelongsToSession } from "@/app/actions";
import { getOrder, isValidOrderId } from "@/lib/paypal";
import {
  completedProductCapture,
  formatCapturePrice,
  PRODUCT,
} from "@/lib/product";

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

  const capture = order?.ok ? completedProductCapture(order.value) : null;
  const paymentNeedsReview =
    order?.ok && order.value.status === "COMPLETED" && !capture;
  const eyebrow = capture
    ? "Payment captured"
    : paymentNeedsReview
      ? "Payment details need review"
      : "Checkout status unavailable";
  const title = capture
    ? "Your morning ritual is on its way"
    : paymentNeedsReview
      ? "We could not confirm the captured payment"
      : "We could not confirm the order";
  const body = capture
    ? "The capture completed through Studio. Open Studio to inspect the order request, payment, and forwarded webhook."
    : paymentNeedsReview
      ? "The order reports completion, but its capture status or total does not match this checkout. Inspect API Requests in Studio before trying again."
      : "Return to the shop and try again. If the problem continues, inspect API Requests in Studio.";

  return (
    <main className="status-shell success-shell">
      <section className="status-card" aria-labelledby="success-title">
        {capture ? (
          <div className="success-mark" aria-hidden="true">
            ✓
          </div>
        ) : null}
        <p className="status-eyebrow">{eyebrow}</p>
        <h1 id="success-title">{title}</h1>
        <p className="status-copy">{body}</p>
        {capture ? (
          <dl className="order-summary">
            <div>
              <dt>Item</dt>
              <dd>{PRODUCT.name}</dd>
            </div>
            <div>
              <dt>Paid</dt>
              <dd>{formatCapturePrice(capture)}</dd>
            </div>
            <div>
              <dt>Capture reference</dt>
              <dd className="order-reference">{capture.id}</dd>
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
