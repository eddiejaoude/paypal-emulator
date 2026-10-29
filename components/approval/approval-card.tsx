import { isOffline, isPayPalEmulatorApprovalPage } from "@/lib/env";
import {
  getOrderById,
  getSubscriberById,
  getSyncedPlans,
} from "@/lib/sync-store";
import { getApprovalContext } from "@/lib/emulator/approval-context";
import { getPendingRevise } from "@/lib/emulator/revise-context";
import { fmtCurrency } from "@/lib/format";
import { getVaultTokenById } from "@/lib/vault-store";
import { ApproveButtons } from "@/components/approval/approve-buttons";
import { SectionLabel } from "@/components/ui/section-label";
import { SubscriberPriceHeadline } from "@/components/dashboard/subscriber-price";

/**
 * The buyer approval card — shared by the standalone /approve page and the
 * dashboard's overlay (the intercepted route), so both render the identical
 * consent: same cart, same plan-change framing, same Approve/Cancel choices.
 *
 * Every state opens with exactly one title, rendered as `titleAs` (#670). On
 * the standalone page it is the page's only `<h1>`, the heading a screen
 * reader user lands on from PayPal's redirect. In the overlay the dashboard
 * page beneath already has its `<h1>`, so the same title is an `<h2>`.
 */

/** The element a card's title renders as; see above. */
export type ApprovalTitleTag = "h1" | "h2";

