import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getPayoutBatchById } from "@/lib/payout-store";
import { getPayoutDeliveries } from "@/lib/paypal";
import { isOffline } from "@/lib/env";
import { fmtCurrency, fmtDateTimeMedium } from "@/lib/format";
import { RESOURCE_TABS, selectedTab, tabLinks } from "@/lib/object-tabs";
import { RESOURCE_READS } from "@/lib/resource-json";
import {
  DeliveryList,
  EVENTS_SHOWN,
  SANDBOX_DELIVERIES_HINT,
} from "@/components/dashboard/delivery-list";
import { OpenInExplorer } from "@/components/dashboard/open-in-explorer";
import {
  PayoutBatchActions,
  PayoutItemActions,
} from "@/components/dashboard/payout-actions";
import {
  PayoutBatchStatusChip,
  PayoutItemStatusChip,
} from "@/components/dashboard/payout-status-chip";
import { ResourceLogs } from "@/components/dashboard/recorded-calls";
import { ResourceJsonTab } from "@/components/dashboard/resource-json-tab";
import { EmptyRow } from "@/components/ui/empty-state";
import { SECTION_LABEL } from "@/components/ui/section-label";
import { UrlTabs } from "@/components/ui/url-tabs";
import { cn } from "@/lib/cn";

interface PageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string | string[] }>;
}

export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  const { id } = await params;
  return { title: `Payout ${decodeURIComponent(id)}` };
}

/**
 * One payout batch and every item in it — the page PayPal's "check the status
 * of each item" advice needs, since the batch status alone cannot tell you
 * whether anybody was actually paid.
 *
 * Overview is that page; Resource JSON is the batch as the developer's app
 * receives it, Logs the recorded calls that named it and Events the
 * PAYMENT.PAYOUTSBATCH.* and PAYMENT.PAYOUTS-ITEM.* deliveries about it
 * (#1223).
 */
