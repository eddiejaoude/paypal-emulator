/**
 * The captures taken against each authorization, in the order they were
 * taken (#848).
 *
 * An authorization may be captured more than once: PayPal captures the
 * amount sent, keeps the authorization open while `final_capture` is false,
 * and allows further captures until a final one, a void, or the sum of every
 * capture reaching its overage limit. Each capture is its own resource with
 * its own id, amount and refunds, so the one order row PayPal Emulator keeps cannot
 * hold them; this ledger does, beside it, the way lib/emulator/payment-source.ts
 * keeps the card an order was created with.
 *
 * The row stays the order's aggregate: COMPLETED once money moved, and its
 * `refundedAmount` the sum refunded across every capture
 * (lib/emulator/handlers/payments.ts writes both). An order with no ledger
 * entry projects one capture from its row, CAP-X for the order's whole
 * amount, which is every Orders v2 capture and every authorization captured
 * before a restart cleared this map.
 */

import { roundMinorUnits } from "@/lib/money";

/** One capture of an authorization, as it was taken. */
export interface AuthorizationCapture {
  /** CAP-X for the first, then CAP-X-2, CAP-X-3 (captureIdFor). */
  readonly id: string;
  readonly amount: number;
  /**
   * What the capture's own `final_capture` reads: true when the request
   * said so, and true when this capture brought the total to the authorized
   * amount, which sandbox reports even when the request left the field out.
   */
  readonly finalCapture: boolean;
  /** The processor declined it (the magic-amount scenario): no money moved. */
  readonly declined: boolean;
  /** Everything refunded from this capture so far. */
  readonly refundedAmount: number;
  readonly createTime: string;
}

export interface AuthorizationLedger {
  readonly captures: readonly AuthorizationCapture[];
  /** Voided after a partial capture: the rest of the funds were released. */
  readonly voided: boolean;
}

const MAX_ENTRIES = 500;

const globalForLedgers = globalThis as unknown as {
  __paypalEmulatorAuthorizationCaptures?: Map<string, AuthorizationLedger>;
};

function store(): Map<string, AuthorizationLedger> {
  return (globalForLedgers.__paypalEmulatorAuthorizationCaptures ??= new Map());
}

function remember(orderId: string, ledger: AuthorizationLedger): void {
  const map = store();
  // Re-inserted so the bound below drops the order touched longest ago.
  map.delete(orderId);
  map.set(orderId, ledger);
  while (map.size > MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** This order's authorization captures, or null when none was recorded. */
export function getAuthorizationLedger(
  orderId: string,
): AuthorizationLedger | null {
  return store().get(orderId) ?? null;
}

/** The sum of the captures that moved money, declined ones excluded. */
export function capturedTotal(ledger: AuthorizationLedger | null): number {
  if (!ledger) return 0;
  return roundMinorUnits(
    ledger.captures.reduce(
      (sum, capture) => (capture.declined ? sum : sum + capture.amount),
      0,
    ),
  );
}

/**
 * Whether the authorization takes another capture: it has one that moved
 * money, none of them was final, and it was not voided. A fresh
 * authorization (no ledger) is open too, but reads CREATED, not this.
 */
export function partiallyCaptured(ledger: AuthorizationLedger | null): boolean {
  return (
    ledger !== null &&
    !ledger.voided &&
    ledger.captures.some((capture) => !capture.declined) &&
    !ledger.captures.some((capture) => capture.finalCapture)
  );
}

export function recordAuthorizationCapture(
  orderId: string,
  capture: AuthorizationCapture,
): void {
  const ledger = getAuthorizationLedger(orderId);
  remember(orderId, {
    captures: [...(ledger?.captures ?? []), capture],
    voided: ledger?.voided ?? false,
  });
}

/** Set one capture's running refunded total. False when it is not here. */
export function recordAuthorizationRefund(
  orderId: string,
  captureId: string,
  refundedAmount: number,
): boolean {
  const ledger = getAuthorizationLedger(orderId);
  if (!ledger?.captures.some((capture) => capture.id === captureId)) {
    return false;
  }
  remember(orderId, {
    ...ledger,
    captures: ledger.captures.map((capture) =>
      capture.id === captureId ? { ...capture, refundedAmount } : capture,
    ),
  });
  return true;
}

/** Release what a partially captured authorization still holds. */
export function voidAuthorizationRemainder(orderId: string): void {
  const ledger = getAuthorizationLedger(orderId);
  if (ledger) remember(orderId, { ...ledger, voided: true });
}
