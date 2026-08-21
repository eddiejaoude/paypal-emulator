/**
 * Pure mapping from PayPal Transaction Search status codes to Studio's
 * transaction status. Kept dependency-free so it is unit-testable and can't
 * drift from what the sync writes.
 *
 * Transaction Search's documented codes:
 *   D = denied (PayPal or merchant rules), P = pending,
 *   S = success, V = a successful transaction was reversed/refunded.
 * There is no "voided" or "failed" code in this API — VOIDED only exists for
 * emulator-created authorizations, never for synced reporting rows.
 */

import type { OrderStatus } from "@/types";

const TRANSACTION_STATUS_MAP: Record<string, OrderStatus> = {
  D: "DECLINED",
  P: "PENDING",
  S: "COMPLETED",
  V: "REFUNDED",
};

export function mapTransactionStatus(code: string): OrderStatus {
  return TRANSACTION_STATUS_MAP[code] ?? "PENDING";
}
