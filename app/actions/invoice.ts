"use server";

/**
 * Invoice lifecycle Server Actions — send a draft, record a payment, cancel a
 * sent invoice, straight from the Invoices page.
 *
 * Offline-only, and honestly so: invoices only exist in `offline.db` (PayPal Emulator's
 * sync does not mirror PayPal's Invoicing API), so an action here has nothing
 * to act on in any other mode. Enforced once for all three actions, in
 * `run()` through `requireOffline`, because hiding a button is not
 * enforcement. The refusal sentence is `INVOICE_OFFLINE_ONLY` in
 * `lib/mode-copy.ts`, shared with the MCP `create_invoice` tool, which drives
 * the emulator's handler without a Server Action in between and so asks the
 * same question itself (#668).
 *
 * Each action drives the emulator's own handler rather than re-implementing
 * the transition, so the button and a developer's own POST to /api/mock reach
 * the identical state machine and fire the identical webhook.
 *
 * Offline-only gates the mode, not the caller, so every action also goes
 * through `assertLocalRequest`: a tunnelled or cross-origin caller must not
 * rewrite the developer's local invoices either (#525).
 */

import {
  type ActionResult,
  assertLocalRequest,
  fail,
  failThrown,
  refreshDashboard,
  refuseInSnapshot,
  requireOffline,
} from "@/app/actions/result";
import { recordedEmulatorCall } from "@/lib/api-log-record";
import {
  handleCancelInvoice,
  handleRecordInvoicePayment,
  handleSendInvoice,
} from "@/lib/emulator/handlers/invoicing";
import { getInvoiceById } from "@/lib/invoice-store";
import { isPayPalId, parseMoney } from "@/lib/action-input";
import { roundMinorUnits } from "@/lib/money";
import { WEBHOOK_EVENTS } from "@/types";
import type { Invoice } from "@/types";
import type { EmulatorResponse, Json } from "@/lib/emulator/wire";
import { errorBodyMessage } from "@/lib/paypal-errors";
import { INVOICE_OFFLINE_ONLY } from "@/lib/mode-copy";

export type InvoiceActionResult = ActionResult<{
  /** The webhook this action fired, so the toast can name it. */
  firedEvent?: string;
  href?: string;
  hrefLabel?: string;
}>;

/** Names the surface in `assertLocalRequest`'s refusal. */
const SURFACE = "invoice action";

const NOT_AN_ID =
  "That is not an invoice id: ids are letters, digits, hyphens and " +
  "underscores. Open the invoice from the Invoices table and try again.";

/** The invoice's own page, as the toast link. */
function invoiceLink(id: string): { href: string; hrefLabel: string } {
  return {
    href: `/dashboard/invoices/${encodeURIComponent(id)}`,
    hrefLabel: "View invoice",
  };
}

/**
 * What the reader is told when the emulator answered and said no without
 * saying why: an error body carrying neither `details[0].description` nor
 * `message`. The refusal a developer actually meets is normally one the
 * handler already phrased (422 INVOICE_NOT_SENDABLE, 404
 * RESOURCE_NOT_FOUND, a 400 detail), which `errorBodyMessage` quotes ahead
 * of this. Worded as a refusal rather than as a failed attempt because the
 * call was answered (#426).
 */
const EMULATOR_REFUSED =
  "The local emulator refused that invoice action and gave no reason. " +
  "Reload the page to see the invoice's status, then try again.";

async function run(
  id: string,
  firedEvent: string | undefined,
  call: () => Promise<EmulatorResponse>,
  /**
   * A refusal decided AFTER the mode gate and the id check, for the one
   * action whose argument needs the stored invoice to judge — the payment
   * amount against the balance still due. Returns the message, or null to go
   * ahead.
   */
  refusal?: () => Promise<string | null>,
): Promise<InvoiceActionResult> {
  const offlineOnly = await requireOffline(INVOICE_OFFLINE_ONLY);
  if (offlineOnly) return offlineOnly;
  // No path is built here — the handler is called in-process — but the id is
  // echoed into the toast link and into PayPal's own not-found wording, and
  // every lookup past this point assumes it is an id.
  if (!isPayPalId(id)) return fail(NOT_AN_ID);
  const refused = await refusal?.();
  if (refused != null) return fail(refused);
  try {
    const response = await call();
    if (response.status >= 400) {
      return fail(errorBodyMessage(response.body, EMULATOR_REFUSED));
    }
    refreshDashboard();
    return {
      success: true,
      ...(firedEvent ? { firedEvent } : {}),
      ...invoiceLink(id),
    };
  } catch (err) {
    // One phrase for all three actions on purpose: they are the Invoices
    // page's buttons, and that page's own client fallback names the same
    // subject (components/dashboard/invoice-actions.tsx).
    return failThrown("update that invoice", err);
  }
}

/**
 * One Invoicing v2 write on the emulator, recorded as the POST it stands in
 * for (#1239): the handler is called in-process, so this is where the write
 * passes through.
 */
