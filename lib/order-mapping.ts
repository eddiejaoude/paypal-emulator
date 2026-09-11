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

/**
 * A payer's display name from PayPal's name object, or undefined.
 *
 * Each part is read only when it is a string: the wire types say so, but a
 * proxied body is not validated before it reaches here, and a `given_name`
 * of 42 would otherwise be joined into the name the Customers page groups
 * people under.
 */
export function payerName(name?: {
  given_name?: string;
  surname?: string;
}): string | undefined {
  const full = [name?.given_name, name?.surname]
    .filter((part) => typeof part === "string")
    .join(" ")
    .trim();
  return full || undefined;
}

/**
 * Map an Orders v2 order — fetched, created, captured or authorized — into
 * Studio's Order row, or null when the answer reports no usable money.
 *
 * A missing amount is a refusal to guess a currency, not a failure. Money
 * never travels without its ISO 4217 code, so an order that reports neither
 * is not written as 0.00 USD and must not be given a fallback here later: a
 * row nobody can reconcile is worse than no row, and the answer that does
 * carry the figure is the one worth storing. A figure that arrives as
 * something other than text is the same refusal for the same reason.
 */
export function orderFromDetail(detail: OrderWireResponse): Order | null {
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
  // Both halves of the money must be text, not merely present. The interface
  // says string, but a proxied body reaches this module unvalidated, and JSON
  // carries `{"currency_code": 840}` just as happily as "USD". Stored, that
  // number is a `RangeError: Invalid currency code` out of Intl.NumberFormat
  // on every page that lists the row, so the refusal belongs here, where
  // nothing is invented, rather than in each formatter downstream.
  if (
    typeof amount?.value !== "string" ||
    typeof amount.currency_code !== "string"
  ) {
    return null;
  }
  const value = Number.parseFloat(amount.value);
  if (!Number.isFinite(value)) return null;
  const email = detail.payer?.email_address;
  return {
    kind: "order",
    id: detail.id,
    status: orderStatusFromWire(detail.status),
    amount: value,
    currency: amount.currency_code,
    customer: typeof email === "string" ? email : "",
    customerName: payerName(detail.payer?.name),
    createdAt:
      typeof detail.create_time === "string" ? detail.create_time : nowIso(),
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
 * not an Orders v2 order, or is one that reports no money.
 *
 * For the recording proxy, whose copy of the body is a log string: it may be
 * truncated, it may be a PayPal error object, it may be a placeholder for
 * bytes that were never text. Every one of those is a null, never a throw,
 * because the proxy's job is to forward the developer's request and observing
 * it must not be able to break that.
 *
 * A minimal create deliberately writes nothing, and that is not an oversight
 * to be "fixed" later. `POST /v2/checkout/orders` defaults to
 * `Prefer: return=minimal`, whose answer is an id, a status and links: no
 * purchase_units, so no amount and no currency
 * (https://developer.paypal.com/docs/api/orders/v2/#orders_create). The money
 * is in the developer's REQUEST, which this module does not read, because
 * what PayPal sent is what gets stored. Filling the gap would mean a row of
 * 0.00 in a currency nobody reported. The capture and authorize answers do
 * carry the amount, under payments.captures[0] / payments.authorizations[0],
 * so the order lands then instead — later, and true.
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
