import "server-only";

import type { Row } from "@libsql/client";
import { getDb } from "./db";
import { parseEnum } from "./row-parse";
import type {
  VaultSourceType,
  VaultToken,
  VaultTokenKind,
  VaultTokenStatus,
} from "@/types";

/**
 * Vault store — the saved payment methods behind Payment Method Tokens v3
 * (lib/emulator/handlers/vault.ts).
 *
 * One table for both of PayPal's resources, discriminated by `kind`: a SETUP
 * token is the same instrument as the PAYMENT token it becomes, one step
 * earlier, and the exchange copies the source across rather than re-reading
 * it from a request that is long gone. Splitting them would mean describing
 * "a saved card" twice, and the two descriptions would drift.
 *
 * What is NOT here is the point: no card number, no security code. PayPal
 * hands back a brand, the last four digits and an expiry, so those are the
 * only card columns — a development-time vault that stored real PANs would be
 * a liability with no upside.
 *
 * Vault tokens only exist offline (PayPal Emulator's sync does not mirror them), so
 * these rows are emulator artifacts and are wiped with the rest of the
 * offline data.
 */

const KINDS: readonly VaultTokenKind[] = ["SETUP", "PAYMENT"];

const STATUSES: readonly VaultTokenStatus[] = [
  "PAYER_ACTION_REQUIRED",
  "APPROVED",
  "VAULTED",
];

const SOURCE_TYPES: readonly VaultSourceType[] = ["CARD", "PAYPAL"];

const COLUMNS =
  "id, kind, status, source_type, customer_id, merchant_customer_id, email, " +
  "card_brand, card_last_digits, card_expiry, card_name, usage_type, " +
  "usage_pattern, description, order_id, created_at, updated_at";

function rowToToken(row: Row): VaultToken {
  const text = (value: unknown): string | undefined =>
    value ? String(value) : undefined;
  const merchantCustomerId = text(row.merchant_customer_id);
  const email = text(row.email);
  const cardBrand = text(row.card_brand);
  const cardLastDigits = text(row.card_last_digits);
  const cardExpiry = text(row.card_expiry);
  const cardName = text(row.card_name);
  const usageType = text(row.usage_type);
  const usagePattern = text(row.usage_pattern);
  const description = text(row.description);
  const orderId = text(row.order_id);
  return {
    id: String(row.id),
    kind: parseEnum(row.kind, KINDS, "PAYMENT"),
    status: parseEnum(row.status, STATUSES, "VAULTED"),
    sourceType: parseEnum(row.source_type, SOURCE_TYPES, "CARD"),
    customerId: String(row.customer_id),
    ...(merchantCustomerId ? { merchantCustomerId } : {}),
    ...(email ? { email } : {}),
    ...(cardBrand ? { cardBrand } : {}),
    ...(cardLastDigits ? { cardLastDigits } : {}),
    ...(cardExpiry ? { cardExpiry } : {}),
    ...(cardName ? { cardName } : {}),
    ...(usageType ? { usageType } : {}),
    ...(usagePattern ? { usagePattern } : {}),
    ...(description ? { description } : {}),
    ...(orderId ? { orderId } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/**
 * Insert or replace one token. Replace rather than update: the setup →
 * payment exchange writes a NEW row (PayPal mints a new id for the payment
 * token), and an approval rewrites the setup row it approved.
 */
export async function upsertVaultToken(token: VaultToken): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `INSERT OR REPLACE INTO vault_tokens (${COLUMNS})
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      token.id,
      token.kind,
      token.status,
      token.sourceType,
      token.customerId,
      token.merchantCustomerId ?? null,
      token.email ?? null,
      token.cardBrand ?? null,
      token.cardLastDigits ?? null,
      token.cardExpiry ?? null,
      token.cardName ?? null,
      token.usageType ?? null,
      token.usagePattern ?? null,
      token.description ?? null,
      token.orderId ?? null,
      token.createdAt,
      token.updatedAt,
    ],
  });
}

export async function getVaultTokenById(
  id: string,
): Promise<VaultToken | null> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT ${COLUMNS} FROM vault_tokens WHERE id = ?`,
    args: [id],
  });
  const row = result.rows[0];
  return row ? rowToToken(row) : null;
}

/**
 * One customer's PAYMENT tokens, newest first — what
 * `GET /v3/vault/payment-tokens?customer_id=…` answers with. Setup tokens are
 * excluded on purpose: PayPal's customer vault is the saved methods, not the
 * drafts on their way to becoming one.
 */
export async function getVaultTokensForCustomer(
  customerId: string,
): Promise<VaultToken[]> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT ${COLUMNS} FROM vault_tokens
          WHERE customer_id = ? AND kind = 'PAYMENT'
          ORDER BY created_at DESC, id`,
    args: [customerId],
  });
  return result.rows.map(rowToToken);
}

/**
 * The saved methods to show on a customer profile: the PAYMENT tokens whose
 * buyer email is this one. The Customers page groups every record it shows by
 * email (lib/paypal.ts), and a vaulted method is only that buyer's if the
 * flow that saved it knew who the buyer was.
 */
export async function getVaultTokensForEmail(
  email: string,
): Promise<VaultToken[]> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT ${COLUMNS} FROM vault_tokens
          WHERE email = ? AND kind = 'PAYMENT'
          ORDER BY created_at DESC, id`,
    args: [email],
  });
  return result.rows.map(rowToToken);
}

/** Every saved method, newest first — the count the dashboard reports. */
export async function getVaultTokens(): Promise<VaultToken[]> {
  const db = await getDb();
  const result = await db.execute(
    `SELECT ${COLUMNS} FROM vault_tokens
     WHERE kind = 'PAYMENT' ORDER BY created_at DESC, id`,
  );
  return result.rows.map(rowToToken);
}

/** Delete one token. Returns false when the id named nothing. */
export async function deleteVaultToken(id: string): Promise<boolean> {
  const db = await getDb();
  const result = await db.execute({
    sql: `DELETE FROM vault_tokens WHERE id = ?`,
    args: [id],
  });
  return result.rowsAffected > 0;
}

export async function clearVaultTokens(): Promise<void> {
  const db = await getDb();
  await db.execute(`DELETE FROM vault_tokens`);
}
