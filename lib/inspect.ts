import "server-only";

import {
  getApiLogPage,
  resourceKindsForId,
  type ApiLogEntry,
} from "@/lib/api-log-store";
import { getDisputeById } from "@/lib/dispute-store";
import { handleGetCapture } from "@/lib/emulator/handlers/payments";
import { asObject } from "@/lib/emulator/wire";
import { isOffline } from "@/lib/env";
import { isInspectableId } from "@/lib/inspect-id";
import { getInvoiceById } from "@/lib/invoice-store";
import {
  countPaymentsForTransactionId,
  getPayment,
  getSubscriber,
} from "@/lib/paypal";
import { getPayoutBatchById, getPayoutItemById } from "@/lib/payout-store";
import {
  paymentSearchHref,
  RESOURCE_KIND_LABELS,
  type ResourceKind,
} from "@/lib/request-correlation";
import { apiLogFilterHref } from "@/lib/request-filters";
import { transactionRead } from "@/lib/resource-json";
import { subscriberHref } from "@/lib/subscriber-href";
import { webhookEventHref } from "@/lib/webhook-event-href";
import { findEventSummaryById } from "@/lib/webhook-store";
import { isOrder, type StoredPayment } from "@/types";

/**
 * What one pasted id is, for the object inspector (`/dashboard/inspect/<id>`,
 * #1223): the records PayPal Emulator holds under it, and failing those the
 * recorded calls that mention it.
 *
 * Every store is asked by the exact id, never by a pattern, and nothing is
 * derived from an id's shape: a capture is found because the emulator
 * answers GET for it, not because its id starts with `CAP-`. An id the
 * pattern refuses (lib/inspect-id.ts) reaches no store at all.
 */

/** One record an id names, and where its page is. */
export interface InspectMatch {
  /** What the record is, as the page names it: "Payment", "Invoice". */
  label: string;
  /** One line telling this record from another with the same id. */
  detail: string;
  /** Its page, on the Resource JSON tab where the page has one. */
  href: string;
}

export type InspectResult =
  /** Not shaped like an id; nothing was looked up. */
  | { kind: "refused" }
  | { kind: "found"; matches: InspectMatch[] }
  /** No record; the newest recorded calls whose text contains the id. */
  | { kind: "none"; mentions: ApiLogEntry[]; mentionTotal: number };

/** Recorded calls listed under "No record has the id". */
const MENTIONS_SHOWN = 5;

/** A payment's page, on its Resource JSON tab. */
function paymentJsonHref(payment: StoredPayment): string {
  return `/dashboard/payments/${encodeURIComponent(payment.id)}?tab=json`;
}

/** The order a capture the emulator answers for belongs to, from its body. */
async function emulatorCaptureOrder(id: string): Promise<string | null> {
  const answer = await handleGetCapture(id);
  if (answer.status !== 200) return null;
  const related = asObject(
    asObject(asObject(answer.body).supplementary_data).related_ids,
  );
  return typeof related.order_id === "string" ? related.order_id : null;
}

/**
 * The payment records an id names: the row it keys or the one reported
 * transaction it identifies (getPayment), the reported transactions that
 * share it, or, offline, the order a capture with that id belongs to. Also
 * the request-log kinds those records account for, so the same record is
 * not listed a second time as "named by recorded calls".
 */
