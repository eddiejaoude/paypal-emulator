import Link from "next/link";
import { fmtCurrency } from "@/lib/format";
import {
  syncApprovedOrder,
  syncApprovedSubscription,
} from "@/lib/approval-sync";
import type { ApprovalReturn } from "@/lib/approval-return";
import type { Order, Subscriber } from "@/types";
import { SectionLabel } from "@/components/ui/section-label";

/**
 * The buyer-approval card for a REAL PayPal return (sandbox/live). A buyer who
 * approved on paypal.com is redirected back to Studio's /approve route; this
 * fetches the single resource, upserts it so the dashboard shows it, and
 * renders the real status in the same chrome the emulator flow uses.
 *
 * Rendered only when Studio is not offline — the page guards that — so no
 * PayPal call is ever made from the offline server.
 */

/** The green "approved" panel, shared by the subscription and order states. */
function ApprovedPanel({
  status,
  children,
}: {
  status: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="rounded-md border border-green-900/50 bg-green-950/30 px-4 py-3">
      <p className="text-sm font-medium text-green-400">
        Approved — status {status}
      </p>
      {children}
    </div>
  );
}

/** A labelled key/value row in the resource summary. */
function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between">
      <span className="text-zinc-400">{label}</span>
      <span className="font-mono text-zinc-300">{value}</span>
    </div>
  );
}

function NotFound({
  id,
  kind,
}: {
  id: string;
  kind: "order" | "subscription";
}) {
  return (
    <p className="text-sm text-zinc-300">
      {kind === "subscription" ? "Subscription" : "Order"}{" "}
      <span className="font-mono text-zinc-400">{id}</span> was not found at
      PayPal — it may not exist, or belong to a different account.
    </p>
  );
}

function CancelledPanel({
  id,
  kind,
}: {
  id?: string;
  kind?: "order" | "subscription";
}) {
  return (
    <>
      <div className="rounded-md border border-amber-900/50 bg-amber-950/30 px-4 py-3">
        <p className="text-sm font-medium text-amber-400">Checkout cancelled</p>
        <p className="mt-1 text-xs text-zinc-400">
          {kind === "subscription"
            ? "The subscription was not approved — nothing bills, and the buyer could return later. "
            : kind === "order"
              ? "The order was not approved or charged — the buyer could return later. "
              : "The buyer cancelled at PayPal — nothing was approved. "}
          This is the{" "}
          <code className="font-mono text-zinc-300">cancel_url</code> landing
          your <code className="font-mono">onCancel</code> path must survive.
        </p>
      </div>
      {id && (
        <div className="mt-4 border-t border-zinc-800 pt-4 text-xs">
          <DetailRow
            label={kind === "subscription" ? "Subscription" : "Order"}
            value={id}
          />
        </div>
      )}
    </>
  );
}

function SubscriptionApproved({ sub }: { sub: Subscriber }) {
  return (
    <>
      <SectionLabel as="p" className="font-normal">
        Subscription approved at PayPal
      </SectionLabel>
      <p className="mt-2 font-mono text-3xl font-semibold text-zinc-50">
        {fmtCurrency(sub.amount, sub.currency)}
        <span className="text-base text-zinc-400">/period</span>
      </p>
      <div className="mt-4 space-y-1.5 border-t border-zinc-800 pt-4 text-xs">
        <DetailRow label="Subscription" value={sub.id} />
        <DetailRow label="Plan" value={sub.planName} />
        {sub.email && <DetailRow label="Subscriber" value={sub.email} />}
      </div>
      <div className="mt-5">
        <ApprovedPanel status={sub.status}>
          <p className="mt-1 text-xs text-zinc-400">
            {sub.status === "ACTIVE"
              ? "The subscription is active and billing on its plan's cycle. "
              : sub.status === "APPROVED"
                ? "Approved — PayPal starts billing on the subscription's start date. "
                : `PayPal reports this subscription as ${sub.status}. `}
            It now appears on your{" "}
            <Link
              href="/dashboard/subscriptions"
              className="text-zinc-300 underline underline-offset-2 hover:text-zinc-100"
            >
              Subscriptions
            </Link>{" "}
            page.
          </p>
        </ApprovedPanel>
      </div>
    </>
  );
}

function OrderApproved({
  order,
  writesAllowed,
}: {
  order: Order;
  writesAllowed: boolean;
}) {
  const captureNext = order.status === "APPROVED";
  return (
    <>
      <SectionLabel as="p" className="font-normal">
        Payment approved at PayPal
      </SectionLabel>
      <p className="mt-2 font-mono text-3xl font-semibold text-zinc-50">
        {fmtCurrency(order.amount, order.currency)}
      </p>
      <div className="mt-4 space-y-1.5 border-t border-zinc-800 pt-4 text-xs">
        <DetailRow label="Order" value={order.id} />
        {order.customer && <DetailRow label="Buyer" value={order.customer} />}
        <DetailRow
          label="Intent"
          value={
            order.intent === "AUTHORIZE"
              ? "AUTHORIZE — funds reserved on approval"
              : "CAPTURE — charged after approval"
          }
        />
      </div>
      <div className="mt-5">
        <ApprovedPanel status={order.status}>
          <p className="mt-1 text-xs text-zinc-400">
            {captureNext
              ? order.intent === "AUTHORIZE"
                ? "Next step: your server authorizes it to reserve the funds. "
                : "Next step: your server captures it to take payment. "
              : "It now appears on your Payments page. "}
          </p>
        </ApprovedPanel>
        {captureNext &&
          (writesAllowed ? (
            <Link
              href={`/dashboard/payments/${order.id}`}
              className="mt-3 block min-h-11 w-full rounded-md bg-blue-600 px-4 py-2.5 text-center text-sm font-semibold text-white transition-colors hover:bg-blue-500"
            >
              {order.intent === "AUTHORIZE"
                ? "Authorize this order →"
                : "Capture this order →"}
            </Link>
          ) : (
            <p className="mt-3 rounded-md border border-zinc-700 bg-zinc-800/60 px-4 py-3 text-xs text-zinc-400">
              Live mode is read-only. Set{" "}
              <code className="font-mono text-zinc-300">
                STUDIO_ALLOW_LIVE=true
              </code>{" "}
              to capture from Studio, or capture from your own server.
            </p>
          ))}
      </div>
    </>
  );
}

export async function RealApprovalCard({
  ret,
  writesAllowed,
}: {
  ret: Exclude<ApprovalReturn, { kind: "emulator" }>;
  writesAllowed: boolean;
}) {
  if (ret.kind === "real-cancelled") return <CancelledPanel />;

  if (ret.kind === "real-subscription") {
    if (ret.cancelled)
      return <CancelledPanel id={ret.id} kind="subscription" />;
    const sub = await syncApprovedSubscription(ret.id);
    if (!sub) return <NotFound id={ret.id} kind="subscription" />;
    return <SubscriptionApproved sub={sub} />;
  }

  // real-order
  if (ret.cancelled) return <CancelledPanel id={ret.id} kind="order" />;
  const order = await syncApprovedOrder(ret.id);
  if (!order) return <NotFound id={ret.id} kind="order" />;
  return <OrderApproved order={order} writesAllowed={writesAllowed} />;
}
