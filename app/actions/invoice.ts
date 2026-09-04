"use server";

/**
 * Invoice lifecycle Server Actions — send a draft, record a payment, cancel a
 * sent invoice, straight from the Invoices page.
 *
 * Offline-only, and honestly so: invoices only exist in `offline.db` (Studio's
 * sync does not mirror PayPal's Invoicing API), so an action here has nothing
 * to act on in any other mode. Enforced once, in `requireOffline`, because
 * hiding a button is not enforcement.
 *
 * Each action drives the emulator's own handler rather than re-implementing
 * the transition, so the button and a developer's own POST to /api/mock reach
 * the identical state machine and fire the identical webhook.
 */

import { isOffline } from "@/lib/env";
import {
  type ActionResult,
  fail,
  refreshDashboard,
} from "@/app/actions/result";
import {
  handleCancelInvoice,
  handleRecordInvoicePayment,
  handleSendInvoice,
} from "@/lib/emulator/handlers/invoicing";
import { getInvoiceById } from "@/lib/invoice-store";
import { isPayPalId, parseMoney } from "@/lib/action-input";
import { WEBHOOK_EVENTS } from "@/types";
import type { EmulatorResponse } from "@/lib/emulator/wire";

export type InvoiceActionResult = ActionResult<{
  /** The webhook this action fired, so the toast can name it. */
  firedEvent?: string;
  href?: string;
  hrefLabel?: string;
}>;

const OFFLINE_ONLY =
  "Invoice actions are offline-only — they drive Studio's emulator, whose " +
  "invoices exist only in the offline database. Manage real invoices from " +
  "your PayPal account.";

const NOT_AN_ID =
  "That is not an invoice id — ids are letters, digits, hyphens and " +
  "underscores. Open the invoice from the Invoices table and try again.";

/** The invoice's own page, as the toast link. */
function invoiceLink(id: string): { href: string; hrefLabel: string } {
  return {
    href: `/dashboard/invoices/${encodeURIComponent(id)}`,
    hrefLabel: "View invoice",
  };
}

/**
 * The message inside a PayPal-shaped error body, or a fallback. Every refusal
 * these actions can meet is one the handler already phrased (422
 * INVOICE_NOT_SENDABLE, 404 RESOURCE_NOT_FOUND, a 400 detail), so the toast
 * shows PayPal's own wording rather than a second, vaguer sentence.
 */
function errorMessage(response: EmulatorResponse, fallback: string): string {
  const body = (response.body ?? {}) as {
    message?: string;
    details?: Array<{ description?: string }>;
  };
  return body.details?.[0]?.description ?? body.message ?? fallback;
}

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
  if (!(await isOffline())) return fail(OFFLINE_ONLY);
  // No path is built here — the handler is called in-process — but the id is
  // echoed into the toast link and into PayPal's own not-found wording, and
  // every lookup past this point assumes it is an id.
  if (!isPayPalId(id)) return fail(NOT_AN_ID);
  const refused = await refusal?.();
  if (refused != null) return fail(refused);
  try {
    const response = await call();
    if (response.status >= 400) {
      return fail(errorMessage(response, "Invoice action failed"));
    }
    refreshDashboard();
    return {
      success: true,
      ...(firedEvent ? { firedEvent } : {}),
      ...invoiceLink(id),
    };
  } catch (err) {
    return fail(err instanceof Error ? err.message : "Action failed");
  }
}

/**
 * Send a draft invoice. No `firedEvent`: PayPal's Invoicing event list has no
 * "sent" event — the recipient is emailed, which is not a webhook.
 */
export async function sendInvoiceAction(
  id: string,
): Promise<InvoiceActionResult> {
  return run(id, undefined, () => handleSendInvoice(id));
}

/**
 * Record a payment against a sent invoice. `amount` omitted marks the whole
 * remaining balance paid, exactly as the API does.
 */
export async function recordInvoicePaymentAction(
  id: string,
  amount?: number,
): Promise<InvoiceActionResult> {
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
  return run(
    id,
    WEBHOOK_EVENTS.INVOICE_PAID,
    () =>
      handleRecordInvoicePayment(id, {
        type: "EXTERNAL",
        method: "BANK_TRANSFER",
        ...(value === undefined ? {} : { amount: { value } }),
      }),
    value === undefined ? undefined : () => overDue(id, value),
  );
}

/**
 * Why a payment of `value` cannot be recorded against invoice `id`, or null.
 *
 * An absent invoice is deliberately not this check's business: the handler
 * answers that with PayPal's own 404, and duplicating it here would decide
 * the same thing twice in two wordings.
 */
async function overDue(id: string, value: string): Promise<string | null> {
  const invoice = await getInvoiceById(id);
  if (!invoice) return null;
  const due = Math.round((invoice.amount - invoice.paidAmount) * 100) / 100;
  return Number(value) > due
    ? `A payment of ${value} exceeds the ${due.toFixed(2)} ${invoice.currency} still due on invoice ${id}.`
    : null;
}

/** Cancel a sent invoice. */
export async function cancelInvoiceAction(
  id: string,
): Promise<InvoiceActionResult> {
  return run(id, WEBHOOK_EVENTS.INVOICE_CANCELLED, () =>
    handleCancelInvoice(id),
  );
}
