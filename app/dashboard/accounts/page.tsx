import { hasStoredCredentials } from "@/lib/state-store";
import { ADD_SANDBOX_HINT } from "@/lib/setup-credentials";
import { IconExternal } from "@/components/ui/icons";
import Link from "next/link";
import { REJECTION_TRIGGERS, TEST_CARDS } from "@/lib/test-cards";

import type { Metadata } from "next";
import { navLabel } from "@/components/layout/nav-items";
import { SectionLabel } from "@/components/ui/section-label";
import { CARD } from "@/components/ui/card";
import { cn } from "@/lib/cn";

export const metadata: Metadata = { title: navLabel("accounts") };

// ─── Page ─────────────────────────────────────────────────────────────────────
//
// PayPal has no public REST endpoint for listing sandbox test accounts —
// they are managed in the Developer Dashboard (developer.paypal.com →
// Testing Tools → Sandbox Accounts). PayPal Emulator used to call an undocumented
// /v1/customer/sandbox/accounts endpoint and render its failures as an empty
// account list; this page now says the honest thing and links to the portal.

export default async function AccountsPage() {
  const credentialsOk = hasStoredCredentials();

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

      {/* The accounts below belong to a sandbox app. With no stored sandbox
          PayPal Emulator cannot act as that app, so the page says so rather than
          reading as a list the developer can already drive from here. */}
      {!credentialsOk && (
        <div className="flex items-start gap-3 rounded-lg border border-amber-900/50 bg-amber-950/20 px-5 py-4">
          <span className="mt-0.5 h-2 w-2 flex-shrink-0 rounded-full bg-amber-400" />
          <div>
            <p className="text-sm font-medium text-amber-300">No sandbox yet</p>
            <p className="mt-0.5 text-xs text-amber-500">
              Sandbox accounts belong to a sandbox app. Add a sandbox{" "}
              {ADD_SANDBOX_HINT} so PayPal Emulator can act as that app.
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
            new business or personal accounts. Then use them at
            sandbox.paypal.com.
          </p>
        </div>
      </div>

      {/* Quick links */}
      <section>
        <SectionLabel className="mb-3">Quick Links</SectionLabel>
        <div className="grid gap-3 sm:grid-cols-2">
          <a
            href="https://sandbox.paypal.com"
            target="_blank"
            rel="noopener noreferrer"
            className={cn(
              CARD,
              "flex items-center justify-between transition-colors hover:border-zinc-700 hover:bg-zinc-800",
            )}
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
            className={cn(
              CARD,
              "flex items-center justify-between transition-colors hover:border-zinc-700 hover:bg-zinc-800",
            )}
          >
            <div>
              <p className="text-sm font-medium text-zinc-200">
                Developer portal: Accounts
              </p>
              <p className="mt-0.5 text-xs text-zinc-400">
                View emails, reset passwords, and manage sandbox accounts
              </p>
            </div>
            <IconExternal />
          </a>
        </div>
      </section>

      {/* Test cards — the numbers the emulator answers like sandbox does */}
      <section>
        <SectionLabel className="mb-3">Test cards</SectionLabel>
        <p className="mb-3 text-xs text-zinc-400">
          PayPal Emulator&apos;s emulator answers these numbers the way sandbox
          does, so a card integration is testable offline: pass one as{" "}
          <code className="font-mono text-[10px]">payment_source.card</code> in
          your own create-order call, or pick it from{" "}
          <Link href="/dashboard/explorer?op=POST%20%2Fv2%2Fcheckout%2Forders">
            API Explorer &rarr; Create order &rarr; Test scenarios
          </Link>
          , which inserts the number and shows the answer to expect. Use a
          future expiry and any 3-digit CVV. The{" "}
          <Link href="/docs/vault">vault and card flows</Link> page walks the
          whole path.
        </p>
        <div className="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-900">
          <table className="w-full min-w-[36rem] text-sm">
            <thead>
              <tr className="border-b border-zinc-800">
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Number
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Brand
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Scenario
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  What the emulator answers
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800">
              {TEST_CARDS.map((card) => (
                <tr
                  key={card.number}
                  className="transition-colors hover:bg-zinc-800/40"
                >
                  <td className="px-5 py-3 font-mono text-xs text-zinc-300">
                    {card.number}
                  </td>
                  <td className="px-5 py-3 text-xs text-zinc-400">
                    {card.brand}
                  </td>
                  <td className="px-5 py-3 text-xs text-zinc-400">
                    {card.scenario}
                  </td>
                  <td className="px-5 py-3 text-xs text-zinc-400">
                    {card.threeDSecure
                      ? `${card.threeDSecure.challenge ? "payer-action link, then " : ""}liability_shift ${card.threeDSecure.liabilityShift}` +
                        (card.threeDSecure.authenticationStatus
                          ? ` · authentication_status ${card.threeDSecure.authenticationStatus}`
                          : "") +
                        ` · enrollment_status ${card.threeDSecure.enrollmentStatus}`
                      : "COMPLETED capture in the create call"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Rejection triggers */}
      <section>
        <SectionLabel className="mb-3">Rejection triggers</SectionLabel>
        <p className="mb-3 text-xs text-zinc-400">
          Put one of these in the card&apos;s{" "}
          <code className="font-mono text-[10px]">name</code> (or its first
          billing address line) and the processor refuses the payment: the order
          still reads <span className="font-mono">COMPLETED</span> while the
          capture reads <span className="font-mono">DECLINED</span> and carries
          the response code below. Values are case-sensitive.
        </p>
        <div className="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-900">
          <table className="w-full min-w-[30rem] text-sm">
            <thead>
              <tr className="border-b border-zinc-800">
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Trigger
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  response_code
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Meaning
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800">
              {REJECTION_TRIGGERS.map((trigger) => (
                <tr
                  key={trigger.trigger}
                  className="transition-colors hover:bg-zinc-800/40"
                >
                  <td className="px-5 py-3 font-mono text-xs text-zinc-300">
                    {trigger.trigger}
                  </td>
                  <td className="px-5 py-3 font-mono text-xs text-zinc-400">
                    {trigger.responseCode}
                  </td>
                  <td className="px-5 py-3 text-xs text-zinc-400">
                    {trigger.meaning}
                    {!trigger.retryable && ". Do not retry the same card."}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* How-to guide */}
      <section>
        <SectionLabel className="mb-3">
          How to approve a test payment
        </SectionLabel>
        <ol className={cn(CARD, "space-y-3")}>
          {[
            "Create an order or subscription in the Test Lab.",
            "Copy the approve URL from the result and open it in a browser.",
            "Log in with the personal (buyer) sandbox account credentials.",
            "Approve the payment. PayPal will fire a webhook to your registered endpoint.",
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
