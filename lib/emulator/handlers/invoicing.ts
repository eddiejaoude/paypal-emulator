/**
 * Invoicing v2 — the draft → send → paid lifecycle, plus cancel.
 * https://developer.paypal.com/docs/api/invoicing/v2/
 *
 * Invoicing is the API where the interesting states are reached by CALLS
 * rather than by a buyer: a draft that was never sent, a sent invoice waiting
 * on money, a partial payment, a cancellation. All of them are one request
 * away here, and each fires the INVOICING.INVOICE.* event PayPal fires, so a
 * handler that reconciles invoices can be built with no PayPal account.
 *
 * What is deliberately NOT modelled: templates, search-invoices, reminders,
 * refunds, and PayPal's SCHEDULED / MARKED_AS_* statuses. Nothing in the v2
 * API reaches those statuses (they are dashboard actions), and an emulator
 * that invented a transition into one would teach a lifecycle production does
 * not offer.
 */

import {
  getHighestInvoiceNumber,
  getInvoiceById,
  getInvoices,
  insertInvoice,
  recordInvoicePayment,
  setInvoiceStatus,
} from "@/lib/invoice-store";
import { fireWebhook } from "@/lib/emulator/events";
import { getMockPublicUrl } from "@/lib/env";
import {
  AMOUNT_VALUE,
  CURRENCY_CODE,
  matches,
  oneOf,
  required,
  requiredList,
  validate,
  type ValidationDetail,
} from "@/lib/emulator/validate";
import {
  asObject,
  buildInvoice,
  invoiceWireInput,
  notFound,
  nowIso,
  randomId,
  selfLink,
  unprocessable,
  type EmulatorResponse,
  type Json,
} from "@/lib/emulator/wire";
import { WEBHOOK_EVENTS } from "@/types";
import type { Invoice, InvoiceItem } from "@/types";

/**
 * The invoice number format Studio mints and increments: PayPal's own default
 * is "the auto-incremented number from the last number", and a fixed-width
 * prefix is what lets the store answer "the highest so far" with a plain MAX.
 */
const NUMBER_PREFIX = "INV-";
const NUMBER_DIGITS = 4;

/** The first number a fresh install hands out. */
const FIRST_INVOICE_NUMBER = `${NUMBER_PREFIX}0001`;

/** How long after the invoice date payment is due, when nothing says. */
const DEFAULT_DUE_DAYS = 30;

/** A date with no time — the form PayPal uses for every invoice date. */
function dateOnly(iso: string): string {
  return iso.slice(0, 10);
}

/**
 * The number after `previous`, or the first one when there is no previous (or
 * when it is not in Studio's own format — a developer who posts their own
 * number keeps it, and the counter simply restarts from a number nothing has
 * used).
 */
export function nextInvoiceNumber(previous: string | null): string {
  const digits = previous?.startsWith(NUMBER_PREFIX)
    ? Number(previous.slice(NUMBER_PREFIX.length))
    : NaN;
  if (!Number.isFinite(digits)) return FIRST_INVOICE_NUMBER;
  return `${NUMBER_PREFIX}${String(digits + 1).padStart(NUMBER_DIGITS, "0")}`;
}

/** The `resource` every INVOICING.INVOICE.* event carries. */
function invoiceResource(invoice: Invoice) {
  return {
    id: invoice.id,
    type: "invoice" as const,
    amount: invoice.amount,
    currency: invoice.currency,
    customer: invoice.recipient,
    invoice,
  };
}

// ─── Validation ──────────────────────────────────────────────────────────────

/** The rules PayPal applies to one `items[]` entry. */
function itemDetails(
  raw: unknown,
  index: number,
): Array<ValidationDetail | null> {
  const item = asObject(raw);
  const at = `/items/${index}`;
  const unitAmount = asObject(item.unit_amount);
  return [
    required(`${at}/name`, item.name, "Every invoice item needs a name."),
    required(
      `${at}/quantity`,
      item.quantity,
      "Every invoice item needs a quantity.",
    ),
    required(
      `${at}/unit_amount/value`,
      unitAmount.value,
      "Every invoice item needs a unit amount.",
    ),
    matches(
      `${at}/unit_amount/value`,
      unitAmount.value,
      AMOUNT_VALUE,
      'The value must be a numeric string with at most two decimal places, e.g. "25.00".',
    ),
  ];
}

/**
 * The whole create/update contract in one place: both endpoints take the same
 * invoice body, so a PUT that would be refused by production is refused here
 * for the same reasons.
 */
