import Link from "next/link";

import { ActionForm } from "@/app/action-form";
import {
  cancelCurrentSubscription,
  payOutstandingBalance,
  resumeBilling,
} from "@/app/actions";
import { ACCESS_COPY } from "@/lib/access";
import { getSubscription, paypalEmulatorPageUrl } from "@/lib/paypal";
import { formatMoney } from "@/lib/plan";
import { loadStore, type StoredSale } from "@/lib/store";

export const dynamic = "force-dynamic";

/** The statuses PayPal accepts `POST …/cancel` from, once approved. */
const CANCELABLE = ["APPROVED", "ACTIVE", "SUSPENDED"];

/** Statuses PayPal never bills again, whatever date it still reports. */
const ENDED = ["CANCELLED", "EXPIRED"];

const SALE_STATUS: Record<NonNullable<StoredSale["reversal"]>, string> = {
  refunded: "Refunded",
  reversed: "Reversed by PayPal",
};

function day(iso: string | null): string {
  return iso && !Number.isNaN(Date.parse(iso))
    ? new Date(iso).toISOString().slice(0, 10)
    : "unknown";
}

function minute(iso: string): string {
  return `${new Date(iso).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** What the account page says after an action redirects back to it. */
const NOTICES: Record<string, string> = {
  canceled:
    "PayPal canceled the subscription. Access ends when its BILLING.SUBSCRIPTION.CANCELLED webhook arrives.",
  resumed:
    "PayPal resumed billing. Access returns when its BILLING.SUBSCRIPTION.ACTIVATED webhook arrives.",
  paid: "PayPal collected the outstanding balance and resumed billing. Access returns when its BILLING.SUBSCRIPTION.ACTIVATED and PAYMENT.SALE.COMPLETED webhooks arrive.",
};

export default async function AccountPage({
  searchParams,
}: PageProps<"/account">) {
  const { notice: noticeKey } = await searchParams;
  const notice =
    typeof noticeKey === "string" && Object.hasOwn(NOTICES, noticeKey)
      ? NOTICES[noticeKey]
      : null;
  const store = await loadStore();
  const stored = store.currentSubscriptionId
    ? store.subscriptions[store.currentSubscriptionId]
    : undefined;

  if (!stored) {
    return (
      <main className="page">
        <section className="card" aria-labelledby="account-title">
          <h1 id="account-title">Your account</h1>
          <p className="lead">
            You have no subscription yet. Choose a plan to start one.
          </p>
          <Link className="button button-primary" href="/">
            See plans
          </Link>
        </section>
      </main>
    );
  }

  const live = await getSubscription(stored.id, crypto.randomUUID());
  const subscription = live.ok ? live.value : null;
  const balance = subscription?.outstandingBalance ?? null;
  const owes = balance !== null && Number(balance.value) > 0;
  const access = ACCESS_COPY[stored.access];

  return (
    <main className="page page-wide">
      <section className="card" aria-labelledby="account-title">
        <h1 id="account-title">Your account</h1>
        <p className="form-notice" role="status">
          {notice}
        </p>
        {live.ok ? null : (
          <p className="form-error" role="alert">
            {live.message}
          </p>
        )}
        <dl className="summary">
          <div>
            <dt>Access</dt>
            <dd>
              <span className={`access access-${stored.access}`}>
                {access.label}
              </span>
              <span className="summary-detail">{access.detail}</span>
            </dd>
          </div>
          <div>
            <dt>PayPal status</dt>
            <dd>{subscription?.status ?? "unknown"}</dd>
          </div>
          <div>
            <dt>Next billing</dt>
            <dd>
              {subscription && ENDED.includes(subscription.status)
                ? "none, the subscription has ended"
                : day(subscription?.nextBillingTime ?? null)}
            </dd>
          </div>
          <div>
            <dt>Outstanding balance</dt>
            <dd>{balance ? formatMoney(balance) : "none"}</dd>
          </div>
          <div>
            <dt>Plan</dt>
            <dd className="mono">{stored.planId}</dd>
          </div>
          <div>
            <dt>Subscription</dt>
            <dd className="mono">{stored.id}</dd>
          </div>
        </dl>

        <div className="actions">
          {owes ? (
            <ActionForm
              action={payOutstandingBalance}
              fields={{ subscriptionId: stored.id }}
              label="Pay outstanding balance"
              pendingLabel="Collecting the balance"
              requestId={crypto.randomUUID()}
            />
          ) : null}
          {subscription?.status === "SUSPENDED" && !owes ? (
            <ActionForm
              action={resumeBilling}
              fields={{ subscriptionId: stored.id }}
              label="Resume billing"
              pendingLabel="Resuming billing"
              requestId={crypto.randomUUID()}
            />
          ) : null}
          {subscription && CANCELABLE.includes(subscription.status) ? (
            <ActionForm
              action={cancelCurrentSubscription}
              fields={{ subscriptionId: stored.id }}
              label="Cancel subscription"
              pendingLabel="Canceling the subscription"
              requestId={crypto.randomUUID()}
              tone="danger"
            />
          ) : null}
        </div>

        <p className="fine-print">
          Renewals and failed payments reach this app as webhooks, in the
          background.{" "}
          <a className="text-link" href="/account">
            Check for updates
          </a>{" "}
          or{" "}
          <a
            className="text-link"
            href={paypalEmulatorPageUrl("/dashboard/subscriptions")}
          >
            open Subscriptions in PayPal Emulator
          </a>{" "}
          to bill the next cycle.
        </p>
      </section>

      <section className="card" aria-labelledby="payments-title">
        <h2 id="payments-title">Payments</h2>
        {stored.sales.length === 0 ? (
          <p>
            No payments yet. A trial bills nothing until it ends, and each
            payment arrives as PAYMENT.SALE.COMPLETED.
          </p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Sale</th>
                <th scope="col">Amount</th>
                <th scope="col">Billed</th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {stored.sales.map((sale) => (
                <tr key={sale.id}>
                  <td className="mono">{sale.id}</td>
                  <td>
                    {sale.currency
                      ? formatMoney({
                          currencyCode: sale.currency,
                          value: sale.amount,
                        })
                      : sale.amount}
                  </td>
                  <td>{day(sale.billedAt)}</td>
                  <td>
                    {sale.reversal ? SALE_STATUS[sale.reversal] : "Completed"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="card" aria-labelledby="events-title">
        <h2 id="events-title">Webhook events</h2>
        {stored.events.length === 0 ? (
          <p>
            None yet. Each verified delivery the webhook handler applies is
            listed here, newest first.
          </p>
        ) : (
          <ol className="events">
            {stored.events.map((event) => (
              <li key={event.id}>
                <span className="event-meta">
                  <time dateTime={event.receivedAt}>
                    {minute(event.receivedAt)}
                  </time>{" "}
                  <code>{event.type}</code>
                </span>
                <span>{event.summary}</span>
              </li>
            ))}
          </ol>
        )}
      </section>
    </main>
  );
}
