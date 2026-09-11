import { selectCheckoutTarget, selectedCheckoutTarget } from "@/app/actions";
import { CheckoutForm } from "@/app/checkout-form";
import { CHECKOUT_TARGET_COPY, CHECKOUT_TARGETS } from "@/lib/paypal";
import { formatProductPrice, PRODUCT } from "@/lib/product";

export const dynamic = "force-dynamic";

export default async function Home() {
  const target = await selectedCheckoutTarget();

  return (
    <main className="shop-page">
      <header className="shop-header">
        <div className="brand-lockup">
          <a
            className="wordmark"
            href="#product"
            aria-label="Cedar and Finch home"
          >
            Cedar <span aria-hidden="true">&</span> Finch
          </a>
          <span className="demo-badge">Demo</span>
        </div>
        <p className="edition">Checkout study 01</p>
      </header>

      <section className="target-bar" aria-label="Payment target">
        <form action={selectCheckoutTarget} className="target-form">
          <fieldset className="target-options">
            <legend>Send this demo&apos;s API calls to</legend>
            {CHECKOUT_TARGETS.map((option) => (
              <label className="target-option" key={option}>
                <input
                  defaultChecked={option === target}
                  name="target"
                  type="radio"
                  value={option}
                />
                <span>{CHECKOUT_TARGET_COPY[option].label}</span>
              </label>
            ))}
          </fieldset>
          <button className="target-submit" type="submit">
            Switch target
          </button>
        </form>
        <p className="target-status" role="status">
          <strong>Active target: {CHECKOUT_TARGET_COPY[target].label}.</strong>{" "}
          {CHECKOUT_TARGET_COPY[target].activeNote}
        </p>
      </section>

      <section
        className="product-layout"
        id="product"
        aria-labelledby="product-title"
      >
        <div className="product-art" aria-hidden="true">
          <div className="sun-disc" />
          <div className="table-line" />
          <div className="brewer">
            <div className="brewer-rim" />
            <div className="brewer-body" />
          </div>
          <div className="cup">
            <div className="cup-body" />
            <div className="cup-handle" />
          </div>
          <p className="art-caption">Form 04 · chalk glaze</p>
        </div>

        <div className="product-copy">
          <p className="eyebrow">{PRODUCT.eyebrow}</p>
          <h1 id="product-title">{PRODUCT.name}</h1>
          <p className="price">{formatProductPrice()}</p>
          <p className="description">{PRODUCT.description}</p>

          <ul className="product-facts" aria-label="Product details">
            <li>Two-piece stoneware set</li>
            <li>Dishwasher safe</li>
            <li>Made in small batches</li>
          </ul>

          <CheckoutForm
            note={CHECKOUT_TARGET_COPY[target].checkoutNote}
            requestId={crypto.randomUUID()}
          />
        </div>
      </section>

      <section className="studio-story" aria-labelledby="studio-story-title">
        <div>
          <p className="eyebrow">Behind this checkout</p>
          <h2 id="studio-story-title">A separate app, connected locally</h2>
        </div>
        <ol>
          <li>
            <span>01</span>
            This shop creates an order through Studio&apos;s recording proxy.
          </li>
          <li>
            <span>02</span>
            Studio opens its local buyer approval page and records the payment.
          </li>
          <li>
            <span>03</span>
            Capture sends a signed webhook back to this app on port 2998.
          </li>
        </ol>
        <a
          className="studio-link"
          href="http://127.0.0.1:2999/dashboard/requests"
        >
          Open API Requests in Studio <span aria-hidden="true">↗</span>
        </a>
      </section>

      <footer className="shop-footer">
        <span>Cedar & Finch</span>
        <span>Local checkout proof of concept</span>
      </footer>
    </main>
  );
}
