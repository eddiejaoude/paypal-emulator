/**
 * Orders v2 response → Studio payment row. The one mapper for every Orders v2
 * answer Studio ever sees, whichever way it saw it.
 *
 * Three callers, three ways of meeting the same resource: the buyer-approval
 * return fetches an order by id (lib/approval-sync.ts), the recording proxy
 * watches one pass through on its way back to the developer's app
 * (app/api/paypal/[...path]/route.ts), and the emulator writes its own rows
 * without going near here. Mapping lives in a module of its own so the first
 * two cannot drift apart, and so it stays testable without a network or a
 * database: nothing here reads the environment or writes anything.
 *
 * Nothing is invented. An intent PayPal did not report is not guessed from the
 * endpoint that was called, and a missing payer email stays empty rather than
 * becoming a placeholder that the Customers page would then group people
 * under. What PayPal sent is what gets stored.
 */

import type { Order, PaymentStatus } from "@/types";
import { nowIso } from "@/lib/now";

/** An Orders v2 money object: `{ "value": "10.00", "currency_code": "USD" }`. */
interface WireAmount {
  value?: string;
  currency_code?: string;
}

/**
 * The fields Studio maps out of an Orders v2 order, typed only that far.
 *
 * Deliberately wider than `PayPalOrderDetail` in lib/paypal-api.ts (which a
 * GET by id returns, and which is assignable to this): a create, capture or
 * authorize response is an order too, and it reports the money one level
 * deeper, under the payment it just created. Every field is optional beyond
 * the two that identify the resource, because a proxied body reaches this
 * module unvalidated.
 */
export interface OrderWireResponse {
  id: string;
  status: string;
  intent?: string;
  purchase_units?: Array<{
    amount?: WireAmount;
    payments?: {
      captures?: Array<{ amount?: WireAmount }>;
      authorizations?: Array<{ amount?: WireAmount }>;
    };
  }>;
  payer?: {
    email_address?: string;
    name?: { given_name?: string; surname?: string };
  };
  create_time?: string;
}

/**
 * Map an Orders v2 wire status to the row status Studio stores. CREATED is a
 * created-but-unapproved order, which Studio's payments model calls PENDING
 * (its own label, matching the emulator's writer); APPROVED / COMPLETED /
 * VOIDED are already PaymentStatus values.
 */
export function orderStatusFromWire(status: string): PaymentStatus {
  switch (status) {
    case "APPROVED":
      return "APPROVED";
    case "COMPLETED":
      return "COMPLETED";
    case "VOIDED":
      return "VOIDED";
    default:
      return "PENDING";
  }
}

/** A payer's display name from PayPal's name object, or undefined. */
export function payerName(name?: {
  given_name?: string;
  surname?: string;
}): string | undefined {
  const full = [name?.given_name, name?.surname]
    .filter(Boolean)
    .join(" ")
    .trim();
  return full || undefined;
}

/** Map an Orders v2 order — fetched, created, captured or authorized — into Studio's Order row. */
export function orderFromDetail(detail: OrderWireResponse): Order {
  // The order's money, wherever this response happens to carry it. A GET by
  // id reports purchase_units[0].amount. A capture or authorize response
  // reports the purchase unit it acted on, and the amount that moved sits
  // under payments.captures[0] / payments.authorizations[0] instead — so a
  // row mapped from one of those would otherwise store 0.
  const unit = detail.purchase_units?.[0];
  const amount =
    unit?.amount ??
    unit?.payments?.captures?.[0]?.amount ??
    unit?.payments?.authorizations?.[0]?.amount;
  return {
    kind: "order",
    id: detail.id,
    status: orderStatusFromWire(detail.status),
    amount: parseFloat(amount?.value ?? "0") || 0,
    currency: amount?.currency_code ?? "USD",
    customer: detail.payer?.email_address ?? "",
    customerName: payerName(detail.payer?.name),
    createdAt: detail.create_time ?? nowIso(),
    intent: detail.intent === "AUTHORIZE" ? "AUTHORIZE" : "CAPTURE",
  };
}

/**
 * Whether a parsed body is an Orders v2 order at all.
 *
 * The identifying pair only: an id to key the row on and a status to map. The
 * rest is read through optional chaining, so a `purchase_units` that is a
 * string rather than an array costs an amount, not an exception.
 */
function isOrderWireResponse(value: unknown): value is OrderWireResponse {
  if (typeof value !== "object" || value === null) return false;
  const { id, status } = value as { id?: unknown; status?: unknown };
  return (
    typeof id === "string" &&
    id.length > 0 &&
    typeof status === "string" &&
    status.length > 0
  );
}

/**
 * Map a response BODY, as text, into an Order row — or null when the text is
 * not an Orders v2 order.
 *
 * For the recording proxy, whose copy of the body is a log string: it may be
 * truncated, it may be a PayPal error object, it may be a placeholder for
 * bytes that were never text. Every one of those is a null, never a throw,
 * because the proxy's job is to forward the developer's request and observing
 * it must not be able to break that.
 */
export function orderFromResponseBody(body: string): Order | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  return isOrderWireResponse(parsed) ? orderFromDetail(parsed) : null;
}
