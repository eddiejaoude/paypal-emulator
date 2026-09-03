import {
  listPlans,
  listWebhookEndpoints,
  listPayments,
  listSubscribers,
} from "@/lib/paypal";
import {
  getEnvironment,
  hasCredentials,
  getForwardUrl,
  isOffline,
  getMockPublicUrl,
  liveWritesEnabled,
} from "@/lib/env";
import { TRACKED_EVENTS } from "@/lib/coverage";
import {
  MUTATIONS_BLOCKED_REASON,
  resolveTestLabMode,
  TEST_LAB_TARGET_LABELS,
  type TestLabTarget,
} from "@/lib/test-lab";
import { SandboxClient } from "@/components/dashboard/sandbox-client";
import Link from "next/link";

import type { Metadata } from "next";
import { navLabel } from "@/components/layout/nav-items";

export const metadata: Metadata = { title: navLabel("sandbox") };

// The event types the simulator can fire, taken straight from Studio's event
// catalogue so the picker and the Handler Coverage report can never disagree
// about what "Simulate one from the Test Lab" is offered for. Wrapped in an
// object because the client component takes an `events` option list.
export const SIMULATABLE_EVENTS = TRACKED_EVENTS.filter(
  (e) => e.simulatable,
).map((e) => ({ value: e.type }));

export type SimulatableEvent = (typeof SIMULATABLE_EVENTS)[number];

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

/**
 * The page's lookup tables: the emulator's magic amounts and idempotency
 * contract offline, PayPal's card-testing tables on real sandbox. Rendered on
 * the server and handed to the client, which keeps them behind the collapsed
 * Reference row so 700px of documentation cannot bury the forms.
 *
 * Never rendered for a live target: magic amounts are the emulator's own
 * mechanism, and PayPal's test cards are declined by production. Guidance for
 * a mode you are not in is guidance that gets pasted into the wrong window.
 */
function SandboxReference({ target }: { target: "emulator" | "sandbox" }) {
  return target === "emulator" ? (
    <section>
      <h2 className="mb-3 text-xs font-semibold uppercase tracking-widest text-zinc-400">
        Magic Amounts — Failure Simulation
      </h2>
      <div className="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-900">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-zinc-800">
              <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                Amount
              </th>
              <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                Scenario
              </th>
              <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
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
                <td className="px-5 py-4 text-xs text-zinc-400">
                  {m.description}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="border-t border-zinc-800 px-5 py-3">
          <p className="text-xs text-zinc-400">
            Any amount whose cents match a row above triggers that scenario at
            capture time — create the order here or from your own app. All other
            amounts behave normally.
          </p>
        </div>
      </div>

      {/* Idempotency */}
      <div className="mt-4 rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-4">
        <p className="text-sm font-semibold text-zinc-100">
          Idempotency —{" "}
          <span className="font-mono text-xs">PayPal-Request-Id</span>
        </p>
        <p className="mt-1.5 text-xs text-zinc-400">
          Send a{" "}
          <code className="font-mono text-zinc-400">PayPal-Request-Id</code>{" "}
          header on POST requests and the emulator replays the original response
          for retries with the same id — no duplicate order, no duplicate
          webhook. Replays carry{" "}
          <code className="font-mono text-zinc-400">
            x-studio-idempotent-replay: 1
          </code>
          . Transient failures (the 429/500 rows above) are never cached, so
          retrying them with the same id re-executes — exactly the retry loop a
          real integration expects.
        </p>
      </div>
    </section>
  ) : (
    <section>
      <h2 className="mb-3 text-xs font-semibold uppercase tracking-widest text-zinc-400">
        Test Card Numbers
      </h2>
      <div className="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-900">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-zinc-800">
              <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                Scenario
              </th>
              <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                Card number
              </th>
              <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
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
                  <p className="mt-0.5 text-xs text-zinc-400">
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
          <p className="text-xs text-zinc-400">
            For card payments (Expanded Checkout card fields) in sandbox. Use
            any future expiry date and any 3-digit CVV. Full per-network list
            and 3D Secure test cards at{" "}
            <a
              href="https://developer.paypal.com/tools/sandbox/card-testing/"
              target="_blank"
              rel="noopener noreferrer"
              className="text-zinc-400 underline underline-offset-2 hover:text-zinc-300"
            >
              developer.paypal.com/tools/sandbox/card-testing
            </a>
          </p>
        </div>
      </div>

      <h2 className="mb-3 mt-8 text-xs font-semibold uppercase tracking-widest text-zinc-400">
        Simulating Declines — Rejection Triggers
      </h2>
      <div className="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-900">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-zinc-800">
              <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                Trigger
              </th>
              <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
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
          <p className="text-xs text-zinc-400">
            PayPal simulates card declines with triggers typed into the
            cardholder&apos;s <strong>First Name / Name on Card</strong> field —
            not with special card numbers. Applies to sandbox card payments
            only.
          </p>
        </div>
      </div>
    </section>
  );
}

/** Per-target paint: the dot, the border, and the two text colours. */
const TARGET_TONE: Record<
  TestLabTarget,
  { box: string; dot: string; title: string; detail: string }
> = {
  emulator: {
    box: "border-violet-900/50 bg-violet-950/20",
    dot: "bg-violet-400",
    title: "text-violet-300",
    detail: "text-violet-400/90",
  },
  sandbox: {
    box: "border-amber-900/50 bg-amber-950/20",
    dot: "bg-amber-400",
    title: "text-amber-300",
    detail: "text-amber-500",
  },
  live: {
    box: "border-red-900/60 bg-red-950/30",
    dot: "bg-red-400",
    title: "text-red-300",
    detail: "text-red-400",
  },
};

