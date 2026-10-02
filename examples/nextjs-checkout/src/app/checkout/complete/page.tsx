import Link from "next/link";
import { redirect } from "next/navigation";

import { checkoutOrderTarget } from "@/app/actions";
import { CaptureForm } from "@/app/checkout/complete/capture-form";
import { CHECKOUT_TARGET_COPY, getOrder, isValidOrderId } from "@/lib/paypal";
import {
  completedProductCapture,
  formatProductPrice,
  PRODUCT,
} from "@/lib/product";

type CompletePageProps = {
  searchParams: Promise<{ token?: string | string[] }>;
};

export default async function CompletePage({
  searchParams,
}: CompletePageProps) {
  const tokenValue = (await searchParams).token;
  const orderId = typeof tokenValue === "string" ? tokenValue : "";
  const target = await checkoutOrderTarget(orderId);

  if (!isValidOrderId(orderId) || !target) {
    return (
      <StatusPage
        eyebrow="Checkout could not continue"
        title="This checkout link is not valid"
        body="Return to the shop and begin a new checkout from this browser."
      />
    );
  }

  const order = await getOrder(orderId, crypto.randomUUID(), target);
  if (!order.ok) {
    return (
      <StatusPage
        eyebrow="Order status unavailable"
        title="We could not confirm the approval"
        body={order.message}
      />
    );
  }

  if (order.value.status === "COMPLETED") {
    if (completedProductCapture(order.value)) {
      redirect(`/checkout/success?token=${encodeURIComponent(order.value.id)}`);
    }

    return (
      <StatusPage
        eyebrow="Payment details need review"
        title="We could not confirm the captured payment"
        body={`The order reports completion, but its capture status or total does not match this checkout. ${CHECKOUT_TARGET_COPY[target].inspect}`}
      />
    );
  }

  if (order.value.status !== "APPROVED") {
    return (
      <StatusPage
        eyebrow="Approval is still required"
        title="The payment has not been approved"
        body="Return to the shop and reopen checkout. No payment has been captured."
      />
    );
  }

  return (
    <main className="status-shell">
      <section className="status-card" aria-labelledby="capture-title">
        <p className="status-eyebrow">Buyer approval received</p>
        <h1 id="capture-title">Complete your order</h1>
        <p className="status-copy">
          PayPal approved the order. Capture is a separate server-side step, as
          it is in a production integration.
        </p>
        <dl className="order-summary">
          <div>
            <dt>Item</dt>
            <dd>{PRODUCT.name}</dd>
          </div>
          <div>
            <dt>Total</dt>
            <dd>{formatProductPrice()}</dd>
          </div>
          <div>
            <dt>Order reference</dt>
            <dd className="order-reference">{order.value.id}</dd>
          </div>
        </dl>
        <CaptureForm orderId={order.value.id} requestId={crypto.randomUUID()} />
        <Link className="text-link" href="/">
          Return to shop
        </Link>
      </section>
    </main>
  );
}

function StatusPage({
  eyebrow,
  title,
  body,
}: {
  eyebrow: string;
  title: string;
  body: string;
}) {
  return (
    <main className="status-shell">
      <section className="status-card" aria-labelledby="status-title">
        <p className="status-eyebrow">{eyebrow}</p>
        <h1 id="status-title">{title}</h1>
        <p className="status-copy">{body}</p>
        <Link className="checkout-button compact" href="/">
          <span>Return to shop</span>
          <span aria-hidden="true">→</span>
        </Link>
      </section>
    </main>
  );
}
