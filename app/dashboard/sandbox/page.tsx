import {
  listPlans,
  listWebhookEndpoints,
  listOrders,
  listSubscribers,
} from "@/lib/paypal";
import {
  getEnvironment,
  hasCredentials,
  getForwardUrl,
  isOffline,
  getMockPublicUrl,
} from "@/lib/env";
import { SandboxClient } from "@/components/dashboard/sandbox-client";
import Link from "next/link";

// PayPal event types available for simulation
export const SIMULATABLE_EVENTS = [
  { value: "PAYMENT.CAPTURE.COMPLETED", label: "Payment Capture Completed" },
  { value: "PAYMENT.CAPTURE.DENIED", label: "Payment Capture Denied" },
  { value: "PAYMENT.CAPTURE.REFUNDED", label: "Payment Capture Refunded" },
  {
    value: "PAYMENT.CAPTURE.PENDING",
    label: "Payment Capture Pending (eCheck)",
  },
  { value: "CHECKOUT.ORDER.APPROVED", label: "Checkout Order Approved" },
  { value: "BILLING.SUBSCRIPTION.ACTIVATED", label: "Subscription Activated" },
  {
    value: "BILLING.SUBSCRIPTION.UPDATED",
    label: "Subscription Updated (plan change)",
  },
  { value: "BILLING.SUBSCRIPTION.CANCELLED", label: "Subscription Cancelled" },
  { value: "BILLING.SUBSCRIPTION.SUSPENDED", label: "Subscription Suspended" },
  {
    value: "BILLING.SUBSCRIPTION.PAYMENT.FAILED",
    label: "Subscription Payment Failed",
  },
  { value: "PAYMENT.SALE.COMPLETED", label: "Sale Completed" },
  { value: "PAYMENT.AUTHORIZATION.CREATED", label: "Authorization Created" },
  { value: "PAYMENT.AUTHORIZATION.VOIDED", label: "Authorization Voided" },
  { value: "CUSTOMER.DISPUTE.CREATED", label: "Dispute Created" },
  { value: "CUSTOMER.DISPUTE.UPDATED", label: "Dispute Updated" },
  { value: "CUSTOMER.DISPUTE.RESOLVED", label: "Dispute Resolved" },
] as const;

export type SimulatableEvent = (typeof SIMULATABLE_EVENTS)[number];

// Illustrative accounts for OFFLINE mode only — the emulator needs no login,
// so these just explain the two roles. With real credentials, the section
// points at the developer's actual sandbox accounts instead (different
// emails!), so nobody tries to log in with these example addresses.
const exampleAccounts = [
  {
    type: "Business",
    email: "sb-merchant@business.example.com",
    note: "Receives payments in your integration",
  },
  {
    type: "Personal",
    email: "sb-buyer@personal.example.com",
    note: "Makes payments in your integration — use this to approve orders/subscriptions",
  },
];

// Offline failure simulation — the cents of an order's amount select a
// scenario (see lib/emulator/failures.ts). The offline counterpart to
// sandbox test cards.
const magicAmounts = [
  {
    example: "10.19",
    scenario: "Instrument declined",
    description:
      "Capture always fails 422 INSTRUMENT_DECLINED — implement the restart-the-approval-flow recovery",
  },
  {
    example: "10.09",
    scenario: "Capture denied (async)",
    description:
      "Capture returns 201 but captures[0].status is DECLINED, and PAYMENT.CAPTURE.DENIED fires",
  },
  {
    example: "10.29",
    scenario: "Rate limited",
    description:
      "First capture attempt returns 429 RATE_LIMIT_REACHED with Retry-After — the retry succeeds",
  },
  {
    example: "10.59",
    scenario: "Server error",
    description: "First capture attempt returns 500 — the retry succeeds",
  },
  {
    example: "10.99",
    scenario: "Slow response",
    description:
      "Capture succeeds after an 8s delay — exercises client timeout/abort handling",
  },
  {
    example: "10.79",
    scenario: "Disputed",
    description:
      "Capture succeeds, then the buyer opens a dispute — CUSTOMER.DISPUTE.CREATED fires",
  },
  {
    example: "10.49",
    scenario: "eCheck (pending settlement)",
    description:
      "Capture returns 201 but captures[0].status is PENDING (reason ECHECK) — settle or bounce it from the Payments row",
  },
];

