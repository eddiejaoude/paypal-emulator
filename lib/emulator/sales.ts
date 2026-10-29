/**
 * A subscription's payment history, read back out of the events that made it.
 *
 * Successful subscription billing arrives as PAYMENT.SALE.COMPLETED and money
 * going back out as PAYMENT.SALE.REFUNDED / PAYMENT.SALE.REVERSED (v1 refunds
 * naming the sale they reversed). Every one of those deliveries is recorded in
 * PayPal Emulator's event feed, so the feed IS the sales ledger: what
 * `GET /v1/billing/subscriptions/{id}/transactions` lists, what a refund of
 * "the last payment" acts on, and what the next sale's id counts from all come
 * from the same rows the developer's handler received.
 *
 * A separate sales table could only drift from that stream. Deduplicated by
 * sale id, because a resend re-delivers an event rather than creating a new
 * payment.
 */

import "server-only";

import { isOffline } from "@/lib/env";
import {
  getSaleCompletedTimes,
  getSubscriptionSaleDeliveries,
} from "@/lib/webhook-store";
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
 * When a sale billed: its own `create_time`, or when it was delivered if the
 * body carries none. The one reading of a sale's date, shared by the ledger
 * and the batched reads below, so the transaction list, the Subscriptions
 * page's chip and the customer timeline name the same date.
 */
function saleTimeOf(createTime: unknown, receivedAt: string): string {
  return typeof createTime === "string" ? createTime : receivedAt;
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
        time: saleTimeOf(resource.create_time, delivery.receivedAt),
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
  return sales[sales.length - 1] ?? null;
}

/**
 * Every sale recorded for any of `subscriptionIds`, keyed by sale id, read
 * by the ledger's own rule: a body with no sale id is no payment, and a
 * redelivery is the same payment, dated by its FIRST delivery (rows arrive
 * oldest first), exactly as {@link recordedSales} keeps it. So the chip and
 * the timeline cannot name a date `GET …/transactions` does not list.
 */
async function ledgerSaleTimes(
  subscriptionIds: readonly string[],
): Promise<Map<string, { subscriptionId: string; time: string }>> {
  const sales = new Map<string, { subscriptionId: string; time: string }>();
  for (const row of await getSaleCompletedTimes(subscriptionIds)) {
    if (!row.saleId || sales.has(row.saleId)) continue;
    sales.set(row.saleId, {
      subscriptionId: row.subscriptionId,
      time: saleTimeOf(row.createTime, row.receivedAt),
    });
  }
  return sales;
}

/**
 * When each sale recorded for any of `subscriptionIds` billed, keyed by sale
 * id: one query for all of them (the customer timeline's "Billed" date).
 */
export async function recordedSaleTimes(
  subscriptionIds: readonly string[],
): Promise<Map<string, string>> {
  const times = new Map<string, string>();
  for (const [saleId, sale] of await ledgerSaleTimes(subscriptionIds)) {
    times.set(saleId, sale.time);
  }
  return times;
}

/**
 * The subscriptions among `subscriptionIds` whose billing has been simulated
 * past `today` (yyyy-mm-dd, UTC), each with the date its latest recorded
 * sale is dated. Real time never bills ahead of itself, so a sale dated
 * after today can only be an advance; one dated today or earlier is not
 * reported. Read for a whole page in one query.
 *
 * Offline only. Advance to date… is an emulator simulation, and against real
 * PayPal a sale's date is PayPal's own, so nothing there has been simulated
 * and the map is empty without reading anything.
 */
export async function simulatedBillingDays(
  subscriptionIds: readonly string[],
  today: string,
): Promise<Map<string, string>> {
  const latest = new Map<string, string>();
  if (!(await isOffline())) return latest;
  for (const sale of (await ledgerSaleTimes(subscriptionIds)).values()) {
    const time = Date.parse(sale.time);
    if (Number.isNaN(time)) continue;
    const day = new Date(time).toISOString().slice(0, 10);
    const seen = latest.get(sale.subscriptionId);
    if (day > today && (seen === undefined || day > seen)) {
      latest.set(sale.subscriptionId, day);
    }
  }
  return latest;
}
