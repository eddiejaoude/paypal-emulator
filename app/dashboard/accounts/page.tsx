import {
  getPayPalToken,
  fetchPayPalSandboxAccounts,
  type SandboxAccount,
} from "@/lib/paypal-api";
import { getEnvironment, hasCredentials } from "@/lib/env";
import { CopyButton } from "@/components/ui/copy-button";
import { IconExternal } from "@/components/ui/icons";

// ─── Account card ─────────────────────────────────────────────────────────────

function AccountCard({ account }: { account: SandboxAccount }) {
  const isBusiness = account.type === "BUSINESS";
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900 p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 text-xs text-zinc-400">
            {isBusiness ? "Business" : "Personal"}
          </span>
          {account.currency && (
            <span className="font-mono text-xs text-zinc-600">
              {account.currency}
            </span>
          )}
          {account.country && (
            <span className="font-mono text-xs text-zinc-600">
              {account.country}
            </span>
          )}
        </div>
        <CopyButton text={account.email} label="Copy email" />
      </div>

      <p className="mt-3 font-mono text-sm text-zinc-100 break-all">
        {account.email}
      </p>

      {account.name && (
        <p className="mt-1 text-xs text-zinc-500">{account.name}</p>
      )}

      <p className="mt-4 text-xs text-zinc-600">
        {isBusiness
          ? "Receives payments — use as your merchant account."
          : "Approves payments — use this to log in and approve orders or subscriptions."}
      </p>
    </div>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default async function AccountsPage() {
  const env = getEnvironment();
  const hasCreds = hasCredentials();

  let accounts: SandboxAccount[] = [];
  let fetchError: string | null = null;

  if (hasCreds && env === "sandbox") {
    try {
      const token = await getPayPalToken();
      accounts = await fetchPayPalSandboxAccounts(token);
    } catch (err) {
      fetchError =
        err instanceof Error ? err.message : "Failed to fetch accounts";
    }
  }

  return (
    <div className="flex flex-col gap-8 p-8">
      {/* Header */}
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">Sandbox Accounts</h1>
        <p className="mt-1 text-sm text-zinc-500">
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

      {/* No credentials */}
      {!hasCreds && (
        <div className="flex items-start gap-3 rounded-lg border border-amber-900/50 bg-amber-950/30 px-5 py-4">
          <span className="mt-0.5 h-2 w-2 flex-shrink-0 rounded-full bg-amber-400" />
          <div>
            <p className="text-sm font-medium text-amber-300">
              Credentials required
            </p>
            <p className="mt-0.5 text-xs text-amber-500">
              Add{" "}
              <code className="font-mono text-amber-400">PAYPAL_CLIENT_ID</code>{" "}
              and{" "}
              <code className="font-mono text-amber-400">
                PAYPAL_CLIENT_SECRET
              </code>{" "}
              to your .env to fetch sandbox accounts.
            </p>
          </div>
        </div>
      )}

      {/* API error */}
      {fetchError && (
        <div className="flex items-start gap-3 rounded-lg border border-red-900/60 bg-red-950/20 px-5 py-4">
          <span className="mt-0.5 h-2 w-2 flex-shrink-0 rounded-full bg-red-400" />
          <div>
            <p className="text-sm font-medium text-red-300">
              Could not fetch accounts
            </p>
            <p className="mt-1 font-mono text-xs text-red-500">{fetchError}</p>
          </div>
        </div>
      )}

      {/* Accounts from API */}
      {accounts.length > 0 && (
        <section>
          <h2 className="mb-3 text-xs font-semibold uppercase tracking-widest text-zinc-600">
            Your Sandbox Accounts
          </h2>
          <div className="grid gap-4 sm:grid-cols-2">
            {accounts.map((account) => (
              <AccountCard
                key={account.accountId || account.email}
                account={account}
              />
            ))}
          </div>
        </section>
      )}

      {/* Empty state — API returned no accounts */}
      {!fetchError &&
        hasCreds &&
        env === "sandbox" &&
        accounts.length === 0 && (
          <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-6 text-center">
            <p className="text-sm text-zinc-400">
              No sandbox accounts returned by the API.
            </p>
            <p className="mt-1 text-xs text-zinc-600">
              Your accounts are managed in the PayPal developer portal — see the
              link below.
            </p>
          </div>
        )}

      {/* Password note */}
      {env === "sandbox" && hasCreds && (
        <div className="flex items-start gap-3 rounded-lg border border-zinc-800 bg-zinc-900/50 px-5 py-4">
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden
            className="mt-0.5 flex-shrink-0 text-zinc-500"
          >
            <circle
              cx="8"
              cy="8"
              r="7"
              stroke="currentColor"
              strokeWidth="1.5"
            />
            <path
              d="M8 7v4M8 5v.5"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
          <div>
            <p className="text-sm font-medium text-zinc-300">
              Passwords are not exposed via API
            </p>
            <p className="mt-0.5 text-xs text-zinc-500">
              To find or reset a sandbox account password, visit the PayPal
              developer portal and navigate to{" "}
              <strong className="text-zinc-400">
                Apps &amp; Credentials → Sandbox Accounts
              </strong>
              . You can set any password there for use at sandbox.paypal.com.
            </p>
          </div>
        </div>
      )}

      {/* Quick links */}
      <section>
        <h2 className="mb-3 text-xs font-semibold uppercase tracking-widest text-zinc-600">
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
              <p className="mt-0.5 text-xs text-zinc-500">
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
              <p className="mt-0.5 text-xs text-zinc-500">
                View emails, reset passwords, and manage sandbox accounts
              </p>
            </div>
            <IconExternal />
          </a>
        </div>
      </section>

      {/* How-to guide */}
      <section>
        <h2 className="mb-3 text-xs font-semibold uppercase tracking-widest text-zinc-600">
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