function invoiceBodyDetails(body: Json): Array<ValidationDetail | null> {
  const detail = asObject(body.detail);
  const recipients = Array.isArray(body.primary_recipients)
    ? body.primary_recipients
    : [];
  const items = Array.isArray(body.items) ? body.items : [];
  const firstRecipient = asObject(asObject(recipients[0]).billing_info);

  return [
    required(
      "/detail/currency_code",
      detail.currency_code,
      "The three-character ISO-4217 currency code is required.",
    ),
    matches(
      "/detail/currency_code",
      detail.currency_code,
      CURRENCY_CODE,
      'The currency code must be three upper-case letters, e.g. "USD".',
    ),
    requiredList(
      "/items",
      body.items,
      "An invoice must carry at least one item.",
    ),
    requiredList(
      "/primary_recipients",
      body.primary_recipients,
      "An invoice must name at least one primary recipient.",
    ),
    required(
      "/primary_recipients/0/billing_info/email_address",
      firstRecipient.email_address,
      "The recipient's email address is required — it is who the invoice is billed to.",
    ),
    ...items.flatMap(itemDetails),
  ];
}

/** Read the items out of a validated body, with their money as numbers. */
function itemsFrom(body: Json): InvoiceItem[] {
  const raw = Array.isArray(body.items) ? body.items : [];
  return raw.map((entry) => {
    const item = asObject(entry);
    const unitAmount = asObject(item.unit_amount);
    return {
      name: String(item.name),
      quantity: Math.max(Math.trunc(Number(item.quantity)) || 0, 0),
      unitAmount: Number(unitAmount.value) || 0,
    };
  });
}

/** The invoice total: the sum of quantity × unit amount, to the cent. */
function itemTotal(items: InvoiceItem[]): number {
  const total = items.reduce(
    (sum, item) => sum + item.quantity * item.unitAmount,
    0,
  );
  return Math.round(total * 100) / 100;
}

// ─── Endpoints ───────────────────────────────────────────────────────────────

/**
 * The next invoice number, so an integration does not have to keep its own
 * counter. 200 with `{ invoice_number }`.
 * https://developer.paypal.com/docs/api/invoicing/v2/#invoices_generate-next-invoice-number
 */
export async function handleGenerateInvoiceNumber(): Promise<EmulatorResponse> {
  return {
    status: 200,
    body: {
      invoice_number: nextInvoiceNumber(await getHighestInvoiceNumber()),
    },
  };
}

/**
 * Create a DRAFT invoice. 201 with the invoice, and INVOICING.INVOICE.CREATED
 * ("An invoice is created" — PayPal's own trigger wording).
 * https://developer.paypal.com/docs/api/invoicing/v2/#invoices_create
 *
 * A draft is not sent: nothing is billed to anybody until `send`, which is
 * the distinction an integration has to get right and the reason the emulator
 * refuses to collapse the two.
 */
export async function handleCreateInvoice(
  body: Json,
): Promise<EmulatorResponse> {
  const invalid = validate(invoiceBodyDetails(body));
  if (invalid) return invalid;

  const detail = asObject(body.detail);
  const billing = asObject(
    asObject((body.primary_recipients as unknown[])[0]).billing_info,
  );
  const items = itemsFrom(body);
  const now = nowIso();
  const invoiceDate =
    typeof detail.invoice_date === "string" && detail.invoice_date.trim()
      ? dateOnly(detail.invoice_date)
      : dateOnly(now);
  const term = asObject(detail.payment_term);
  const dueDate =
    typeof term.due_date === "string" && term.due_date.trim()
      ? dateOnly(term.due_date)
      : dateOnly(
          new Date(
            Date.parse(`${invoiceDate}T00:00:00.000Z`) +
              DEFAULT_DUE_DAYS * 86_400_000,
          ).toISOString(),
        );
  const number =
    typeof detail.invoice_number === "string" && detail.invoice_number.trim()
      ? detail.invoice_number.trim()
      : nextInvoiceNumber(await getHighestInvoiceNumber());
  const name = asObject(billing.name);
  const fullName =
    typeof name.full_name === "string" && name.full_name.trim()
      ? name.full_name.trim()
      : [name.given_name, name.surname].filter(Boolean).join(" ").trim();

  const invoice: Invoice = {
    // PayPal's own id shape: INV2- plus four dash-separated quads.
    id: `INV2-${randomId(4)}-${randomId(4)}-${randomId(4)}-${randomId(4)}`,
    number,
    status: "DRAFT",
    currency: String(detail.currency_code),
    recipient: String(billing.email_address),
    ...(fullName ? { recipientName: fullName } : {}),
    items,
    amount: itemTotal(items),
    paidAmount: 0,
    payments: [],
    ...(typeof detail.note === "string" && detail.note.trim()
      ? { note: detail.note.trim() }
      : {}),
    invoiceDate,
    dueDate,
    createdAt: now,
    updatedAt: now,
  };
  await insertInvoice(invoice);

  fireWebhook(WEBHOOK_EVENTS.INVOICE_CREATED, invoiceResource(invoice));

  return { status: 201, body: buildInvoice(invoiceWireInput(invoice)) };
}

