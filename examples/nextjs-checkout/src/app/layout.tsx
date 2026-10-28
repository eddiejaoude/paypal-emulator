import type { Metadata } from "next";

import { selectedCheckoutTarget } from "@/app/actions";
import "@/app/globals.css";
import { TargetForm } from "@/app/target-form";
import { CHECKOUT_TARGET_COPY, CHECKOUT_TARGETS } from "@/lib/paypal";

export const metadata: Metadata = {
  title: "Cedar & Finch checkout demo",
  description:
    "An independent Next.js storefront demonstrating a local PayPal Emulator checkout.",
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
            {/* React resets a form after its action resolves, which leaves a
                controlled radio's DOM out of step with the state React still
                holds. Keying on the active target remounts the control with
                the applied value instead. */}
            <TargetForm
              active={target}
              key={target}
              options={CHECKOUT_TARGETS.map((option) => ({
                value: option,
                label: CHECKOUT_TARGET_COPY[option].label,
              }))}
            />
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
