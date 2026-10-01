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
  currencyCode,
  matches,
  moneyValue,
  required,
  SHAPE_NAMED_ISSUES,
  validate,
  type ValidationDetail,
} from "@/lib/emulator/validate";
import {
  asObject,
  buildInvoice,
  invoiceWireInput,
  notFound,
  randomId,
  selfLink,
  unprocessable,
  type EmulatorResponse,
  type Json,
} from "@/lib/emulator/wire";
import { qrPng } from "@/lib/qr";
import { WEBHOOK_EVENTS } from "@/types";
import type { Invoice, InvoiceItem, InvoicePayment } from "@/types";
import { nowIso } from "@/lib/now";
import { roundMinorUnits } from "@/lib/money";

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

/**
 * The quantity pattern from the invoicing document, copied character for
 * character: `item.quantity` is `type: string` with
 * `pattern: "\\d+(.\\d{1,5})?$"`, `minLength: 0` and `maxLength: 14`.
 *
 * Verbatim, sloppiness included, because the job is to restore the rule the
 * vendored slice stopped applying and not to write a better one. PayPal's
 * pattern is unanchored at the start and its `.` is unescaped, so it admits
 * `"abc5"` and `"1.234567"` — exactly as the pre-dispatch gate would have,
 * since `compilePattern` in lib/emulator/openapi/schema.ts builds a bare
 * RegExp and calls `test` on it. Anchoring it here would refuse values
 * PayPal's own document accepts, on no measurement, which is the mistake
 * #266 is about with the sign flipped.
 *
 * `maxLength: 14` is NOT restored with it, and the difference is one
 * measurement, not one reading. The pattern has a refusal behind it that
 * sandbox actually made — `"abc"` is `/items/0/quantity
 * INVALID_PARAMETER_SYNTAX` there (#266) — so restoring it puts the
 * emulator back on a line the API has been seen to hold. `maxLength` has
 * none: nobody has sent a fifteen-character quantity, so
 * INVALID_STRING_MAX_LENGTH on one would be a refusal invented from the
 * document alone, which is the failure mode this whole gate exists to
 * avoid. The divergence that leaves is recorded on #475, with the one
 * credentialed request that settles it. `minLength: 0` could never fire.
 */
const ITEM_QUANTITY = /\d+(.\d{1,5})?$/;

/**
 * The rules on one `items[]` entry that stay with the handler. `item`
 * requires `name`, `quantity` and `unit_amount`, so ABSENCE is the vendored
 * slice's; each rule below is a value the document lets through:
 *
 *   • `name` has NO rule here, and that is the measurement rather than an
 *     omission. The document's `pattern: ^[\S\s]*$` with `minLength: 0`
 *     takes `""` and `"   "`, and so does sandbox: 201 to both, stored as
 *     `" "` (PR #259, credentialed). The `required` that used to sit here
 *     refused them, and its comment called that fidelity; #265 deleted it.
 *     An absent name is still the slice's MISSING_REQUIRED_PARAMETER, and
 *     the "Invoicing v2" contract scenario sends a blank one every run.
 *   • `quantity` — the document types it a STRING matching
 *     `\d+(.\d{1,5})?$` with `maxLength: 14`. The type is no reason to
 *     own it: `quantity: 2` is a 201 at sandbox, stored as `"2"`, and
 *     since #313 the walker reads a number in a string field as that same
 *     text (`declaredString` in lib/emulator/openapi/schema.ts). The slice
 *     hands the whole property over (`handlerOwned` in
 *     scripts/vendor-openapi.mjs) for the `maxLength`, which no measurement
 *     backs (see ITEM_QUANTITY above, #475), and the PATTERN went with it:
 *     `"abc"` was a 201 here where sandbox answers `/items/0/quantity
 *     INVALID_PARAMETER_SYNTAX` (#266). So BOTH remaining rules are this
 *     function's now — the pattern, applied to the value's wire text so a
 *     JSON number still passes, and the blank, because sandbox refuses
 *     `""` and `"   "` with prose issues on the numeric bounds rather than
 *     a name in our vocabulary.
 *   • `unit_amount.value` — the schema's money pattern takes `-5` and
 *     `12.345`; PayPal takes neither (see lib/emulator/openapi's header).
 */