/** PayPal's own default and ceiling for an invoice list page. */
const INVOICE_PAGE_SIZE = 20;
const INVOICE_PAGE_SIZE_MAX = 100;
/** How many rows the list will read at all, so a page is never a table scan. */
const INVOICE_LIST_CEILING = 500;

/**
 * List invoices, honouring `page` / `page_size` / `total_required` — the three
 * parameters PayPal documents. `total_items` and `total_pages` are only
 * reported when `total_required=true`, exactly as in production: an
 * integration that pages offline has to meet the same shape.
 * https://developer.paypal.com/docs/api/invoicing/v2/#invoices_list
 */
export async function handleListInvoices(
  query: URLSearchParams,
): Promise<EmulatorResponse> {
  const requestedSize = Number(query.get("page_size"));
  const pageSize =
    Number.isFinite(requestedSize) && requestedSize > 0
      ? Math.min(Math.trunc(requestedSize), INVOICE_PAGE_SIZE_MAX)
      : INVOICE_PAGE_SIZE;
  const requestedPage = Number(query.get("page"));
  const page =
    Number.isFinite(requestedPage) && requestedPage > 0
      ? Math.trunc(requestedPage)
      : 1;
  const totalRequired = query.get("total_required") === "true";

  const invoices = await getInvoices(INVOICE_LIST_CEILING);
  const start = (page - 1) * pageSize;

  return {
    status: 200,
    body: {
      items: invoices
        .slice(start, start + pageSize)
        .map((invoice) => buildInvoice(invoiceWireInput(invoice))),
      ...(totalRequired
        ? {
            total_items: invoices.length,
            total_pages: Math.max(Math.ceil(invoices.length / pageSize), 1),
          }
        : {}),
      links: [selfLink(`${getMockPublicUrl()}/v2/invoicing/invoices`)],
    },
  };
}

export async function handleGetInvoice(id: string): Promise<EmulatorResponse> {
  const invoice = await getInvoiceById(id);
  if (!invoice) return notFound(`Invoice ${id} not found`);
  return { status: 200, body: buildInvoice(invoiceWireInput(invoice)) };
}

/**
 * Fully update an invoice (PUT — PayPal has no PATCH here). Only a DRAFT can
 * be rewritten; a sent invoice is a document somebody else has already seen,
 * and production refuses to change it under them.
 *
 * 200 with the updated invoice, and INVOICING.INVOICE.UPDATED.
 * https://developer.paypal.com/docs/api/invoicing/v2/#invoices_update
 */
export async function handleUpdateInvoice(
  id: string,
  body: Json,
): Promise<EmulatorResponse> {
  const existing = await getInvoiceById(id);
  if (!existing) return notFound(`Invoice ${id} not found`);
  if (existing.status !== "DRAFT") {
    return unprocessable(
      "INVOICE_NOT_EDITABLE",
      `Invoice ${id} is ${existing.status}; only a DRAFT invoice can be updated.`,
    );
  }

  const invalid = validate(invoiceBodyDetails(body));
  if (invalid) return invalid;

  const detail = asObject(body.detail);
  const billing = asObject(
    asObject((body.primary_recipients as unknown[])[0]).billing_info,
  );
  const items = itemsFrom(body);
  const updated: Invoice = {
    ...existing,
    number:
      typeof detail.invoice_number === "string" && detail.invoice_number.trim()
        ? detail.invoice_number.trim()
        : existing.number,
    currency: String(detail.currency_code),
    recipient: String(billing.email_address),
    items,
    amount: itemTotal(items),
    ...(typeof detail.note === "string" && detail.note.trim()
      ? { note: detail.note.trim() }
      : {}),
    updatedAt: nowIso(),
  };
  await insertInvoice(updated);

  fireWebhook(WEBHOOK_EVENTS.INVOICE_UPDATED, invoiceResource(updated));

  return { status: 200, body: buildInvoice(invoiceWireInput(updated)) };
}

