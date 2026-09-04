/**
 * A subscription's payment history, read back out of the events that made it.
 *
 * Successful subscription billing arrives as PAYMENT.SALE.COMPLETED and money
 * going back out as PAYMENT.SALE.REFUNDED / PAYMENT.SALE.REVERSED (v1 refunds
 * naming the sale they reversed). Every one of those deliveries is recorded in
 * Studio's event feed, so the feed IS the sales ledger: what
 * `GET /v1/billing/subscriptions/{id}/transactions` lists, what a refund of
 * "the last payment" acts on, and what the next sale's id counts from all come
 * from the same rows the developer's handler received.
 *
 * A separate sales table could only drift from that stream. Deduplicated by
 * sale id, because a resend re-delivers an event rather than creating a new
 * payment.
 */

import "server-only";

import { getSubscriptionSaleDeliveries } from "@/lib/webhook-store";
import { parseJson } from "@/lib/row-parse";
import { asObject } from "@/lib/emulator/wire";
import { WEBHOOK_EVENTS } from "@/types";

/** One subscription payment, and what has since been taken back off it. */
export interface RecordedSale {
  /** The sale's id — `sale_id` in every refund of it. */
  saleId: string;
  amount: number;
  currency: string;
  /** When the sale was billed (the sale's own create_time). */
  time: string;
  /** Everything refunded or reversed from this sale so far. */
  refunded: number;
}

/**
 * Every payment recorded for a subscription, oldest first, each carrying the
 * running total refunded from it.
 */
export async function recordedSales(
  subscriptionId: string,
): Promise<RecordedSale[]> {
  const deliveries = await getSubscriptionSaleDeliveries(subscriptionId);
  // Keyed by sale id so a redelivery of one sale is one payment, not two.
  const sales = new Map<string, RecordedSale>();
  const refunds = new Map<string, number>();

  for (const delivery of deliveries) {
    const envelope = parseJson<Record<string, unknown>>(delivery.rawBody, {});
    const resource = asObject(envelope.resource);
    // v1 money is `{ total, currency }`, both strings.
    const money = asObject(resource.amount);
    const total = Number(money.total);
    const amount = Number.isFinite(total) ? total : 0;

    if (delivery.type === WEBHOOK_EVENTS.SALE_COMPLETED) {
      const saleId = typeof resource.id === "string" ? resource.id : "";
      if (!saleId || sales.has(saleId)) continue;
      sales.set(saleId, {
        saleId,
        amount,
        currency: typeof money.currency === "string" ? money.currency : "USD",
        time:
          typeof resource.create_time === "string"
            ? resource.create_time
            : delivery.receivedAt,
        refunded: 0,
      });
      continue;
    }

    // A refund or a reversal: the only thing it names is the sale, so that is
    // what it is credited against.
    const saleId =
      typeof resource.sale_id === "string" ? resource.sale_id : null;
    if (!saleId) continue;
    // The refund id carries the running total, so a redelivery of the same
    // refund must not be added twice: take the largest total seen per sale
    // rather than summing every delivery.
    refunds.set(saleId, Math.max(refunds.get(saleId) ?? 0, amount));
  }

  return [...sales.values()].map((sale) => ({
    ...sale,
    refunded: Math.min(sale.amount, refunds.get(sale.saleId) ?? 0),
  }));
}

/**
 * Which cycle the subscription's NEXT payment pays for — one past the sales
 * already recorded, so each renewal mints its own sale id (see saleIdFor).
 */
export async function nextSaleSequence(
  subscriptionId: string,
): Promise<number> {
  return (await recordedSales(subscriptionId)).length + 1;
}

/** The most recent payment recorded for a subscription, or null. */
export async function lastRecordedSale(
  subscriptionId: string,
): Promise<RecordedSale | null> {
  const sales = await recordedSales(subscriptionId);
  return sales.length > 0 ? sales[sales.length - 1] : null;
}