export async function ApprovalCard({
  token,
  shimOpenerOrigin,
  titleAs,
}: {
  token?: string;
  /**
   * The app window's origin when PayPal Emulator's v6 SDK shim opened this page as its
   * checkout popup (#620); app/approve/page.tsx has already checked it.
   */
  shimOpenerOrigin?: string;
  titleAs: ApprovalTitleTag;
}) {
  if (!(await isOffline())) {
    return (
      <>
        <SectionLabel as={titleAs} className="font-normal">
          Offline checkout unavailable
        </SectionLabel>
        <p className="mt-2 text-sm text-zinc-300">
          PayPal Emulator is showing real PayPal data, so the offline checkout
          is disabled. Real orders are approved by a sandbox buyer at PayPal.
        </p>
      </>
    );
  }

  if (!token) {
    return (
      <>
        <SectionLabel as={titleAs} className="font-normal">
          Missing approval token
        </SectionLabel>
        <p className="mt-2 text-sm text-zinc-300">
          Open this page via an order&apos;s{" "}
          <code className="font-mono text-zinc-400">approve</code> link.
        </p>
      </>
    );
  }

  // Payment Method Tokens v3: a setup token waiting on the buyer is a
  // request to save their PayPal (or a card facing 3D Secure). Approving it
  // vaults nothing yet: the merchant exchanges it afterwards, and that is
  // what fires VAULT.PAYMENT-TOKEN.CREATED (lib/emulator/handlers/vault.ts).
  const setup = await getVaultTokenById(token);
  if (setup?.kind === "SETUP") {
    return (
      <>
        <SectionLabel as={titleAs} className="font-normal">
          Save a payment method with merchant@business.example.com
        </SectionLabel>
        <p className="mt-2 text-3xl font-semibold text-zinc-50">
          {setup.sourceType === "PAYPAL"
            ? "PayPal"
            : `${setup.cardBrand ?? "Card"} ending ${setup.cardLastDigits ?? ""}`}
        </p>
        <p className="mt-1 text-xs text-zinc-400">
          No payment now: approving lets the merchant charge it later without
          you present.
        </p>
        <div className="mt-4 space-y-1.5 border-t border-zinc-800 pt-4 text-xs">
          <div className="flex justify-between">
            <span className="text-zinc-400">Setup token</span>
            <span className="font-mono text-zinc-300">{setup.id}</span>
          </div>
          {setup.usageType && (
            <div className="flex justify-between">
              <span className="text-zinc-400">Usage</span>
              <span className="font-mono text-zinc-300">{setup.usageType}</span>
            </div>
          )}
        </div>
        <div className="mt-5">
          {setup.status === "PAYER_ACTION_REQUIRED" ? (
            <ApproveButtons
              token={setup.id}
              kind="setup-token"
              cardTitleAs={titleAs}
              hasReturnUrl={false}
              shimOpenerOrigin={shimOpenerOrigin}
            />
          ) : (
            <div className="rounded-md border border-zinc-700 bg-zinc-800/60 px-4 py-3">
              <p className="text-sm text-zinc-300">
                Already approved: your server can exchange this setup token for
                a payment token now.
              </p>
            </div>
          )}
        </div>
      </>
    );
  }

  // Subscriptions: APPROVAL_PENDING until the buyer approves, like real
  // PayPal — approving here activates it and fires the ACTIVATED webhook.
  if (token.startsWith("I-")) {
    const sub = await getSubscriberById(token);
    if (!sub) {
      return (
        <>
          <SectionLabel as={titleAs} className="font-normal">
            Subscription not found
          </SectionLabel>
          <p className="mt-2 text-sm text-zinc-300">
            Subscription{" "}
            <span className="font-mono text-zinc-400">{token}</span> was not
            found. It may have been removed by a data reset.
          </p>
        </>
      );
    }

    const subContext = getApprovalContext(sub.id);
    const revise = getPendingRevise(sub.id);
    const plans = await getSyncedPlans().catch(() => []);
    const trialDays = plans.find((p) => p.id === sub.planId)?.trial?.days;

    // A pending plan change on an ACTIVE subscription — revise approval.
    if (revise && sub.status === "ACTIVE") {
      return (
        <>
          <SectionLabel as={titleAs} className="font-normal">
            Change plan with merchant@business.example.com
          </SectionLabel>
          <div className="mt-3 space-y-1.5 text-sm">
            <div className="flex items-center justify-between">
              <span className="text-zinc-400">{sub.planName}</span>
              <span className="font-mono text-zinc-400">
                {sub.price
                  ? `${fmtCurrency(sub.price.amount, sub.price.currency)}/period`
                  : "Price unknown"}
              </span>
            </div>
            <div className="text-center text-zinc-400">↓</div>
            <div className="flex items-center justify-between">
              <span className="font-medium text-zinc-100">
                {revise.planName}
              </span>
              <span className="font-mono text-zinc-100">
                {revise.price
                  ? `${fmtCurrency(revise.price.amount, revise.price.currency)}/period`
                  : "No fixed price"}
              </span>
            </div>
          </div>
          <div className="mt-4 space-y-1.5 border-t border-zinc-800 pt-4 text-xs">
            <div className="flex justify-between">
              <span className="text-zinc-400">Subscription</span>
              <span className="font-mono text-zinc-300">{sub.id}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-zinc-400">Subscriber</span>
              <span className="font-mono text-zinc-300">{sub.email}</span>
            </div>
          </div>
          <div className="mt-5">
            <ApproveButtons
              token={sub.id}
              kind="plan-change"
              cardTitleAs={titleAs}
              cancelUrl={subContext.cancelUrl}
              ignoredCancelUrl={subContext.ignoredCancelUrl}
              hasReturnUrl={!!subContext.returnUrl}
              returnsToPayPalEmulator={isPayPalEmulatorApprovalPage(
                subContext.returnUrl,
              )}
              cancelsToPayPalEmulator={isPayPalEmulatorApprovalPage(
                subContext.cancelUrl,
              )}
              shimOpenerOrigin={shimOpenerOrigin}
            />
          </div>
        </>
      );
    }

    return (
      <>
        <SectionLabel as={titleAs} className="font-normal">
          Subscribe with merchant@business.example.com
        </SectionLabel>
        <SubscriberPriceHeadline price={sub.price} />
        {trialDays != null && (
          <p className="mt-1 text-xs text-violet-400">
            {trialDays}-day free trial: first charge after the trial ends
          </p>
        )}
        <div className="mt-4 space-y-1.5 border-t border-zinc-800 pt-4 text-xs">
          <div className="flex justify-between">
            <span className="text-zinc-400">Subscription</span>
            <span className="font-mono text-zinc-300">{sub.id}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-zinc-400">Plan</span>
            <span className="font-mono text-zinc-300">{sub.planName}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-zinc-400">Subscriber</span>
            <span className="font-mono text-zinc-300">{sub.email}</span>
          </div>
        </div>

        <div className="mt-5">
          {sub.status === "APPROVAL_PENDING" ? (
            <ApproveButtons
              token={sub.id}
              kind="subscription"
              cardTitleAs={titleAs}
              cancelUrl={subContext.cancelUrl}
              ignoredCancelUrl={subContext.ignoredCancelUrl}
              hasReturnUrl={!!subContext.returnUrl}
              returnsToPayPalEmulator={isPayPalEmulatorApprovalPage(
                subContext.returnUrl,
              )}
              cancelsToPayPalEmulator={isPayPalEmulatorApprovalPage(
                subContext.cancelUrl,
              )}
              shimOpenerOrigin={shimOpenerOrigin}
            />
          ) : (
            <div className="rounded-md border border-zinc-700 bg-zinc-800/60 px-4 py-3">
              <p className="text-sm text-zinc-300">
                {sub.status === "ACTIVE"
                  ? "Already approved: this subscription is active."
                  : `Nothing to approve: this subscription is ${sub.status}.`}
              </p>
            </div>
          )}
        </div>
      </>
    );
  }

  const order = await getOrderById(token);
  if (!order) {
    return (
      <>
        <SectionLabel as={titleAs} className="font-normal">
          Order not found
        </SectionLabel>
        <p className="mt-2 text-sm text-zinc-300">
          Order <span className="font-mono text-zinc-400">{token}</span> was not
          found. It may have been removed by a data reset.
        </p>
      </>
    );
  }

  const context = getApprovalContext(order.id);

  return (
    <>
      {/* The "cart" */}
      <SectionLabel as={titleAs} className="font-normal">
        Pay merchant@business.example.com
      </SectionLabel>
      <p className="mt-2 font-mono text-3xl font-semibold text-zinc-50">
        {fmtCurrency(order.amount, order.currency)}
      </p>
      <div className="mt-4 space-y-1.5 border-t border-zinc-800 pt-4 text-xs">
        <div className="flex justify-between">
          <span className="text-zinc-400">Order</span>
          <span className="font-mono text-zinc-300">{order.id}</span>
        </div>
        <div className="flex justify-between">
          <span className="text-zinc-400">Buyer</span>
          <span className="font-mono text-zinc-300">{order.customer}</span>
        </div>
        <div className="flex justify-between">
          <span className="text-zinc-400">Intent</span>
          <span className="font-mono text-zinc-300">
            {order.intent === "AUTHORIZE"
              ? "AUTHORIZE: funds reserved on approval"
              : "CAPTURE: charged after approval"}
          </span>
        </div>
      </div>

      <div className="mt-5">
        {order.status === "PENDING" ? (
          <ApproveButtons
            token={order.id}
            cardTitleAs={titleAs}
            cancelUrl={context.cancelUrl}
            ignoredCancelUrl={context.ignoredCancelUrl}
            hasReturnUrl={!!context.returnUrl}
            returnsToPayPalEmulator={isPayPalEmulatorApprovalPage(
              context.returnUrl,
            )}
            cancelsToPayPalEmulator={isPayPalEmulatorApprovalPage(
              context.cancelUrl,
            )}
            shimOpenerOrigin={shimOpenerOrigin}
          />
        ) : (
          <div className="rounded-md border border-zinc-700 bg-zinc-800/60 px-4 py-3">
            <p className="text-sm text-zinc-300">
              {order.status === "APPROVED"
                ? "Already approved: your server can capture (or authorize) it now."
                : `Nothing to approve: this order is ${order.status}.`}
            </p>
          </div>
        )}
      </div>
    </>
  );
}