function invoiceCall(
  id: string,
  action: string,
  handler: () => Promise<EmulatorResponse>,
  body?: Json,
): Promise<EmulatorResponse> {
  return recordedEmulatorCall(
    {
      method: "POST",
      path: `/v2/invoicing/invoices/${encodeURIComponent(id)}/${action}`,
      ...(body === undefined ? {} : { body }),
    },
    handler,
  );
}

/**
 * Send a draft invoice. No `firedEvent`: PayPal's Invoicing event list has no
 * "sent" event — the recipient is emailed, which is not a webhook.
 */
export async function sendInvoiceAction(
  id: string,
): Promise<InvoiceActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Sending an invoice");
  if (frozen) return frozen;
  return run(id, undefined, () =>
    invoiceCall(id, "send", () => handleSendInvoice(id)),
  );
}

/**
 * A read of the invoice an action is acting on, answered once however many of
 * that action's decisions ask for it.
 */
type InvoiceReader = () => Promise<Invoice | null>;

function invoiceOnce(id: string): InvoiceReader {
  let pending: Promise<Invoice | null> | null = null;
  return () => (pending ??= getInvoiceById(id));
}

/**
 * The `payment_detail` body for a payment of `value`, or for the whole
 * remaining balance when there is no `value`.
 *
 * An amount travels with the invoice's own currency. PayPal's `money`
 * requires `currency_code` beside `value`: the vendored slice says so
 * (lib/emulator/openapi/specs/invoicing_v2.json, `money.required`), and
 * sandbox refuses the same money object on Orders v2, which shares that
 * component (#258). The invoicing endpoint itself is unmeasured — the
 * contract app's token carries no invoicing scope, so every Invoicing v2
 * call answers 403 before schema validation, which is #416. The row being
 * paid is the only truthful source for a currency, so a literal would be
 * wrong the first time a developer opens an invoice that is not in dollars.
 *
 * No invoice to read a currency from means no amount is sent: the handler
 * answers a missing invoice with PayPal's own 404, which is what that call
 * earns either way.
 */
async function paymentDetail(
  readInvoice: InvoiceReader,
  value: string | undefined,
): Promise<Json> {
  const detail: Json = { type: "EXTERNAL", method: "BANK_TRANSFER" };
  if (value === undefined) return detail;
  const invoice = await readInvoice();
  return invoice
    ? { ...detail, amount: { currency_code: invoice.currency, value } }
    : detail;
}

/**
 * Record a payment against a sent invoice. `amount` omitted marks the whole
 * remaining balance paid, exactly as the API does.
 */
export async function recordInvoicePaymentAction(
  id: string,
  amount?: number,
): Promise<InvoiceActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Recording an invoice payment");
  if (frozen) return frozen;
  // Parsed here, not `toFixed(2)`-ed into the body: an unchecked NaN reached
  // the handler as the string "NaN", which is a 400 phrased as a schema
  // violation rather than an answer the developer can act on.
  const value =
    amount === undefined || amount === null ? undefined : parseMoney(amount);
  if (value === null) {
    return fail(
      "Enter a payment amount greater than zero with at most two decimal places.",
    );
  }
  // An amount needs the invoice twice over — its currency for the money
  // object, its balance for the refusal below — and reading it twice would
  // let the two halves of one decision disagree. Nothing reads it when no
  // amount was named.
  const readInvoice = invoiceOnce(id);
  return run(
    id,
    WEBHOOK_EVENTS.INVOICE_PAID,
    async () => {
      const detail = await paymentDetail(readInvoice, value);
      return invoiceCall(
        id,
        "payments",
        () => handleRecordInvoicePayment(id, detail),
        detail,
      );
    },
    value === undefined ? undefined : () => overDue(readInvoice, id, value),
  );
}

/**
 * Why a payment of `value` cannot be recorded against invoice `id`, or null.
 *
 * An absent invoice is deliberately not this check's business: the handler
 * answers that with PayPal's own 404, and duplicating it here would decide
 * the same thing twice in two wordings.
 */
async function overDue(
  readInvoice: InvoiceReader,
  id: string,
  value: string,
): Promise<string | null> {
  const invoice = await readInvoice();
  if (!invoice) return null;
  const due = roundMinorUnits(invoice.amount - invoice.paidAmount);
  return Number(value) > due
    ? `A payment of ${value} exceeds the ${due.toFixed(2)} ${invoice.currency} still due on invoice ${id}.`
    : null;
}

/** Cancel a sent invoice. */
export async function cancelInvoiceAction(
  id: string,
): Promise<InvoiceActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Canceling an invoice");
  if (frozen) return frozen;
  return run(id, WEBHOOK_EVENTS.INVOICE_CANCELLED, () =>
    invoiceCall(id, "cancel", () => handleCancelInvoice(id)),
  );
}