/**
 * What the forms below are aimed at, named before anything is pressed — the
 * page's first acceptance criterion (#6). One card per target instead of the
 * three per-mode banners this page used to stack, so there is exactly one
 * place that answers "where does this go".
 */
function TargetIndicator({
  target,
  liveWritesAllowed,
  parkedOffline,
  mockUrl,
}: {
  target: TestLabTarget;
  liveWritesAllowed: boolean;
  /**
   * Live is configured but a missing credential has parked Studio on the
   * emulator. The card has to say so, or it contradicts the dashboard's own
   * offline strip a hundred pixels above it.
   */
  parkedOffline: boolean;
  mockUrl: string;
}) {
  const tone = TARGET_TONE[target];
  return (
    <section
      data-testid="test-lab-target"
      aria-label="Action target"
      className={`flex items-start gap-3 rounded-lg border px-5 py-4 ${tone.box}`}
    >
      <span
        className={`mt-1.5 h-2 w-2 flex-shrink-0 rounded-full ${tone.dot}`}
      />
      <div>
        <p className={`text-sm font-medium ${tone.title}`}>
          Target: {TEST_LAB_TARGET_LABELS[target]}
        </p>
        <p className={`mt-0.5 text-xs ${tone.detail}`}>
          {target === "emulator" ? (
            <>
              Every call on this page hits Studio&apos;s built-in emulator at{" "}
              <code className="font-mono text-violet-300">{mockUrl}</code>. No
              PayPal account or internet needed — point your own app at the same
              URL from{" "}
              <Link
                href="/dashboard/connect"
                className="underline underline-offset-2 hover:text-violet-200"
              >
                Connect
              </Link>
              .
            </>
          ) : target === "sandbox" ? (
            <>
              Calls go to PayPal&apos;s sandbox API with your sandbox
              credentials. Transactions are simulated — no real money moves.
            </>
          ) : liveWritesAllowed ? (
            <>
              <code className="font-mono text-red-300">
                STUDIO_ALLOW_LIVE=true
              </code>{" "}
              is set, so every action below writes to your real PayPal account
              and moves real money. Money-moving controls name the exact
              resource and amount and ask you to confirm first.
            </>
          ) : (
            <>
              {MUTATIONS_BLOCKED_REASON}{" "}
              {parkedOffline
                ? "Studio has no credentials either, so it is parked on the emulator and reads come from sample data — but nothing here may write while the environment says live."
                : "Reads still work."}{" "}
              Set{" "}
              <code className="font-mono text-red-300">
                PAYPAL_ENVIRONMENT=sandbox
              </code>{" "}
              in your .env for a lab you can actually press buttons in.
            </>
          )}
        </p>
      </div>
    </section>
  );
}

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
  // Where the forms point, and whether they may write there. Resolved HERE,
  // on the server, from the process environment: the client is handed the
  // answer and never recomputes it (lib/test-lab.ts).
  const { target, liveWritesAllowed } = resolveTestLabMode({
    environment: env,
    offline,
    allowLive: liveWritesEnabled(),
  });
  const mockUrl = getMockPublicUrl();
  const forwardUrl = getForwardUrl();

  const [plans, endpoints, payments, subscribers] = await Promise.all([
    listPlans().catch(() => []),
    listWebhookEndpoints().catch(() => []),
    listPayments().catch(() => []),
    listSubscribers().catch(() => []),
  ]);

  const activePlans = plans.filter((p) => p.status === "ACTIVE");

  // Magic amounts belong to the emulator and PayPal's test cards to sandbox;
  // a live target gets neither, so it has no Reference row at all.
  const reference =
    target === "live" ? undefined : <SandboxReference target={target} />;

  return (
    <div className="flex flex-col gap-6 p-4 sm:p-6 lg:p-8">
      {/* Header */}
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">Test Lab</h1>
        <p className="mt-1 text-sm text-zinc-400">
          Fire API calls and simulate webhook events without leaving Studio —
          against the offline emulator, PayPal&apos;s sandbox, or your live
          account. Sandbox buyer and business logins live on the{" "}
          <Link
            href="/dashboard/accounts"
            className="text-zinc-300 underline underline-offset-2 hover:text-zinc-100"
          >
            Accounts page
          </Link>
          .
        </p>
      </div>

      {/* Where the calls land — before any control that makes one. */}
      <TargetIndicator
        target={target}
        liveWritesAllowed={liveWritesAllowed}
        parkedOffline={offline}
        mockUrl={mockUrl}
      />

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

      {/* Interactive API tester — it owns the page's in-page navigation, the
          one shared response console, and the Reference row. */}
      {hasCredits || offline ? (
        <SandboxClient
          plans={activePlans}
          endpoints={endpoints}
          events={SIMULATABLE_EVENTS}
          forwardUrl={forwardUrl}
          payments={payments}
          subscribers={subscribers}
          target={target}
          liveWritesAllowed={liveWritesAllowed}
          initialEventType={initialEventType}
          reference={reference}
          referenceSummary={
            target === "emulator"
              ? "Magic amounts for failure simulation, and the PayPal-Request-Id idempotency contract."
              : "Sandbox test cards, and the rejection triggers that simulate declines."
          }
        />
      ) : (
        // No credentials and not offline: no calls to make, so the lookup
        // tables are the whole page and stand on their own.
        reference
      )}
    </div>
  );
}