export default async function PayoutBatchPage({
  params,
  searchParams,
}: PageProps) {
  const [{ id }, { tab: rawTab }] = await Promise.all([params, searchParams]);
  const batch = await getPayoutBatchById(decodeURIComponent(id));
  if (!batch) notFound();

  const paid = batch.items
    .filter((item) => item.status === "SUCCESS")
    .reduce((sum, item) => sum + item.amount, 0);
  const tab = selectedTab(rawTab, RESOURCE_TABS);
  const href = `/dashboard/payouts/${encodeURIComponent(batch.id)}`;
  const offline = await isOffline();

  return (
    <div className="flex flex-col gap-8 p-4 sm:p-6 lg:p-8">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <Link
            href="/dashboard/payouts"
            className="text-xs text-zinc-400 transition-colors hover:text-zinc-200"
          >
            <span aria-hidden="true">←</span> Payouts
          </Link>
          <h1 className="mt-2 flex items-center gap-3 font-mono text-lg font-semibold text-zinc-50">
            {batch.id}
            <PayoutBatchStatusChip status={batch.status} />
          </h1>
          <p className="mt-1 font-mono text-xs text-zinc-400">
            {batch.senderBatchId}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <OpenInExplorer
            operation={RESOURCE_READS.payout.operation}
            id={batch.id}
          />
          <PayoutBatchActions batchId={batch.id} status={batch.status} />
        </div>
      </div>

      <UrlTabs
        label="Payout views"
        idPrefix="payout"
        tabs={tabLinks(href, RESOURCE_TABS)}
        selected={tab}
        panelClassName="flex flex-col gap-8"
      >
        {tab === "json" ? (
          <ResourceJsonTab
            read={RESOURCE_READS.payout}
            id={batch.id}
            offline={offline}
          />
        ) : tab === "logs" ? (
          <ResourceLogs id={batch.id} kinds={["payout"]} />
        ) : tab === "events" ? (
          <PayoutEvents id={batch.id} offline={offline} />
        ) : (
          <>
            <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
              {[
                ["Requested", fmtCurrency(batch.amount, batch.currency)],
                ["Actually paid", fmtCurrency(paid, batch.currency)],
                ["Fees", fmtCurrency(batch.fees, batch.currency)],
                ["Items", String(batch.items.length)],
                ["Created", fmtDateTimeMedium(batch.createdAt)],
                // A word for each empty field, never a bare dash: inside a <dd> or a
                // cell a lone dash reads as nothing at all to assistive tech (#578).
                [
                  "Completed",
                  batch.completedAt
                    ? fmtDateTimeMedium(batch.completedAt)
                    : "Not completed",
                ],
                ["Email subject", batch.emailSubject ?? "None"],
                ["Updated", fmtDateTimeMedium(batch.updatedAt)],
              ].map(([label, value]) => (
                <div
                  key={label}
                  className="rounded-lg border border-zinc-800 bg-zinc-900 px-4 py-3"
                >
                  <dt
                    className={cn(
                      SECTION_LABEL,
                      "text-[11px] font-normal tracking-wide",
                    )}
                  >
                    {label}
                  </dt>
                  <dd className="mt-1 text-sm text-zinc-200">{value}</dd>
                </div>
              ))}
            </dl>

            <section className="rounded-lg border border-zinc-800 bg-zinc-900">
              <h2
                id="payout-items-title"
                className="border-b border-zinc-800 px-5 py-3 text-sm font-semibold text-zinc-100"
              >
                Items
              </h2>
              {/* On a phone the six columns scroll sideways, and a batch
                  with no items holds nothing focusable: tabIndex and the
                  region role make that scroll reachable without a pointer
                  (axe: scrollable-region-focusable, serious), named by the
                  heading. */}
              <div
                role="region"
                aria-labelledby="payout-items-title"
                tabIndex={0}
                className="overflow-x-auto focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-500"
              >
                <table className="w-full min-w-[44rem] text-sm">
                  <thead>
                    <tr className="border-b border-zinc-800">
                      <th className="px-5 py-3 text-left font-medium text-zinc-400">
                        Item
                      </th>
                      <th className="px-5 py-3 text-left font-medium text-zinc-400">
                        Recipient
                      </th>
                      <th className="px-5 py-3 text-right font-medium text-zinc-400">
                        Amount
                      </th>
                      <th className="px-5 py-3 text-left font-medium text-zinc-400">
                        Status
                      </th>
                      <th className="px-5 py-3 text-left font-medium text-zinc-400">
                        Transaction
                      </th>
                      <th className="px-5 py-3 text-left font-medium text-zinc-400">
                        Actions
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-800">
                    {batch.items.length === 0 && (
                      <EmptyRow
                        colSpan={6}
                        message="This batch has no items."
                      />
                    )}
                    {batch.items.map((item) => (
                      <tr key={item.id} id={item.id}>
                        <td className="px-5 py-3">
                          <span className="font-mono text-xs text-zinc-300">
                            {item.id}
                          </span>
                          <p className="mt-0.5 font-mono text-[11px] text-zinc-400">
                            {item.senderItemId}
                          </p>
                        </td>
                        <td className="px-5 py-3 text-xs text-zinc-400">
                          {item.receiver}
                          <p className="mt-0.5 font-mono text-[11px] text-zinc-400">
                            {item.recipientType}
                          </p>
                        </td>
                        <td className="px-5 py-3 text-right font-mono text-zinc-200">
                          {fmtCurrency(item.amount, item.currency)}
                        </td>
                        <td className="px-5 py-3">
                          <PayoutItemStatusChip status={item.status} />
                          {item.errorName && (
                            <p className="mt-1 font-mono text-[11px] text-zinc-400">
                              {item.errorName}
                            </p>
                          )}
                        </td>
                        <td className="px-5 py-3 font-mono text-[11px] text-zinc-400">
                          {item.transactionId ?? "None"}
                        </td>
                        <td className="px-5 py-3">
                          <PayoutItemActions
                            itemId={item.id}
                            status={item.status}
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          </>
        )}
      </UrlTabs>
    </div>
  );
}

/**
 * The Events tab: the batch's own deliveries and its items', which name the
 * batch in their body (getPayoutDeliveries).
 */
async function PayoutEvents({ id, offline }: { id: string; offline: boolean }) {
  const { deliveries, total } = await getPayoutDeliveries(id, EVENTS_SHOWN);
  return (
    <DeliveryList
      deliveries={deliveries}
      total={total}
      emptyHint={
        offline
          ? "Process or complete the batch, and the events the emulator sends land here."
          : SANDBOX_DELIVERIES_HINT
      }
      headingId="payout-events-title"
    />
  );
}