async function paymentMatches(
  id: string,
): Promise<{ matches: InspectMatch[]; kinds: ResourceKind[] }> {
  const payment = await getPayment(id);
  if (payment) {
    return {
      matches: [
        {
          label: isOrder(payment)
            ? "Payment (order)"
            : "Payment (reported transaction)",
          detail: `${payment.status} · ${payment.customer || "no payer email"}`,
          href: paymentJsonHref(payment),
        },
      ],
      kinds: isOrder(payment)
        ? ["order"]
        : ["transaction", transactionRead(payment.eventCode).kind],
    };
  }
  const sharing = await countPaymentsForTransactionId(id);
  if (sharing > 1) {
    return {
      matches: [
        {
          label: "Payments (reported transactions)",
          detail: `${sharing} reported transactions share this transaction id`,
          href: paymentSearchHref(id),
        },
      ],
      kinds: ["transaction"],
    };
  }
  if (!(await isOffline())) return { matches: [], kinds: [] };
  const orderId = await emulatorCaptureOrder(id);
  const order = orderId ? await getPayment(orderId) : null;
  if (!order) return { matches: [], kinds: [] };
  return {
    matches: [
      {
        label: "Capture",
        detail: `Captured on order ${orderId}`,
        href: paymentJsonHref(order),
      },
    ],
    kinds: ["capture"],
  };
}

/** Every record an id names, in the order the page lists them. */
async function storeMatches(
  id: string,
): Promise<{ matches: InspectMatch[]; kinds: ResourceKind[] }> {
  const [payments, subscriber, invoice, batch, item, dispute, delivery] =
    await Promise.all([
      paymentMatches(id),
      getSubscriber(id),
      getInvoiceById(id),
      getPayoutBatchById(id),
      getPayoutItemById(id),
      getDisputeById(id),
      findEventSummaryById(id),
    ]);
  const matches = [...payments.matches];
  const kinds = [...payments.kinds];
  if (subscriber) {
    matches.push({
      label: "Subscription",
      detail: `${subscriber.status} · ${subscriber.planName}`,
      href: `${subscriberHref(subscriber.id)}?tab=json`,
    });
    kinds.push("subscription");
  }
  if (invoice) {
    matches.push({
      label: "Invoice",
      detail: `${invoice.number} · ${invoice.status}`,
      href: `/dashboard/invoices/${encodeURIComponent(invoice.id)}?tab=json`,
    });
    kinds.push("invoice");
  }
  if (batch) {
    matches.push({
      label: "Payout batch",
      detail: `${batch.status} · ${batch.items.length} items`,
      href: `/dashboard/payouts/${encodeURIComponent(batch.id)}?tab=json`,
    });
    kinds.push("payout");
  }
  if (item) {
    matches.push({
      label: "Payout item",
      detail: `${item.status} · in batch ${item.batchId}`,
      // The batch page gives each item row its id as an anchor.
      href: `/dashboard/payouts/${encodeURIComponent(item.batchId)}#${encodeURIComponent(item.id)}`,
    });
    kinds.push("payout");
  }
  if (dispute) {
    matches.push({
      label: "Dispute",
      detail: `${dispute.status} · on order ${dispute.orderId}`,
      // What a Disputes row opens: the disputed payment.
      href: `/dashboard/payments/${encodeURIComponent(dispute.orderId)}`,
    });
    kinds.push("dispute");
  }
  if (delivery) {
    matches.push({
      label: "Webhook delivery",
      detail: delivery.type,
      href: webhookEventHref(delivery.id),
    });
  }
  return { matches, kinds };
}

/** Resolve one pasted id. */
export async function inspectId(id: string): Promise<InspectResult> {
  if (!isInspectableId(id)) return { kind: "refused" };

  const [stored, logKinds] = await Promise.all([
    storeMatches(id),
    resourceKindsForId(id),
  ]);
  // The kinds only the request log knows the id as: a capture of a payment
  // that was never synced, an authorization, a refund.
  const logged = logKinds
    .filter((kind) => !stored.kinds.includes(kind))
    .map((kind): InspectMatch => ({
      label: `${RESOURCE_KIND_LABELS[kind]} in recorded calls`,
      detail: "No stored record; the calls that named it as this kind",
      href: apiLogFilterHref({ resource: id, kind }),
    }));
  const matches = [...stored.matches, ...logged];
  if (matches.length > 0) return { kind: "found", matches };

  const page = await getApiLogPage(
    { q: id },
    { limit: MENTIONS_SHOWN, offset: 0 },
  );
  return { kind: "none", mentions: page.logs, mentionTotal: page.total };
}
