import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getInvoiceById } from "@/lib/invoice-store";
import { getDeliveriesNaming } from "@/lib/paypal";
import { isOffline } from "@/lib/env";
import {
  fmtBilledTo,
  fmtCurrency,
  fmtDate,
  fmtDateTimeMedium,
} from "@/lib/format";
import { RESOURCE_TABS, selectedTab, tabLinks } from "@/lib/object-tabs";
import { RESOURCE_READS } from "@/lib/resource-json";
import {
  DeliveryList,
  EVENTS_SHOWN,
  SANDBOX_DELIVERIES_HINT,
} from "@/components/dashboard/delivery-list";
import { InvoiceActions } from "@/components/dashboard/invoice-actions";
import { InvoiceStatusChip } from "@/components/dashboard/invoice-status-chip";
import { OpenInExplorer } from "@/components/dashboard/open-in-explorer";
import { ResourceLogs } from "@/components/dashboard/recorded-calls";
import { ResourceJsonTab } from "@/components/dashboard/resource-json-tab";
import { EmptyRow } from "@/components/ui/empty-state";
import { CARD } from "@/components/ui/card";
import { SECTION_LABEL } from "@/components/ui/section-label";
import { UrlTabs } from "@/components/ui/url-tabs";
import { cn } from "@/lib/cn";

interface PageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string | string[] }>;
}

/**
 * The id is the invoice's own PayPal id, so the tab can name the invoice
 * without a second read.
 */
export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  const { id } = await params;
  return { title: `Invoice ${decodeURIComponent(id)}` };
}

/**
 * One invoice: its line items, every payment recorded against it, and the
 * action its status allows. This is the page an invoice's `self` link is the
 * API-side twin of — the same fields, read from the same row.
 *
 * Overview is that page; Resource JSON is the invoice as the developer's
 * app receives it, Logs the recorded calls that named it and Events the
 * INVOICING.INVOICE.* deliveries about it (#1223).
 */
