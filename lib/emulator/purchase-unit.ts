import "server-only";

/**
 * Per-order purchase-unit detail — everything `PATCH /v2/checkout/orders/{id}`
 * can change that is not money.
 *
 * The order's amount and currency live in PayPal Emulator's payment row (they drive the
 * dashboard, the capture and the webhook resource, so they have to survive a
 * restart). The rest of the purchase unit — its description, custom_id,
 * invoice_id, soft_descriptor, payee, shipping and items, plus the amount's
 * `breakdown` — exists only to be echoed back on a read, so it is kept in
 * memory next to the approval context and for the same reason: a checkout
 * session matters for minutes, not restarts, and real PayPal's is just as
 * ephemeral. After a restart a re-read still reports the patched amount; the
 * breakdown and items are gone, which is a shape PayPal also emits (both are
 * optional on a purchase unit).
 *
 * https://developer.paypal.com/docs/api/orders/v2/#orders_patch
 */

import type { Json } from "@/lib/emulator/wire";

/**
 * The patchable purchase-unit fields, stored in the wire shape PayPal echoes
 * them back in — so a read is a lookup, not a re-derivation.
 */
export interface PurchaseUnitDetail {
  /** `amount.breakdown` — item_total, tax_total, shipping, handling, … */
  breakdown?: Json;
  items?: Json[];
  shipping?: Json;
  payee?: Json;
  description?: string;
  custom_id?: string;
  invoice_id?: string;
  /** Already truncated to the 22 characters PayPal reflects in a response. */
  soft_descriptor?: string;
}

/** PayPal truncates a soft descriptor to 22 characters in its response. */
export const SOFT_DESCRIPTOR_REFLECTED = 22;

const MAX_ENTRIES = 500;

const globalForUnits = globalThis as unknown as {
  __paypalEmulatorPurchaseUnits?: Map<string, PurchaseUnitDetail>;
};

function store(): Map<string, PurchaseUnitDetail> {
  return (globalForUnits.__paypalEmulatorPurchaseUnits ??= new Map());
}

/** The stored detail for an order, or an empty unit when it has none. */
export function getPurchaseUnit(orderId: string): PurchaseUnitDetail {
  return store().get(orderId) ?? {};
}

/**
 * Replace an order's stored detail. Fields set to `undefined` are dropped —
 * that is how a JSON Patch `remove` erases one.
 */
export function setPurchaseUnit(
  orderId: string,
  detail: PurchaseUnitDetail,
): void {
  const entries = Object.entries(detail).filter(
    ([, value]) => value !== undefined,
  );
  const map = store();
  if (entries.length === 0) {
    map.delete(orderId);
    return;
  }
  map.set(orderId, Object.fromEntries(entries) as PurchaseUnitDetail);
  while (map.size > MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}