function itemDetails(
  raw: unknown,
  index: number,
): Array<ValidationDetail | null> {
  const item = asObject(raw);
  const at = `/items/${index}`;
  const unitAmount = asObject(item.unit_amount);
  return [
    // No `name` rule: sandbox takes a blank one (see the comment above).
    required(
      `${at}/quantity`,
      item.quantity,
      "Every invoice item needs a quantity.",
    ),
    matches(
      `${at}/quantity`,
      // Sandbox takes `quantity: 2` as a JSON number and stores it as `"2"`
      // (PR #259, credentialed), so a number is checked as the text PayPal
      // keeps. Every other type arrives unchanged and misses a string
      // pattern, which is what the gate would have answered for it.
      typeof item.quantity === "number" ? String(item.quantity) : item.quantity,
      ITEM_QUANTITY,
      'The quantity, as a number with at most five decimal places, e.g. "2".',
    ),
    moneyValue(
      `${at}/unit_amount/value`,
      unitAmount.value,
      AMOUNT_VALUE,
      'The unit amount, as a numeric string with at most two decimal places, e.g. "25.00".',
      SHAPE_NAMED_ISSUES,
    ),
  ];
}

/**
 * `detail.currency_code` in either case, and nothing else. Sandbox answers
 * 201 to `"usd"` (PR #259, credentialed), so case is not a rule on this
 * family. A blank, a digit or a symbol has never been sent to it, so those
 * stay refused: the domain every other family holds, minus the one part
 * measured false here.
 */
const INVOICE_CURRENCY_CODE = /^[A-Za-z]{3}$/;

/**
 * The whole create/update contract in one place: both endpoints take the same
 * invoice body, so a PUT that would be refused by production is refused here
 * for the same reasons.
 *
 * Every rule below outlives the vendored slice, because the document asks
 * for almost nothing: `invoice` requires exactly one field — `detail` — and
 * `detail` requires exactly one, `currency_code`; `item_list` and
 * `recipient_info_list` are both `minItems: 0`, and `recipient_info`
 * requires nothing at all.
 *
 * What is NOT here any more, and why. Measured (PR #259, credentialed):
 * sandbox answers 201 to an invoice with no `items` and no
 * `primary_recipients`, and 201 to `detail.currency_code: "usd"`. Two
 * `requiredList`s and the upper-case half of the currency rule refused all
 * three, under a comment that first claimed PayPal did and then kept them
 * for Studio's sake; #265 deleted them. The "Invoicing v2" scenario in
 * tests/contract/support/scenarios.ts sends each request, so the next
 * credentialed run measures them again instead of this comment.
 *
 * The email rule holds for a recipient who is THERE: with nobody named
 * there is no address to require. A recipient sent with no address has not
 * been measured, so that refusal predates the measurement and stands.
 */
function invoiceBodyDetails(body: Json): Array<ValidationDetail | null> {
  const detail = asObject(body.detail);
  const items = Array.isArray(body.items) ? body.items : [];
  const billing = firstBilling(body);

  return [
    currencyCode(
      "/detail/currency_code",
      detail.currency_code,
      'The three-character ISO-4217 currency code, e.g. "USD".',
      SHAPE_NAMED_ISSUES,
      INVOICE_CURRENCY_CODE,
    ),
    billing === null
      ? null
      : required(
          "/primary_recipients/0/billing_info/email_address",
          billing.email_address,
          "The recipient's email address is required: it is who the invoice is billed to.",
        ),
    ...items.flatMap(itemDetails),
  ];
}

/** The first primary recipient's `billing_info`, or null when none is named. */
function firstBilling(body: Json): Json | null {
  const recipients = Array.isArray(body.primary_recipients)
    ? body.primary_recipients
    : [];
  if (recipients.length === 0) return null;
  return asObject(asObject(recipients[0]).billing_info);
}

/**
 * Who a validated body bills, as the row stores it. A body that names nobody
 * stores `recipient: ""`, the invoices table's own default, and buildInvoice
 * then leaves `primary_recipients` off rather than echo a recipient nobody
 * sent.
 */
