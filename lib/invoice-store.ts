import "server-only";

import type { Row } from "@libsql/client";
import { getDb } from "./db";
import { parseEnum, parseJson } from "./row-parse";
import type {
  Invoice,
  InvoiceItem,
  InvoicePayment,
  InvoiceStatus,
} from "@/types";
import { nowIso } from "@/lib/now";

/**
 * Invoice store — offline-emulated Invoicing v2 records.
 *
 * Invoices only exist offline: PayPal's Invoicing API is not part of Studio's
 * sync (there is nothing to mirror until a developer connects an account with
 * invoices on it), so every row here is an emulator artifact and is wiped
 * with the other offline data on reset.
 *
 * The store owns two invariants the handlers rely on:
 *
 *   • `paidAmount` is always the sum of `payments[].amount`, written in the
 *     same statement as the payment itself. A total kept anywhere else drifts
 *     the moment a second payment lands.
 *   • The invoice NUMBER is separate from the invoice ID, exactly as in
 *     production: PayPal mints `INV2-…` and the merchant chooses (or asks
 *     for) the human-readable number, which is what
 *     generate-next-invoice-number answers with.
 */
const INVOICE_STATUSES: readonly InvoiceStatus[] = [
  "DRAFT",
  "SENT",
  "PARTIALLY_PAID",
  "PAID",
  "CANCELLED",
];

function rowToInvoice(row: Row): Invoice {
  const note = row.note ? String(row.note) : undefined;
  const recipientName = row.recipient_name
    ? String(row.recipient_name)
    : undefined;
  return {
    id: String(row.id),
    number: String(row.number),
    status: parseEnum(row.status, INVOICE_STATUSES, "DRAFT"),
    currency: String(row.currency),
    recipient: String(row.recipient),
    ...(recipientName ? { recipientName } : {}),
    items: parseJson<InvoiceItem[]>(row.items, []),
    amount: Number(row.amount),
    paidAmount: Number(row.paid_amount),
    payments: parseJson<InvoicePayment[]>(row.payments, []),
    ...(note ? { note } : {}),
    invoiceDate: String(row.invoice_date),
    dueDate: String(row.due_date),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

const COLUMNS =
  "id, number, status, currency, recipient, recipient_name, items, amount, " +
  "paid_amount, payments, note, invoice_date, due_date, created_at, updated_at";

export async function insertInvoice(invoice: Invoice): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `INSERT OR REPLACE INTO invoices
            (${COLUMNS})
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      invoice.id,
      invoice.number,
      invoice.status,
      invoice.currency,
      invoice.recipient,
      invoice.recipientName ?? null,
      JSON.stringify(invoice.items),
      invoice.amount,
      invoice.paidAmount,
      JSON.stringify(invoice.payments),
      invoice.note ?? null,
      invoice.invoiceDate,
      invoice.dueDate,
      invoice.createdAt,
      invoice.updatedAt,
    ],
  });
}

/**
 * Invoices, newest first (uses idx_inv_created_at).
 *
 * `limit` is a SQL LIMIT, not a slice — same convention as getDisputes: the
 * page lists a bounded set and takes its headline figures from
 * countInvoices() instead of from the rows. A negative limit is unbounded.
 */
export async function getInvoices(limit = -1): Promise<Invoice[]> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT ${COLUMNS} FROM invoices ORDER BY created_at DESC LIMIT ?`,
    args: [limit],
  });
  return result.rows.map(rowToInvoice);
}

export async function getInvoiceById(id: string): Promise<Invoice | null> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT ${COLUMNS} FROM invoices WHERE id = ? LIMIT 1`,
    args: [id],
  });
  const row = result.rows[0];
  return row ? rowToInvoice(row) : null;
}

/**
 * How many invoices are on file, how many are still awaiting payment, and how
 * much is outstanding — counted over the WHOLE table, so the headline stays
 * right however few rows the page lists.
 *
 * "Outstanding" is deliberately amount − paid on the unsettled statuses only:
 * a cancelled invoice is not money the merchant is waiting for.
 */
export async function countInvoices(): Promise<{
  total: number;
  unpaid: number;
  outstanding: number;
}> {
  const db = await getDb();
  const result = await db.execute(
    `SELECT COUNT(*) AS total,
            COUNT(CASE WHEN status IN ('SENT','PARTIALLY_PAID')
                       THEN 1 END) AS unpaid,
            COALESCE(SUM(CASE WHEN status IN ('SENT','PARTIALLY_PAID')
                              THEN amount - paid_amount END), 0) AS outstanding
       FROM invoices`,
  );
  const row = result.rows[0];
  return {
    total: Number(row?.total ?? 0),
    unpaid: Number(row?.unpaid ?? 0),
    outstanding: Number(row?.outstanding ?? 0),
  };
}

/**
 * The highest invoice NUMBER on file, or null when the table is empty.
 *
 * Read as a plain MAX over the text column: Studio's numbers are the
 * zero-padded `INV-0007` form the seeder and generate-next-invoice-number
 * mint, and for a fixed-width prefix lexicographic order IS numeric order.
 * A developer who posts their own number in another format simply gets the
 * next number derived from whatever sorts highest, which is the same
 * best-effort promise PayPal makes ("the auto-incremented number from the
 * last number").
 */
export async function getHighestInvoiceNumber(): Promise<string | null> {
  const db = await getDb();
  const result = await db.execute(
    `SELECT MAX(number) AS highest FROM invoices`,
  );
  const highest = result.rows[0]?.highest;
  return typeof highest === "string" ? highest : null;
}

/** Move an invoice's status, stamping update_time. */
export async function setInvoiceStatus(
  id: string,
  status: InvoiceStatus,
): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `UPDATE invoices SET status = ?, updated_at = ? WHERE id = ?`,
    args: [status, nowIso(), id],
  });
}

/**
 * Record a payment against an invoice: append it to `payments[]`, add its
 * amount to the running paid total and move the status — PARTIALLY_PAID while
 * a balance remains, PAID once it does not.
 *
 * The payment list, the total and the status move in ONE statement, because
 * PayPal reports all three and an integration reconciles across them: a
 * PAID invoice whose paid_amount lagged behind its transactions would be a
 * contradiction Studio invented.
 */
export async function recordInvoicePayment(
  invoice: Invoice,
  payment: InvoicePayment,
): Promise<Invoice> {
  const payments = [...invoice.payments, payment];
  const paidAmount =
    Math.round(payments.reduce((sum, p) => sum + p.amount, 0) * 100) / 100;
  const status: InvoiceStatus =
    paidAmount >= invoice.amount ? "PAID" : "PARTIALLY_PAID";
  const updatedAt = nowIso();

  const db = await getDb();
  await db.execute({
    sql: `UPDATE invoices
            SET payments = ?, paid_amount = ?, status = ?, updated_at = ?
          WHERE id = ?`,
    args: [JSON.stringify(payments), paidAmount, status, updatedAt, invoice.id],
  });

  return { ...invoice, payments, paidAmount, status, updatedAt };
}

export async function clearInvoices(): Promise<void> {
  const db = await getDb();
  await db.execute(`DELETE FROM invoices`);
}
