/**
 * The buyer-approval return classifier.
 *
 * Since #66 PayPal Emulator hands PayPal its own `/approve` route as the
 * return_url/cancel_url. Offline that lands back on the emulator flow, whose
 * ids are deterministic (lib/emulator/wire.ts). In sandbox a REAL PayPal
 * buyer is redirected here after approving on paypal.com, and the query shape
 * PayPal appends is how we tell the two apart. Only the parameters the
 * classifier reads are drawn here:
 *
 *   subscription approved  →  ?subscription_id=I-…
 *   subscription cancelled →  ?cancelled=1&subscription_id=I-…
 *   order approved         →  ?token=<order id>&PayerID=…
 *   order cancelled        →  ?cancelled=1&token=<order id>
 *
 * A subscription return carries `ba_token` and `token` beside
 * `subscription_id`, which this module does not read. The full subscription
 * query, and what of it is measured, is stated once, in
 * lib/approval-redirect.ts.
 *
 * This module is pure (no I/O, no PayPal call): it maps the query alone to a
 * decision the page then acts on. In sandbox mode `subscription_id` is a
 * signal only real PayPal sends: the offline emulator sends the same query
 * (lib/approval-redirect.ts), but app/approve/page.tsx never classifies an
 * offline visit. An order is a real return when `token` names something
 * the emulator did not mint. Anything else is left to the emulator path.
 */

import { isEmulatorApprovalId } from "@/lib/emulator/wire";

/** The subset of /approve query params the classifier reads. */
export interface ApprovalReturnParams {
  /** Orders: the order id. Subscriptions: PayPal's opaque token (not the id). */
  token?: string;
  /** Subscriptions: the subscription id (in sandbox, only real PayPal's). */
  subscription_id?: string;
  /** Subscriptions: the billing-agreement token (real PayPal). */
  ba_token?: string;
  /** Orders: the payer id, present on approval and absent on cancel. */
  PayerID?: string;
  /** "1" when PayPal Emulator's own cancel_url was the landing (either resource). */
  cancelled?: string;
}

export type ApprovalReturn =
  | { kind: "real-subscription"; id: string; cancelled: boolean }
  | { kind: "real-order"; id: string; cancelled: boolean }
  /** A cancel landing with no resource id PayPal could be pinned to. */
  | { kind: "real-cancelled" }
  /** Not a real return — the emulator/offline flow owns it. */
  | { kind: "emulator" };

/**
 * Classify a /approve visit from its query alone. See the module comment for
 * the shapes; the emulator-id guard keeps a deterministic emulator id (a
 * pasted offline link, a journey subscription) on the emulator path even when
 * it arrives with real-looking params.
 */
export function classifyApprovalReturn(
  params: ApprovalReturnParams,
): ApprovalReturn {
  const cancelled = params.cancelled === "1";

  // In sandbox a subscription is only ever returned via subscription_id, and
  // only by real PayPal (an offline visit is never classified), so its
  // presence marks a real return outright.
  const subId = params.subscription_id;
  if (subId && !isEmulatorApprovalId(subId)) {
    return { kind: "real-subscription", id: subId, cancelled };
  }

  // An order returns via token; PayerID rides an approval, cancelled=1 a
  // cancel. Either way the id must be one the emulator did not mint.
  const token = params.token;
  if (token && !isEmulatorApprovalId(token) && (params.PayerID || cancelled)) {
    return { kind: "real-order", id: token, cancelled };
  }

  // A cancel landing PayPal stripped of its ids still deserves the cancelled
  // card rather than the "offline disabled" message.
  if (cancelled) return { kind: "real-cancelled" };

  return { kind: "emulator" };
}