function recipientFrom(
  body: Json,
): Pick<Invoice, "recipient" | "recipientName"> {
  const billing = firstBilling(body);
  if (billing === null) return { recipient: "" };
  const name = asObject(billing.name);
  const fullName =
    typeof name.full_name === "string" && name.full_name.trim()
      ? name.full_name.trim()
      : [name.given_name, name.surname].filter(Boolean).join(" ").trim();
  return {
    recipient: String(billing.email_address),
    ...(fullName ? { recipientName: fullName } : {}),
  };
}

/**
 * What sandbox stores for an item name with nothing in it: `""` and `"   "`
 * both come back as `" "` (PR #259, credentialed).
 */
const BLANK_ITEM_NAME = " ";

/** Read the items out of a validated body, with their money as numbers. */
function itemsFrom(body: Json): InvoiceItem[] {
  const raw = Array.isArray(body.items) ? body.items : [];
  return raw.map((entry) => {
    const item = asObject(entry);
    const unitAmount = asObject(item.unit_amount);
    const name = String(item.name);
    return {
      name: name.trim() === "" ? BLANK_ITEM_NAME : name,
      quantity: Math.max(Math.trunc(Number(item.quantity)) || 0, 0),
      // itemDetails refused anything but a finite money string through
      // moneyValue (lib/emulator/validate.ts), so this parse cannot miss.
      unitAmount: Number(unitAmount.value),
    };
  });
}

