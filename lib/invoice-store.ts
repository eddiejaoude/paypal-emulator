import "server-only";

import type { Row } from "@libsql/client";
import { getDb } from "./db";
import { roundMinorUnits } from "./money";
import { parseEnum, parseJson } from "./row-parse";
import { clampPage } from "./paging";
import type {
  CurrencyTotal,
  Invoice,
  InvoiceItem,
  InvoicePayment,
  InvoiceStatus,
} from "@/types";
import { nowIso } from "@/lib/now";

/**
 * Invoice store — offline-emulated Invoicing v2 records.
 *
 * Invoices only exist offline: PayPal's Invoicing API is not part of PayPal Emulator's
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
 * Invoices, newest first (uses idx_inv_created_at). The id breaks a
 * created_at tie, so a row can never appear on two pages or on none: the
 * emulator stamps every create with a millisecond clock, and two in one tick
 * would otherwise sort however the index yields equal keys.
 *
 * `limit` is a SQL LIMIT, not a slice — same convention as getDisputes: the
 * page lists a bounded set and takes its headline figures from
 * countInvoices() instead of from the rows. A negative limit is unbounded.
 * `offset` skips that many rows first, so a caller pages with countInvoices
 * as the total, the same pair getSubscribers and countSubscribers form.
 */
export async function getInvoices(limit = -1, offset = 0): Promise<Invoice[]> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT ${COLUMNS} FROM invoices
          ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    args: [limit, offset],
  });
  return result.rows.map(rowToInvoice);
}

export interface InvoicesPage extends InvoiceCounts {
  invoices: Invoice[];
  /** The page served: the one asked for, clamped to 1 through the last. */
  page: number;
}

/**
 * One page of invoices, newest first, with the whole-table counts beside it.
 *
 * Counted before it is read so the page can be clamped: a `?page=` past the
 * end (a stale link, or rows reset since) serves the last page rather than
 * an empty table under a non-zero total (#531). The same count is the
 * page's headline, so the figures above the table never become "rows on
 * this page": two reads, whatever page is asked for.
 */
export async function getInvoicesPage(
  page: number,
  pageSize: number,
): Promise<InvoicesPage> {
  const counts = await countInvoices();
  const { page: served } = clampPage(page, counts.total, pageSize);
  return {
    ...counts,
    invoices: await getInvoices(pageSize, (served - 1) * pageSize),
    page: served,
  };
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

export interface InvoiceCounts {
  total: number;
  unpaid: number;
  /**
   * What the unsettled invoices still owe, one entry per currency, largest
   * first: never cross-summed, the same rule `spendByCurrency` in
   * lib/paypal.ts holds for a customer (#596). Ties are broken by currency
   * code only because SQLite promises no order for GROUP BY output, so two
   * equal balances would otherwise swap places between renders. Empty when
   * nothing is owed.
   */
  outstanding: CurrencyTotal[];
  /**
   * The newest invoice's currency, which a zero outstanding is shown in;
   * USD on an empty table. Read here rather than from the first row listed,
   * because on page 2 that row is the 101st newest (#531).
   */
  currency: string;
}

/**
 * How many invoices are on file, how many are still awaiting payment, and how
 * much is outstanding in each currency, counted over the WHOLE table, so the
 * headline stays right however few rows the page lists.
 *
 * "Outstanding" is deliberately amount − paid on the unsettled statuses only:
 * a cancelled invoice is not money the merchant is waiting for.
 *
 * One aggregate read grouped by currency, and every figure is derived from
 * its groups: the counts are their sum, and the newest currency is the group
 * with the latest created_at. Grouped on UPPER(currency) because Invoicing v2
 * stores `detail.currency_code` as sent and sandbox accepts "usd" (PR #259),
 * so "usd" and "USD" are one balance, not two.
 */
export async function countInvoices(): Promise<InvoiceCounts> {
  const db = await getDb();
  const result = await db.execute(
    `SELECT UPPER(currency) AS currency,
            COUNT(*) AS total,
            COUNT(CASE WHEN status IN ('SENT','PARTIALLY_PAID')
                       THEN 1 END) AS unpaid,
            COALESCE(SUM(CASE WHEN status IN ('SENT','PARTIALLY_PAID')
                              THEN amount - paid_amount END), 0) AS outstanding,
            MAX(created_at) AS newest
       FROM invoices
      GROUP BY UPPER(currency)`,
  );
  let total = 0;
  let unpaid = 0;
  let currency = "USD";
  let newest = "";
  const outstanding: CurrencyTotal[] = [];
  for (const row of result.rows) {
    const code = String(row.currency);
    total += Number(row.total ?? 0);
    unpaid += Number(row.unpaid ?? 0);
    const owed = roundMinorUnits(Number(row.outstanding ?? 0));
    if (owed > 0) outstanding.push({ currency: code, total: owed });
    const created = String(row.newest ?? "");
    if (created > newest) {
      newest = created;
      currency = code;
    }
  }
  outstanding.sort(
    (a, b) => b.total - a.total || a.currency.localeCompare(b.currency),
  );
  return { total, unpaid, outstanding, currency };
}

/**
 * The highest invoice NUMBER on file, or null when the table is empty.
 *
 * Read as a plain MAX over the text column: PayPal Emulator's numbers are the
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
 * contradiction PayPal Emulator invented.
 */
export async function recordInvoicePayment(
  invoice: Invoice,
  payment: InvoicePayment,
): Promise<Invoice> {
  const payments = [...invoice.payments, payment];
  const paidAmount = roundMinorUnits(
    payments.reduce((sum, p) => sum + p.amount, 0),
  );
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
