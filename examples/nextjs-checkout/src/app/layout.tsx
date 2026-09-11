import type { Metadata } from "next";

import { selectCheckoutTarget, selectedCheckoutTarget } from "@/app/actions";
import "@/app/globals.css";
import { CHECKOUT_TARGET_COPY, CHECKOUT_TARGETS } from "@/lib/paypal";

export const metadata: Metadata = {
  title: "Cedar & Finch checkout demo",
  description:
    "An independent Next.js storefront demonstrating a local PayPal Studio checkout.",
};

// The target governs every request this app makes, not the storefront alone,
// so the control sits above the shop in the layout and stays visible through
// approval, capture, and the status pages. Reading the cookie here makes the
// whole app dynamic, which a local demo already is.
export default async function RootLayout({ children }: LayoutProps<"/">) {
  const target = await selectedCheckoutTarget();

  return (
    <html lang="en">
      <body>
        <section className="app-bar" aria-label="Payment target">
          <div className="app-bar-inner">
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
              <span className="target-chip">
                Active target: {CHECKOUT_TARGET_COPY[target].label}
              </span>
              <span className="target-note">
                {CHECKOUT_TARGET_COPY[target].activeNote}
              </span>
            </p>
          </div>
        </section>
        {children}
      </body>
    </html>
  );
}
