import Link from "next/link";
import { fmtCurrency } from "@/lib/format";
import {
  syncApprovedOrder,
  syncApprovedSubscription,
} from "@/lib/approval-sync";
import type { ApprovalReturn } from "@/lib/approval-return";
import {
  LEAVE_SNAPSHOT_ACTION,
  SNAPSHOT_LABEL,
  SYNC_SANDBOX_ACTION,
} from "@/lib/mode-copy";
import { sandboxSnapshotActive } from "@/lib/state-store";
import type { Order, Subscriber } from "@/types";
import { SectionLabel } from "@/components/ui/section-label";
import { SubscriberPriceHeadline } from "@/components/dashboard/subscriber-price";

/**
 * The buyer-approval card for a REAL PayPal sandbox return. A buyer who
 * approved on paypal.com is redirected back to PayPal Emulator's /approve route; this
 * fetches the single resource, upserts it so the dashboard shows it, and
 * renders the real status in the emulator flow's chrome, which labels it a
 * PayPal sandbox return rather than a simulation (ApprovalChrome, #671).
 *
 * Rendered only when PayPal Emulator is not offline — the page guards that — so no
 * PayPal call is ever made from the offline server.
 *
 * Only the standalone /approve page renders this card (the dashboard overlay
 * never sees a PayPal return), so every state's title is that page's one
 * `<h1>` (#670).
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
        Approved: status {status}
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
    <>
      <SectionLabel as="h1" className="font-normal">
        {kind === "subscription" ? "Subscription" : "Order"} not found
      </SectionLabel>
      <p className="mt-2 text-sm text-zinc-300">
        {kind === "subscription" ? "Subscription" : "Order"}{" "}
        <span className="font-mono text-zinc-400">{id}</span> was not found at
        PayPal. It may not exist, or it may belong to a different account.
      </p>
    </>
  );
}

/**
 * PayPal answered with the order, and the answer carried no money PayPal Emulator could
 * store (orderFromDetail refuses to guess a currency). Nothing was written, so
 * this is NOT the not-found state: saying so about an order PayPal just
 * described would send the developer looking for the wrong bug.
 */
function NoAmountReported({ id }: { id: string }) {
  return (
    <>
      <div className="rounded-md border border-amber-900/50 bg-amber-950/30 px-4 py-3">
        <h1 className="text-sm font-medium text-amber-400">
          No amount reported for this order
        </h1>
        <p className="mt-1 text-xs text-zinc-400">
          PayPal described this order without an amount, which is what a create
          answers unless your app asked for the full representation. PayPal
          Emulator will not invent a currency, so nothing is stored on your{" "}
          <Link
            href="/dashboard/payments"
            className="text-zinc-300 underline underline-offset-2 hover:text-zinc-100"
          >
            Payments
          </Link>{" "}
          page yet. Capture or authorize the order, or send{" "}
          <code className="font-mono text-zinc-300">
            Prefer: return=representation
          </code>{" "}
          on the create, and the payment is listed the moment the amount
          arrives.
        </p>
      </div>
      <div className="mt-4 border-t border-zinc-800 pt-4 text-xs">
        <DetailRow label="Order" value={id} />
      </div>
    </>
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
        <h1 className="text-sm font-medium text-amber-400">
          Checkout cancelled
        </h1>
        <p className="mt-1 text-xs text-zinc-400">
          {kind === "subscription"
            ? "The subscription was not approved, so nothing bills, and the buyer could return later. "
            : kind === "order"
              ? "The order was not approved or charged, and the buyer could return later. "
              : "The buyer cancelled at PayPal, so nothing was approved. "}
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

/**
 * The sandbox snapshot (#292) on the buyer's return. The approval happened at
 * PayPal; what the snapshot refuses is fetching the resource and writing it
 * into the file it is showing. This page has no "Go back online" control of
 * its own (the dashboard strip, the sync menu and ⌘K do), so it says where
 * that control is rather than reusing the pressed-action refusal.
 */
function SnapshotReturn({
  id,
  kind,
}: {
  id: string;
  kind: "order" | "subscription";
}) {
  return (
    <>
      <div className="rounded-md border border-amber-900/50 bg-amber-950/30 px-4 py-3">
        <h1 className="text-sm font-medium text-amber-400">
          Approved at PayPal, not shown in PayPal Emulator yet
        </h1>
        <p className="mt-1 text-xs text-zinc-400">
          PayPal Emulator is showing the {SNAPSHOT_LABEL.toLowerCase()}, which
          makes no PayPal calls and no changes, so this {kind} is not on your
          dashboard yet. Open the{" "}
          <Link
            href="/dashboard"
            className="text-zinc-300 underline underline-offset-2 hover:text-zinc-100"
          >
            dashboard
          </Link>
          , click {LEAVE_SNAPSHOT_ACTION}, then {SYNC_SANDBOX_ACTION}, and it
          appears.
        </p>
      </div>
      <div className="mt-4 border-t border-zinc-800 pt-4 text-xs">
        <DetailRow
          label={kind === "subscription" ? "Subscription" : "Order"}
          value={id}
        />
      </div>
    </>
  );
}

function SubscriptionApproved({ sub }: { sub: Subscriber }) {
  return (
    <>
      <SectionLabel as="h1" className="font-normal">
        Subscription approved at PayPal
      </SectionLabel>
      <SubscriberPriceHeadline price={sub.price} />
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
                ? "Approved: PayPal starts billing on the subscription's start date. "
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

function OrderApproved({ order }: { order: Order }) {
  const captureNext = order.status === "APPROVED";
  return (
    <>
      <SectionLabel as="h1" className="font-normal">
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
              ? "AUTHORIZE: funds reserved on approval"
              : "CAPTURE: charged after approval"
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
        {captureNext && (
          <Link
            href={`/dashboard/payments/${order.id}`}
            className="mt-3 block min-h-11 w-full rounded-md bg-blue-600 px-4 py-2.5 text-center text-sm font-semibold text-white transition-colors hover:bg-blue-500"
          >
            {order.intent === "AUTHORIZE"
              ? "Authorize this order"
              : "Capture this order"}{" "}
            <span aria-hidden="true">→</span>
          </Link>
        )}
      </div>
    </>
  );
}

export async function RealApprovalCard({
  ret,
}: {
  ret: Exclude<ApprovalReturn, { kind: "emulator" }>;
}) {
  if (ret.kind === "real-cancelled") return <CancelledPanel />;
  const kind = ret.kind === "real-subscription" ? "subscription" : "order";
  // A cancel landing reads nothing from PayPal, so it is the same card in the
  // snapshot as anywhere else.
  if (ret.cancelled) return <CancelledPanel id={ret.id} kind={kind} />;

  // The sandbox snapshot (#292): both branches below fetch the resource from
  // PayPal and write it into the snapshot's database, and the snapshot does
  // neither. The resource is still at PayPal; it lands on the next sync.
  if (sandboxSnapshotActive())
    return <SnapshotReturn id={ret.id} kind={kind} />;

  if (ret.kind === "real-subscription") {
    const sub = await syncApprovedSubscription(ret.id);
    if (!sub) return <NotFound id={ret.id} kind="subscription" />;
    return <SubscriptionApproved sub={sub} />;
  }

  // real-order
  const sync = await syncApprovedOrder(ret.id);
  if (sync.kind === "not-found") return <NotFound id={ret.id} kind="order" />;
  if (sync.kind === "no-amount") return <NoAmountReported id={ret.id} />;
  return <OrderApproved order={sync.order} />;
}