export default async function InvoicePage({ params, searchParams }: PageProps) {
  const [{ id }, { tab: rawTab }] = await Promise.all([params, searchParams]);
  const invoice = await getInvoiceById(decodeURIComponent(id));
  if (!invoice) notFound();

  const due = Math.max(invoice.amount - invoice.paidAmount, 0);
  const tab = selectedTab(rawTab, RESOURCE_TABS);
  const href = `/dashboard/invoices/${encodeURIComponent(invoice.id)}`;
  const offline = await isOffline();

  return (
    <div className="flex flex-col gap-8 p-4 sm:p-6 lg:p-8">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <Link
            href="/dashboard/invoices"
            className="text-xs text-zinc-400 transition-colors hover:text-zinc-200"
          >
            <span aria-hidden="true">←</span> Invoices
          </Link>
          <h1 className="mt-2 flex items-center gap-3 text-xl font-semibold text-zinc-50">
            {invoice.number}
            <InvoiceStatusChip status={invoice.status} />
          </h1>
          <p className="mt-1 font-mono text-xs text-zinc-400">{invoice.id}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <OpenInExplorer
            operation={RESOURCE_READS.invoice.operation}
            id={invoice.id}
          />
          <InvoiceActions invoiceId={invoice.id} status={invoice.status} />
        </div>
      </div>

      <UrlTabs
        label="Invoice views"
        idPrefix="invoice"
        tabs={tabLinks(href, RESOURCE_TABS)}
        selected={tab}
        panelClassName="flex flex-col gap-8"
      >
        {tab === "json" ? (
          <ResourceJsonTab
            read={RESOURCE_READS.invoice}
            id={invoice.id}
            offline={offline}
          />
        ) : tab === "logs" ? (
          <ResourceLogs id={invoice.id} kinds={["invoice"]} />
        ) : tab === "events" ? (
          <InvoiceEvents id={invoice.id} offline={offline} />
        ) : (
          <>
            <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
              {[
                ["Billed to", fmtBilledTo(invoice)],
                ["Total", fmtCurrency(invoice.amount, invoice.currency)],
                ["Paid", fmtCurrency(invoice.paidAmount, invoice.currency)],
                ["Due", fmtCurrency(due, invoice.currency)],
                ["Invoice date", fmtDate(invoice.invoiceDate)],
                ["Due date", fmtDate(invoice.dueDate)],
                ["Created", fmtDateTimeMedium(invoice.createdAt)],
                ["Updated", fmtDateTimeMedium(invoice.updatedAt)],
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

            {invoice.note && (
              <p className={cn(CARD, "text-sm text-zinc-300")}>
                {invoice.note}
              </p>
            )}

            <section className="rounded-lg border border-zinc-800 bg-zinc-900">
              <h2 className="border-b border-zinc-800 px-5 py-3 text-sm font-semibold text-zinc-100">
                Line items
              </h2>
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-zinc-800">
                    <th className="px-5 py-3 text-left font-medium text-zinc-400">
                      Item
                    </th>
                    <th className="px-5 py-3 text-right font-medium text-zinc-400">
                      Quantity
                    </th>
                    <th className="px-5 py-3 text-right font-medium text-zinc-400">
                      Unit
                    </th>
                    <th className="px-5 py-3 text-right font-medium text-zinc-400">
                      Line total
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800">
                  {invoice.items.length === 0 && (
                    <EmptyRow
                      colSpan={4}
                      message="No line items."
                      hint={
                        // PUT answers 422 INVOICE_NOT_EDITABLE past DRAFT, so only
                        // a draft is told how to add one.
                        invoice.status === "DRAFT"
                          ? "PUT the invoice with an items list to add one."
                          : "Only a draft invoice can be changed."
                      }
                    />
                  )}
                  {invoice.items.map((item, index) => (
                    <tr key={`${item.name}-${index}`}>
                      <td className="px-5 py-3 text-zinc-200">
                        {/* Invoicing v2 stores a blank item name as a space (#265). */}
                        {item.name.trim() === "" ? "Unnamed item" : item.name}
                      </td>
                      <td className="px-5 py-3 text-right font-mono text-xs text-zinc-400">
                        {item.quantity}
                      </td>
                      <td className="px-5 py-3 text-right font-mono text-xs text-zinc-400">
                        {fmtCurrency(item.unitAmount, invoice.currency)}
                      </td>
                      <td className="px-5 py-3 text-right font-mono text-zinc-200">
                        {fmtCurrency(
                          item.quantity * item.unitAmount,
                          invoice.currency,
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>

            <section className="rounded-lg border border-zinc-800 bg-zinc-900">
              <h2 className="border-b border-zinc-800 px-5 py-3 text-sm font-semibold text-zinc-100">
                Payments recorded
              </h2>
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-zinc-800">
                    <th className="px-5 py-3 text-left font-medium text-zinc-400">
                      Payment
                    </th>
                    <th className="px-5 py-3 text-left font-medium text-zinc-400">
                      Method
                    </th>
                    <th className="px-5 py-3 text-right font-medium text-zinc-400">
                      Amount
                    </th>
                    <th className="px-5 py-3 text-left font-medium text-zinc-400">
                      Date
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800">
                  {invoice.payments.length === 0 && (
                    <EmptyRow
                      colSpan={4}
                      message="No payments recorded."
                      hint="Record one from the button above, or POST to the invoice's payments endpoint."
                    />
                  )}
                  {invoice.payments.map((payment) => (
                    <tr key={payment.id}>
                      <td className="px-5 py-3 font-mono text-xs text-zinc-300">
                        {payment.id}
                      </td>
                      <td className="px-5 py-3 font-mono text-[11px] text-zinc-400">
                        {payment.type} · {payment.method}
                      </td>
                      <td className="px-5 py-3 text-right font-mono text-zinc-200">
                        {fmtCurrency(payment.amount, invoice.currency)}
                      </td>
                      <td className="px-5 py-3 text-xs text-zinc-400">
                        {fmtDate(payment.date)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          </>
        )}
      </UrlTabs>
    </div>
  );
}

/** The Events tab: the INVOICING.INVOICE.* deliveries about this invoice. */
async function InvoiceEvents({
  id,
  offline,
}: {
  id: string;
  offline: boolean;
}) {
  const { deliveries, total } = await getDeliveriesNaming([id], EVENTS_SHOWN);
  return (
    <DeliveryList
      deliveries={deliveries}
      total={total}
      emptyHint={
        offline
          ? "Send the invoice or record a payment, and the events the emulator sends land here."
          : SANDBOX_DELIVERIES_HINT
      }
      headingId="invoice-events-title"
    />
  );
}