/**
 * From PayPal's card-testing docs (developer.paypal.com/tools/sandbox/
 * card-testing). These apply to card payments (Expanded/Advanced Checkout
 * card fields) in sandbox. Declines are NOT simulated with special card
 * numbers — PayPal uses rejection triggers typed into the cardholder-name
 * field instead (see the second table).
 */
const testCards = [
  {
    label: "Successful payment",
    description: "Documented sandbox Visa test card — any future expiry",
    value: "4012 0000 3333 0026",
    tag: "VISA",
  },
  {
    label: "Successful payment",
    description: "Documented sandbox Visa test card — any future expiry",
    value: "4012 8888 8888 1881",
    tag: "VISA",
  },
];

/**
 * Rejection triggers — typed into the First Name / Name on Card field of a
 * sandbox card payment to simulate that processor decline.
 */
const rejectionTriggers = [
  { value: "CCREJECT-REFUSED", label: "Card refused by the processor" },
  { value: "CCREJECT-IF", label: "Insufficient funds" },
  { value: "CCREJECT-EC", label: "Expired card" },
  { value: "CCREJECT-SF", label: "Suspected fraud" },
];

export default async function SandboxPage({
  searchParams,
}: {
  searchParams: Promise<{ simulate?: string }>;
}) {
  // ?simulate=<event type> — deep link from the handler-coverage panel that
  // preselects the webhook simulator's event type.
  const { simulate } = await searchParams;
  const initialEventType = SIMULATABLE_EVENTS.some((e) => e.value === simulate)
    ? simulate
    : undefined;
  const env = getEnvironment();
  const hasCredits = hasCredentials();
  const offline = await isOffline();
  const mockUrl = getMockPublicUrl();
  const forwardUrl = getForwardUrl();

  const [plans, endpoints, orders, subscribers] = await Promise.all([
    listPlans().catch(() => []),
    listWebhookEndpoints().catch(() => []),
    listOrders().catch(() => []),
    listSubscribers().catch(() => []),
  ]);

  const activePlans = plans.filter((p) => p.status === "ACTIVE");

  return (
    <div className="flex flex-col gap-8 p-8">
      {/* Header */}
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">Sandbox</h1>
        <p className="mt-1 text-sm text-zinc-500">
          Fire real PayPal API calls and simulate webhook events without leaving
          Studio.
        </p>
      </div>

      {/* Offline mode banner */}
      {offline && (
        <div className="flex items-start gap-3 rounded-lg border border-violet-900/50 bg-violet-950/20 px-5 py-4">
          <span className="mt-0.5 h-2 w-2 flex-shrink-0 rounded-full bg-violet-400" />
          <div>
            <p className="text-sm font-medium text-violet-300">
              Offline mode — running against the built-in emulator
            </p>
            <p className="mt-0.5 text-xs text-violet-500/90">
              Every call here hits Studio&apos;s local mock at{" "}
              <code className="font-mono text-violet-400">{mockUrl}</code>. No
              PayPal account or internet needed. Point your own app at the same
              URL from the{" "}
              <Link
                href="/dashboard/connect"
                className="underline underline-offset-2 hover:text-violet-300"
              >
                Connect
              </Link>{" "}
              tab.
            </p>
          </div>
        </div>
      )}

      {/* Live mode warning */}
      {!offline && env === "live" && (
        <div className="flex items-start gap-3 rounded-lg border border-red-900/60 bg-red-950/30 px-5 py-4">
          <span className="mt-0.5 h-2 w-2 flex-shrink-0 rounded-full bg-red-400" />
          <div>
            <p className="text-sm font-medium text-red-300">
              Live environment active
            </p>
            <p className="mt-0.5 text-xs text-red-500">
              Actions on this page will create real orders and subscriptions
              against your live PayPal account. Set{" "}
              <code className="font-mono text-red-400">
                PAYPAL_ENVIRONMENT=sandbox
              </code>{" "}
              in your .env for safe testing.
            </p>
          </div>
        </div>
      )}

      {/* No credentials warning */}
      {!offline && !hasCredits && (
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
              to your .env to use the API tester.
            </p>
          </div>
        </div>
      )}

      {/* Sandbox environment badge */}
      {!offline && env === "sandbox" && (
        <div className="flex items-start gap-3 rounded-lg border border-amber-900/50 bg-amber-950/20 px-5 py-4">
          <span className="mt-0.5 h-2 w-2 flex-shrink-0 rounded-full bg-amber-400" />
          <div>
            <p className="text-sm font-medium text-amber-300">
              Sandbox environment active
            </p>
            <p className="mt-0.5 text-xs text-amber-500">
              Transactions here are simulated — no real money moves. Switch{" "}
              <code className="font-mono text-amber-400">
                PAYPAL_ENVIRONMENT=live
              </code>{" "}
              when you&apos;re ready to go live.
            </p>
          </div>
        </div>
      )}

      {/* Interactive API tester */}
      {(hasCredits || offline) && (
        <SandboxClient
          plans={activePlans}
          endpoints={endpoints}
          events={SIMULATABLE_EVENTS}
          forwardUrl={forwardUrl}
          orders={orders}
          subscribers={subscribers}
          mode={offline ? "offline" : env}
          initialEventType={initialEventType}
        />
      )}

      {/* Reference: Sandbox accounts */}
      <section>
        <h2 className="mb-3 text-xs font-semibold uppercase tracking-widest text-zinc-500">
          Sandbox Accounts
        </h2>
        {offline ? (
          <div className="grid gap-4 sm:grid-cols-2">
            {exampleAccounts.map((account) => (
              <div
                key={account.type}
                className="rounded-lg border border-zinc-800 bg-zinc-900 p-5"
              >
                <div className="flex items-center gap-2">
                  <span className="rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 text-xs text-zinc-400">
                    {account.type}
                  </span>
                  <span className="rounded border border-violet-900/50 bg-violet-950/30 px-2 py-0.5 text-[10px] font-medium text-violet-400">
                    Example
                  </span>
                </div>
                <p className="mt-3 font-mono text-sm text-zinc-200">
                  {account.email}
                </p>
                <p className="mt-1 text-xs text-zinc-500">{account.note}</p>
                <p className="mt-4 text-xs text-zinc-500">
                  Offline mode needs no login — the approve link acts as the
                  buyer. These illustrate the two roles you&apos;ll have on real
                  sandbox.
                </p>
              </div>
            ))}
          </div>
        ) : (
          // Real credentials: the developer's actual accounts (different
          // emails than any example) live on the Accounts page.
          <div className="flex items-center justify-between rounded-lg border border-zinc-800 bg-zinc-900 p-5">
            <div>
              <p className="text-sm text-zinc-300">
                Your app&apos;s real sandbox buyer and business accounts are on
                the Accounts page.
              </p>
              <p className="mt-1 text-xs text-zinc-500">
                Passwords are managed at{" "}
                <a
                  href="https://developer.paypal.com/dashboard/accounts"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-zinc-400 underline underline-offset-2 hover:text-zinc-200"
                >
                  developer.paypal.com/dashboard/accounts
                </a>
                .
              </p>
            </div>
            <Link
              href="/dashboard/accounts"
              className="flex-shrink-0 rounded-md border border-zinc-700 bg-zinc-800 px-4 py-2 text-sm text-zinc-200 transition-colors hover:bg-zinc-700 hover:text-zinc-50"
            >
              View accounts →
            </Link>
          </div>
        )}
      </section>

      {/* Reference: failure simulation offline, test cards on real sandbox */}
      {offline ? (
        <section>
          <h2 className="mb-3 text-xs font-semibold uppercase tracking-widest text-zinc-500">
            Magic Amounts — Failure Simulation
          </h2>
          <div className="rounded-lg border border-zinc-800 bg-zinc-900">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-zinc-800">
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-500">
                    Amount
                  </th>
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-500">
                    Scenario
                  </th>
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-500">
                    What happens
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800">
                {magicAmounts.map((m) => (
                  <tr
                    key={m.example}
                    className="transition-colors hover:bg-zinc-800/40"
                  >
                    <td className="px-5 py-4 font-mono text-sm text-zinc-200">
                      {m.example}
                    </td>
                    <td className="px-5 py-4">
                      <p className="font-medium text-zinc-300">{m.scenario}</p>
                    </td>
                    <td className="px-5 py-4 text-xs text-zinc-500">
                      {m.description}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="border-t border-zinc-800 px-5 py-3">
              <p className="text-xs text-zinc-500">
                Any amount whose cents match a row above triggers that scenario
                at capture time — create the order here or from your own app.
                All other amounts behave normally.
              </p>
            </div>
          </div>

          {/* Idempotency */}
          <div className="mt-4 rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-4">
            <p className="text-sm font-semibold text-zinc-100">
              Idempotency —{" "}
              <span className="font-mono text-xs">PayPal-Request-Id</span>
            </p>
            <p className="mt-1.5 text-xs text-zinc-500">
              Send a{" "}
              <code className="font-mono text-zinc-400">PayPal-Request-Id</code>{" "}
              header on POST requests and the emulator replays the original
              response for retries with the same id — no duplicate order, no
              duplicate webhook. Replays carry{" "}
              <code className="font-mono text-zinc-400">
                x-studio-idempotent-replay: 1
              </code>
              . Transient failures (the 429/500 rows above) are never cached, so
              retrying them with the same id re-executes — exactly the retry
              loop production expects.
            </p>
          </div>
        </section>
      ) : (
        <section>
          <h2 className="mb-3 text-xs font-semibold uppercase tracking-widest text-zinc-500">
            Test Card Numbers
          </h2>
          <div className="rounded-lg border border-zinc-800 bg-zinc-900">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-zinc-800">
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-500">
                    Scenario
                  </th>
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-500">
                    Card number
                  </th>
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-500">
                    Network
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800">
                {testCards.map((tc) => (
                  <tr
                    key={tc.value}
                    className="transition-colors hover:bg-zinc-800/40"
                  >
                    <td className="px-5 py-4">
                      <p className="font-medium text-zinc-300">{tc.label}</p>
                      <p className="mt-0.5 text-xs text-zinc-500">
                        {tc.description}
                      </p>
                    </td>
                    <td className="px-5 py-4 font-mono text-sm text-zinc-200">
                      {tc.value}
                    </td>
                    <td className="px-5 py-4">
                      <span className="rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 font-mono text-xs text-zinc-400">
                        {tc.tag}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="border-t border-zinc-800 px-5 py-3">
              <p className="text-xs text-zinc-500">
                For card payments (Expanded Checkout card fields) in sandbox.
                Use any future expiry date and any 3-digit CVV. Full per-network
                list and 3D Secure test cards at{" "}
                <a
                  href="https://developer.paypal.com/tools/sandbox/card-testing/"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-zinc-500 underline underline-offset-2 hover:text-zinc-300"
                >
                  developer.paypal.com/tools/sandbox/card-testing
                </a>
              </p>
            </div>
          </div>

          <h2 className="mb-3 mt-8 text-xs font-semibold uppercase tracking-widest text-zinc-500">
            Simulating Declines — Rejection Triggers
          </h2>
          <div className="rounded-lg border border-zinc-800 bg-zinc-900">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-zinc-800">
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-500">
                    Trigger
                  </th>
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-500">
                    Simulates
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800">
                {rejectionTriggers.map((rt) => (
                  <tr
                    key={rt.value}
                    className="transition-colors hover:bg-zinc-800/40"
                  >
                    <td className="px-5 py-4 font-mono text-sm text-zinc-200">
                      {rt.value}
                    </td>
                    <td className="px-5 py-4 text-zinc-300">{rt.label}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="border-t border-zinc-800 px-5 py-3">
              <p className="text-xs text-zinc-500">
                PayPal simulates card declines with triggers typed into the
                cardholder&apos;s <strong>First Name / Name on Card</strong>{" "}
                field — not with special card numbers. Applies to sandbox card
                payments only.
              </p>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