/** The invoice total: the sum of quantity × unit amount, to the cent. */
function itemTotal(items: InvoiceItem[]): number {
  const total = items.reduce(
    (sum, item) => sum + item.quantity * item.unitAmount,
    0,
  );
  return roundMinorUnits(total);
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
  const invoice: Invoice = {
    // PayPal's own id shape: INV2- plus four dash-separated quads.
    id: `INV2-${randomId(4)}-${randomId(4)}-${randomId(4)}-${randomId(4)}`,
    number,
    status: "DRAFT",
    currency: String(detail.currency_code),
    ...recipientFrom(body),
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
  const items = itemsFrom(body);
  // The recipient is replaced whole, name included: a PUT that names
  // somebody else, or nobody, must not leave the old name on the row.
  const { recipientName: _replaced, ...kept } = existing;
  const updated: Invoice = {
    ...kept,
    ...recipientFrom(body),
    number:
      typeof detail.invoice_number === "string" && detail.invoice_number.trim()
        ? detail.invoice_number.trim()
        : existing.number,
    currency: String(detail.currency_code),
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
 *
 * Only the status is checked, so a draft that names nobody (accepted on
 * create since #265) is sent too. Whether sandbox sends one has not been
 * measured: it is on #416's list for the first credentialed run.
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
 *
 * `method` and `type` are not checked here any more. `payment_detail`
 * requires `method` and both fields are `$ref`s to enums the vendored slice
 * carries, so the gate answers a missing one MISSING_REQUIRED_PARAMETER and
 * every present value outside the enum — `""` and `"   "` included —
 * INVALID_PARAMETER_VALUE. That is a value refusal where these rules gave a
 * missing-field one for a blank, and it is the enum PayPal publishes rather
 * than the five-of-eight subset this file used to carry.
 */
export async function handleRecordInvoicePayment(
  id: string,
  body: Json,
): Promise<EmulatorResponse> {
  const invoice = await getInvoiceById(id);
  if (!invoice) return notFound(`Invoice ${id} not found`);

  const requested = asObject(body.amount).value;
  const invalid = validate([
    // An omitted amount marks the whole balance paid, so this field is
    // OPTIONAL here and the domain rule — which reports an absent value as
    // MISSING_REQUIRED_PARAMETER — only speaks when one was sent.
    requested === undefined || requested === null
      ? null
      : moneyValue(
          "/amount/value",
          requested,
          AMOUNT_VALUE,
          'The payment amount, as a numeric string with at most two decimal places, e.g. "25.00".',
          SHAPE_NAMED_ISSUES,
        ),
  ]);
  if (invalid) return invalid;

  if (invoice.status !== "SENT" && invoice.status !== "PARTIALLY_PAID") {
    return unprocessable(
      "INVOICE_NOT_PAYABLE",
      `Invoice ${id} is ${invoice.status}; a payment can only be recorded against a sent invoice.`,
    );
  }

  const due = roundMinorUnits(invoice.amount - invoice.paidAmount);
  const amount =
    requested === undefined || requested === null
      ? due
      : roundMinorUnits(Number(requested));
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
    method: body.method as InvoicePayment["method"],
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
 * PayPal's own `qr_config` defaults: a 500-pixel code of the `pay` URL.
 * https://developer.paypal.com/docs/api/invoicing/v2/#definition-qr_config
 */
const QR_DEFAULT_PIXELS = 500;

/**
 * Generate the invoice's QR code: `200` with real `image/png` bytes, exactly
 * as PayPal answers it.
 *
 * WHICH URL IS IN THE CODE. At PayPal the `pay` code opens the hosted payer
 * checkout and the `details` code opens the invoice's hosted view. Studio
 * hosts neither page, so the codes carry the invoice's OWN two links
 * instead: `details` encodes its `self` link — the URL `send` hands back —
 * and `pay` encodes the `record-payment` endpoint, which is what settling an
 * invoice offline actually is. Both are URLs this emulator serves, and the
 * two actions stay distinguishable, which is the part an integration reads.
 *
 * The code itself is genuine: `lib/qr.ts` encodes it to ISO/IEC 18004 and
 * the tests decode the PNG back to this URL, because an image that merely
 * looks like a QR code would be a fabricated artifact.
 *
 * https://developer.paypal.com/docs/api/invoicing/v2/#invoices_generate-qr-code
 */
export async function handleGenerateInvoiceQrCode(
  id: string,
  body: Json,
): Promise<EmulatorResponse> {
  const invoice = await getInvoiceById(id);
  if (!invoice) return notFound(`Invoice ${id} not found`);

  // `width` and `height` are this function's, not the slice's. The document
  // types both `integer` with `minimum: 150, maximum: 500`, and the measured
  // claim is NOT "sandbox accepts the string form" — it is that **sandbox
  // does not enforce an integer constraint here at all**: `width: "200"` is
  // 200 there and so is `width: 200.5` (PR #259, credentialed). A narrower
  // reading would justify re-adding a numeric type check, and it would be
  // wrong. So `handlerOwned` empties both properties in the vendored slice
  // and these rules stand exactly as they did before #227.
  //
  // Studio is stricter than sandbox on the fraction, deliberately: a
  // half-pixel image is a mistake worth naming offline. And it answers
  // INVALID_PARAMETER_VALUE where sandbox answers
  // `/width INVALID_INTEGER_MIN_VALUE` — a name absent from
  // `ValidationIssue` in lib/emulator/validate.ts, so it is a gap in the
  // vocabulary and not merely a different bound. Adding it renames a refusal
  // and is not this PR's.
  //
  // `action` is the opposite way round: its `(?i)^(pay|details)$` now ships
  // and is enforced by the gate, which refuses `""`, `"   "` and `"bogus"`
  // with `/action INVALID_PARAMETER_SYNTAX` — what sandbox answers for all
  // three. The `oneOf` that used to be here answered
  // INVALID_PARAMETER_VALUE and, because it skips blanks by design, let a
  // blank action through to a rendered PNG.
  const inRange = (value: unknown) => {
    if (value === undefined || value === null) return true;
    const pixels = Number(value);
    return (
      Number.isInteger(pixels) &&
      pixels >= QR_MIN_PIXELS &&
      pixels <= QR_MAX_PIXELS
    );
  };
  const action =
    typeof body.action === "string" ? body.action.toLowerCase() : body.action;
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
  ]);
  if (invalid) return invalid;

  const self = `${getMockPublicUrl()}/v2/invoicing/invoices/${id}`;
  const target = action === "details" ? self : `${self}/payments`;

  return {
    status: 200,
    body: qrPng(target, {
      width: Number(body.width ?? QR_DEFAULT_PIXELS),
      height: Number(body.height ?? QR_DEFAULT_PIXELS),
    }),
    // The route streams the bytes through on the strength of this header;
    // without it a Uint8Array body would be JSON-serialised.
    headers: { "content-type": "image/png" },
  };
}
