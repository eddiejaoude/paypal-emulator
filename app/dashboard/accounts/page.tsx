import { getEnvironment } from "@/lib/env";
import { IconExternal } from "@/components/ui/icons";

import type { Metadata } from "next";
import { navLabel } from "@/components/layout/nav-items";

export const metadata: Metadata = { title: navLabel("accounts") };

// ─── Page ─────────────────────────────────────────────────────────────────────
//
// PayPal has no public REST endpoint for listing sandbox test accounts —
// they are managed in the Developer Dashboard (developer.paypal.com →
// Testing Tools → Sandbox Accounts). Studio used to call an undocumented
// /v1/customer/sandbox/accounts endpoint and render its failures as an empty
// account list; this page now says the honest thing and links to the portal.

export default async function AccountsPage() {
  const env = getEnvironment();

  return (
    <div className="flex flex-col gap-8 p-4 sm:p-6 lg:p-8">
      {/* Header */}
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">Sandbox Accounts</h1>
        <p className="mt-1 text-sm text-zinc-400">
          Login credentials for your sandbox environment. Use the personal
          account to approve orders and subscriptions at{" "}
          <a
            href="https://sandbox.paypal.com"
            target="_blank"
            rel="noopener noreferrer"
            className="text-zinc-400 underline underline-offset-2 hover:text-zinc-200"
          >
            sandbox.paypal.com
          </a>
          .
        </p>
      </div>

      {/* Live mode — accounts only exist in sandbox */}
      {env === "live" && (
        <div className="flex items-start gap-3 rounded-lg border border-amber-900/50 bg-amber-950/20 px-5 py-4">
          <span className="mt-0.5 h-2 w-2 flex-shrink-0 rounded-full bg-amber-400" />
          <div>
            <p className="text-sm font-medium text-amber-300">
              Live environment active
            </p>
            <p className="mt-0.5 text-xs text-amber-500">
              Sandbox accounts only exist in the sandbox environment. Set{" "}
              <code className="font-mono text-amber-400">
                PAYPAL_ENVIRONMENT=sandbox
              </code>{" "}
              to use this page.
            </p>
          </div>
        </div>
      )}

      {/* Where the accounts live */}
      <div className="flex items-start gap-3 rounded-lg border border-zinc-800 bg-zinc-900/50 px-5 py-4">
        <svg
          width="16"
          height="16"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden
          className="mt-0.5 flex-shrink-0 text-zinc-500"
        >
          <circle cx="8" cy="8" r="7" stroke="currentColor" strokeWidth="1.5" />
          <path
            d="M8 7v4M8 5v.5"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
        <div>
          <p className="text-sm font-medium text-zinc-300">
            Sandbox accounts are managed in the PayPal Developer Dashboard
          </p>
          <p className="mt-0.5 text-xs text-zinc-400">
            PayPal does not offer a public API for listing sandbox accounts or
            their passwords. Open{" "}
            <strong className="text-zinc-400">
              Testing Tools → Sandbox Accounts
            </strong>{" "}
            in the developer portal to view emails, set passwords, and create
            new business or personal accounts — then use them at
            sandbox.paypal.com.
          </p>
        </div>
      </div>

      {/* Quick links */}
      <section>
        <h2 className="mb-3 text-xs font-semibold uppercase tracking-widest text-zinc-400">
          Quick Links
        </h2>
        <div className="grid gap-3 sm:grid-cols-2">
          <a
            href="https://sandbox.paypal.com"
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center justify-between rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-4 transition-colors hover:border-zinc-700 hover:bg-zinc-800"
          >
            <div>
              <p className="text-sm font-medium text-zinc-200">
                sandbox.paypal.com
              </p>
              <p className="mt-0.5 text-xs text-zinc-400">
                Log in as the personal account to approve orders and
                subscriptions
              </p>
            </div>
            <IconExternal />
          </a>
          <a
            href="https://developer.paypal.com/dashboard/accounts"
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center justify-between rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-4 transition-colors hover:border-zinc-700 hover:bg-zinc-800"
          >
            <div>
              <p className="text-sm font-medium text-zinc-200">
                Developer portal — Accounts
              </p>
              <p className="mt-0.5 text-xs text-zinc-400">
                View emails, reset passwords, and manage sandbox accounts
              </p>
            </div>
            <IconExternal />
          </a>
        </div>
      </section>

      {/* How-to guide */}
      <section>
        <h2 className="mb-3 text-xs font-semibold uppercase tracking-widest text-zinc-400">
          How to approve a test payment
        </h2>
        <ol className="space-y-3 rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-4">
          {[
            "Create an order or subscription from the Sandbox page.",
            "Copy the approve URL from the result and open it in a browser.",
            "Log in with the personal (buyer) sandbox account credentials.",
            "Approve the payment — PayPal will fire a webhook to your registered endpoint.",
          ].map((step, i) => (
            <li key={i} className="flex items-start gap-3">
              <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full border border-zinc-700 bg-zinc-800 font-mono text-xs text-zinc-400">
                {i + 1}
              </span>
              <span className="text-sm text-zinc-400">{step}</span>
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}