/**
 * Send a draft invoice to its recipient: DRAFT → SENT.
 *
 * 200 with a single LINK object, not the invoice — that is what PayPal's
 * reference documents for a send whose invoice date is today, and an
 * integration that expects an invoice body here would break against sandbox.
 * https://developer.paypal.com/docs/api/invoicing/v2/#invoices_send
 *
 * No webhook: PayPal's Invoicing event list has no "sent" event. The
 * recipient is notified by email, which is not a thing Studio can or should
 * simulate as a webhook.
 */
export async function handleSendInvoice(id: string): Promise<EmulatorResponse> {
  const invoice = await getInvoiceById(id);
  if (!invoice) return notFound(`Invoice ${id} not found`);
  if (invoice.status !== "DRAFT") {
    return unprocessable(
      "INVOICE_NOT_SENDABLE",
      `Invoice ${id} is ${invoice.status}; only a DRAFT invoice can be sent.`,
    );
  }

  await setInvoiceStatus(id, "SENT");

  return {
    status: 200,
    body: selfLink(`${getMockPublicUrl()}/v2/invoicing/invoices/${id}`),
  };
}

/**
 * Cancel a sent invoice: SENT / PARTIALLY_PAID → CANCELLED, 204 (PayPal
 * answers this one with no body), and INVOICING.INVOICE.CANCELLED.
 * https://developer.paypal.com/docs/api/invoicing/v2/#invoices_cancel
 *
 * A DRAFT cannot be cancelled — it was never sent, so there is nothing to
 * take back; production's own verb for that is DELETE.
 */
export async function handleCancelInvoice(
  id: string,
): Promise<EmulatorResponse> {
  const invoice = await getInvoiceById(id);
  if (!invoice) return notFound(`Invoice ${id} not found`);
  if (invoice.status !== "SENT" && invoice.status !== "PARTIALLY_PAID") {
    return unprocessable(
      "INVOICE_NOT_CANCELLABLE",
      `Invoice ${id} is ${invoice.status}; only a sent invoice can be cancelled.`,
    );
  }

  await setInvoiceStatus(id, "CANCELLED");
  fireWebhook(
    WEBHOOK_EVENTS.INVOICE_CANCELLED,
    invoiceResource({ ...invoice, status: "CANCELLED", updatedAt: nowIso() }),
  );

  return { status: 204, body: null };
}

/** PayPal's payment_method enum, for the record-payment body. */
const PAYMENT_METHODS = [
  "PAYPAL",
  "BANK_TRANSFER",
  "CASH",
  "CHECK",
  "WIRE_TRANSFER",
] as const;

const PAYMENT_TYPES = ["PAYPAL", "EXTERNAL"] as const;

/**
 * Record a payment against a sent invoice. 200 with `{ payment_id }` — the
 * reference PayPal answers with, NOT the invoice — and
 * INVOICING.INVOICE.PAID, which PayPal fires for a partial payment too ("An
 * invoice is paid, partially paid, or payment is made and is pending").
 * https://developer.paypal.com/docs/api/invoicing/v2/#invoices_payments
 *
 * `amount` omitted marks the whole balance paid, as documented. An amount
 * over the balance is refused rather than clamped: PayPal documents that it
 * "cannot exceed the amount due", and silently accepting it would let an
 * integration over-collect offline and then fail against sandbox.
 */
