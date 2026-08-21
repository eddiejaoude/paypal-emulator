import Link from "next/link";
import { isOffline } from "@/lib/env";
import {
  getTransactionById,
  getSubscriberById,
  getSyncedPlans,
} from "@/lib/sync-store";
import { getApprovalContext } from "@/lib/emulator/approval-context";
import { getPendingRevise } from "@/lib/emulator/revise-context";
import { fmtCurrency } from "@/lib/format";
import { ApproveButtons } from "@/components/approval/approve-buttons";

/**
 * The buyer approval interstitial — what the emulator's approve link opens in
 * a browser. Real PayPal shows the buyer a checkout page with approve and
 * cancel as genuine choices; this page gives offline integrations the same
 * two paths (scripts hitting /api/mock/approve directly still approve
 * instantly). Local-only like everything else: the tunnel host gate 404s it.
 */

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-zinc-950 p-6">
      <div className="w-full max-w-md">
        <div className="mb-4 flex items-center justify-center gap-2">
          <span className="font-semibold text-zinc-200">PayPal Studio</span>
          <span className="rounded border border-violet-900/50 bg-violet-950/30 px-2 py-0.5 text-[10px] font-medium text-violet-400">
            Offline checkout
          </span>
        </div>
        <div className="rounded-xl border border-zinc-800 bg-zinc-900 p-6">
          {children}
        </div>
        <p className="mt-4 text-center text-xs text-zinc-500">
          Simulated buyer approval — no account, no money.{" "}
          <Link
            href="/dashboard"
            className="text-zinc-400 underline underline-offset-2 hover:text-zinc-200"
          >
            Back to Studio
          </Link>
        </p>
      </div>
    </div>
  );
}

