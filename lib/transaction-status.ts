/**
 * Pure mapping from PayPal Transaction Search status codes to the status of a
 * Studio PaymentTransaction. Kept dependency-free so it is unit-testable and
 * can't drift from what the sync writes.
 *
 * Transaction Search's documented codes:
 *   D = denied (PayPal or merchant rules), P = pending,
 *   S = success, V = a successful transaction was reversed/refunded.
 * There is no "voided" or "failed" code in this API — VOIDED only exists for
 * emulator-created authorizations, never for synced reporting rows.
 */

import type { TransactionStatus } from "@/types";

const TRANSACTION_STATUS_MAP: Record<string, TransactionStatus> = {
  D: "DECLINED",
  P: "PENDING",
  S: "COMPLETED",
  V: "REFUNDED",
};

export function mapTransactionStatus(code: string): TransactionStatus {
  return TRANSACTION_STATUS_MAP[code] ?? "PENDING";
}