export async function handleRecordInvoicePayment(
  id: string,
  body: Json,
): Promise<EmulatorResponse> {
  const invoice = await getInvoiceById(id);
  if (!invoice) return notFound(`Invoice ${id} not found`);

  const invalid = validate([
    required(
      "/method",
      body.method,
      "The payment method the invoicer received the money through is required.",
    ),
    oneOf(
      "/method",
      body.method,
      PAYMENT_METHODS,
      `The method must be one of ${PAYMENT_METHODS.join(", ")}.`,
    ),
    oneOf(
      "/type",
      body.type,
      PAYMENT_TYPES,
      "The type must be PAYPAL or EXTERNAL.",
    ),
    matches(
      "/amount/value",
      asObject(body.amount).value,
      AMOUNT_VALUE,
      'The value must be a numeric string with at most two decimal places, e.g. "25.00".',
    ),
  ]);
  if (invalid) return invalid;

  if (invoice.status !== "SENT" && invoice.status !== "PARTIALLY_PAID") {
    return unprocessable(
      "INVOICE_NOT_PAYABLE",
      `Invoice ${id} is ${invoice.status}; a payment can only be recorded against a sent invoice.`,
    );
  }

  const due = Math.round((invoice.amount - invoice.paidAmount) * 100) / 100;
  const requested = asObject(body.amount).value;
  const amount =
    requested === undefined || requested === null
      ? due
      : Math.round(Number(requested) * 100) / 100;
  if (!(amount > 0)) {
    return unprocessable(
      "INVALID_PAYMENT_AMOUNT",
      "The payment amount must be greater than zero.",
      { field: "/amount/value", location: "body" },
    );
  }
  if (amount > due) {
    return unprocessable(
      "PAYMENT_EXCEEDS_DUE_AMOUNT",
      `The payment of ${amount.toFixed(2)} exceeds the ${due.toFixed(2)} still due on invoice ${id}.`,
      { field: "/amount/value", location: "body" },
    );
  }

  const type = body.type === "PAYPAL" ? "PAYPAL" : "EXTERNAL";
  const paymentId = `INVPAY-${randomId(8)}`;
  const paid = await recordInvoicePayment(invoice, {
    id: paymentId,
    type,
    method: body.method as (typeof PAYMENT_METHODS)[number],
    amount,
    date:
      typeof body.payment_date === "string" && body.payment_date.trim()
        ? dateOnly(body.payment_date)
        : dateOnly(nowIso()),
    ...(typeof body.note === "string" && body.note.trim()
      ? { note: body.note.trim() }
      : {}),
  });

  fireWebhook(WEBHOOK_EVENTS.INVOICE_PAID, invoiceResource(paid));

  return { status: 200, body: { payment_id: paymentId } };
}

/** The documented bounds on the QR code image PayPal renders. */
const QR_MIN_PIXELS = 150;
const QR_MAX_PIXELS = 500;

/**
 * Generate the invoice's QR code.
 *
 * PayPal answers this with PNG BYTES. Studio's emulator route answers JSON
 * only, and Studio ships no QR encoder, so producing a PNG here would mean
 * either a dependency for one endpoint or an image that is not actually a
 * scannable code — a fabricated artifact, which is worse than an honest
 * refusal. So the request is still validated against the documented
 * `qr_config` bounds (a caller whose width is out of range learns it here,
 * not in sandbox) and then refused with a Studio-named 501 that says exactly
 * what is missing and where the invoice's own link is.
 *
 * Tracked as a follow-up; see the issue linked from the refusal message.
 * https://developer.paypal.com/docs/api/invoicing/v2/#invoices_generate-qr-code
 */
export async function handleGenerateInvoiceQrCode(
  id: string,
  body: Json,
): Promise<EmulatorResponse> {
  const invoice = await getInvoiceById(id);
  if (!invoice) return notFound(`Invoice ${id} not found`);

  const inRange = (value: unknown) => {
    if (value === undefined || value === null) return true;
    const pixels = Number(value);
    return (
      Number.isInteger(pixels) &&
      pixels >= QR_MIN_PIXELS &&
      pixels <= QR_MAX_PIXELS
    );
  };
  const invalid = validate([
    inRange(body.width)
      ? null
      : {
          field: "/width",
          value: String(body.width),
          location: "body",
          issue: "INVALID_PARAMETER_VALUE",
          description: `The width must be an integer from ${QR_MIN_PIXELS} to ${QR_MAX_PIXELS}.`,
        },
    inRange(body.height)
      ? null
      : {
          field: "/height",
          value: String(body.height),
          location: "body",
          issue: "INVALID_PARAMETER_VALUE",
          description: `The height must be an integer from ${QR_MIN_PIXELS} to ${QR_MAX_PIXELS}.`,
        },
    oneOf(
      "/action",
      typeof body.action === "string" ? body.action.toLowerCase() : body.action,
      ["pay", "details"],
      "The action must be pay or details.",
    ),
  ]);
  if (invalid) return invalid;

  return {
    status: 501,
    body: {
      name: "STUDIO_BINARY_RESPONSE_UNSUPPORTED",
      message:
        "PayPal answers generate-qr-code with PNG bytes; Studio's emulator " +
        "answers JSON only and ships no QR encoder, so it will not return an " +
        "image that is not a real scannable code. The request shape above " +
        "was validated as production would validate it. Follow the invoice's " +
        "own self link to read it instead.",
      links: [selfLink(`${getMockPublicUrl()}/v2/invoicing/invoices/${id}`)],
    },
  };
}