export default async function ApprovePage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string }>;
}) {
  const { token } = await searchParams;

  if (!(await isOffline())) {
    return (
      <Shell>
        <p className="text-sm text-zinc-300">
          Studio is showing real PayPal data, so the offline checkout is
          disabled. Real orders are approved by a sandbox buyer at PayPal.
        </p>
      </Shell>
    );
  }

  if (!token) {
    return (
      <Shell>
        <p className="text-sm text-zinc-300">
          Missing token — open this page via an order&apos;s{" "}
          <code className="font-mono text-zinc-400">approve</code> link.
        </p>
      </Shell>
    );
  }

  // Subscriptions: APPROVAL_PENDING until the buyer approves, like real
  // PayPal — approving here activates it and fires the ACTIVATED webhook.
  if (token.startsWith("I-")) {
    const sub = await getSubscriberById(token);
    if (!sub) {
      return (
        <Shell>
          <p className="text-sm text-zinc-300">
            Subscription{" "}
            <span className="font-mono text-zinc-400">{token}</span> was not
            found — it may have been removed by a data reset.
          </p>
        </Shell>
      );
    }

    const subContext = getApprovalContext(sub.id);
    const revise = getPendingRevise(sub.id);
    const plans = await getSyncedPlans().catch(() => []);
    const trialDays = plans.find((p) => p.id === sub.planId)?.trial?.days;

    // A pending plan change on an ACTIVE subscription — revise approval.
    if (revise && sub.status === "ACTIVE") {
      return (
        <Shell>
          <p className="text-xs uppercase tracking-widest text-zinc-500">
            Change plan with merchant@business.example.com
          </p>
          <div className="mt-3 space-y-1.5 text-sm">
            <div className="flex items-center justify-between">
              <span className="text-zinc-500">{sub.planName}</span>
              <span className="font-mono text-zinc-400">
                {fmtCurrency(sub.amount, sub.currency)}/period
              </span>
            </div>
            <div className="text-center text-zinc-600">↓</div>
            <div className="flex items-center justify-between">
              <span className="font-medium text-zinc-100">
                {revise.planName}
              </span>
              <span className="font-mono text-zinc-100">
                {fmtCurrency(revise.price, revise.currency)}/period
              </span>
            </div>
          </div>
          <div className="mt-4 space-y-1.5 border-t border-zinc-800 pt-4 text-xs">
            <div className="flex justify-between">
              <span className="text-zinc-500">Subscription</span>
              <span className="font-mono text-zinc-300">{sub.id}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-zinc-500">Subscriber</span>
              <span className="font-mono text-zinc-300">{sub.email}</span>
            </div>
          </div>
          <div className="mt-5">
            <ApproveButtons
              token={sub.id}
              kind="plan-change"
              cancelUrl={subContext.cancelUrl}
              hasReturnUrl={!!subContext.returnUrl}
            />
          </div>
        </Shell>
      );
    }

    return (
      <Shell>
        <p className="text-xs uppercase tracking-widest text-zinc-500">
          Subscribe with merchant@business.example.com
        </p>
        <p className="mt-2 font-mono text-3xl font-semibold text-zinc-50">
          {fmtCurrency(sub.amount, sub.currency)}
          <span className="text-base text-zinc-500">/period</span>
        </p>
        {trialDays != null && (
          <p className="mt-1 text-xs text-violet-400">
            {trialDays}-day free trial — first charge after the trial ends
          </p>
        )}
        <div className="mt-4 space-y-1.5 border-t border-zinc-800 pt-4 text-xs">
          <div className="flex justify-between">
            <span className="text-zinc-500">Subscription</span>
            <span className="font-mono text-zinc-300">{sub.id}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-zinc-500">Plan</span>
            <span className="font-mono text-zinc-300">{sub.planName}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-zinc-500">Subscriber</span>
            <span className="font-mono text-zinc-300">{sub.email}</span>
          </div>
        </div>

        <div className="mt-5">
          {sub.status === "APPROVAL_PENDING" ? (
            <ApproveButtons
              token={sub.id}
              kind="subscription"
              cancelUrl={subContext.cancelUrl}
              hasReturnUrl={!!subContext.returnUrl}
            />
          ) : (
            <div className="rounded-md border border-zinc-700 bg-zinc-800/60 px-4 py-3">
              <p className="text-sm text-zinc-300">
                {sub.status === "ACTIVE"
                  ? "Already approved — this subscription is active."
                  : `Nothing to approve — this subscription is ${sub.status}.`}
              </p>
            </div>
          )}
        </div>
      </Shell>
    );
  }

  const order = await getTransactionById(token);
  if (!order) {
    return (
      <Shell>
        <p className="text-sm text-zinc-300">
          Order <span className="font-mono text-zinc-400">{token}</span> was not
          found — it may have been removed by a data reset.
        </p>
      </Shell>
    );
  }

  const context = getApprovalContext(order.id);

  return (
    <Shell>
      {/* The "cart" */}
      <p className="text-xs uppercase tracking-widest text-zinc-500">
        Pay merchant@business.example.com
      </p>
      <p className="mt-2 font-mono text-3xl font-semibold text-zinc-50">
        {fmtCurrency(order.amount, order.currency)}
      </p>
      <div className="mt-4 space-y-1.5 border-t border-zinc-800 pt-4 text-xs">
        <div className="flex justify-between">
          <span className="text-zinc-500">Order</span>
          <span className="font-mono text-zinc-300">{order.id}</span>
        </div>
        <div className="flex justify-between">
          <span className="text-zinc-500">Buyer</span>
          <span className="font-mono text-zinc-300">{order.customer}</span>
        </div>
        <div className="flex justify-between">
          <span className="text-zinc-500">Intent</span>
          <span className="font-mono text-zinc-300">
            {order.intent === "AUTHORIZE"
              ? "AUTHORIZE — funds reserved on approval"
              : "CAPTURE — charged after approval"}
          </span>
        </div>
      </div>

      <div className="mt-5">
        {order.status === "PENDING" ? (
          <ApproveButtons
            token={order.id}
            cancelUrl={context.cancelUrl}
            hasReturnUrl={!!context.returnUrl}
          />
        ) : (
          <div className="rounded-md border border-zinc-700 bg-zinc-800/60 px-4 py-3">
            <p className="text-sm text-zinc-300">
              {order.status === "APPROVED"
                ? "Already approved — your server can capture (or authorize) it now."
                : `Nothing to approve — this order is ${order.status}.`}
            </p>
          </div>
        )}
      </div>
    </Shell>
  );
}
