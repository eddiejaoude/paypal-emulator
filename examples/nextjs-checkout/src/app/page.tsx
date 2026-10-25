import { selectedCheckoutTarget } from "@/app/actions";
import { CheckoutForm } from "@/app/checkout-form";
import { CHECKOUT_TARGET_COPY, checkoutDashboardUrl } from "@/lib/paypal";
import { formatProductPrice, PRODUCT } from "@/lib/product";

export const dynamic = "force-dynamic";

export default async function Home() {
  const target = await selectedCheckoutTarget();
  const copy = CHECKOUT_TARGET_COPY[target];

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
            note={copy.checkoutNote}
            requestId={crypto.randomUUID()}
          />
        </div>
      </section>

      <section
        className="paypal-emulator-story"
        aria-labelledby="paypal-emulator-story-title"
      >
        <div>
          <p className="eyebrow">Behind this checkout</p>
          <h2 id="paypal-emulator-story-title">{copy.storyTitle}</h2>
          <p className="story-switch">{copy.otherTarget}</p>
        </div>
        <ol>
          {copy.storySteps.map((step, index) => (
            <li key={step}>
              <span>{`0${index + 1}`}</span>
              {step}
            </li>
          ))}
        </ol>
        <a className="paypal-emulator-link" href={checkoutDashboardUrl(target)}>
          {copy.dashboardLabel} <span aria-hidden="true">↗</span>
        </a>
      </section>

      <footer className="shop-footer">
        <span>Cedar &amp; Finch</span>
        <span>Checkout proof of concept, {copy.label}</span>
      </footer>
    </main>
  );
}
