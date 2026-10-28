import "server-only";

/**
 * Pending plan changes (subscription revise), keyed by subscription id.
 *
 * Real PayPal's revise flow needs buyer consent: POST /revise returns an
 * approve link, the subscription STAYS on its current plan, and only after
 * the buyer approves does the plan actually change (and
 * BILLING.SUBSCRIPTION.UPDATED fire). This map holds the requested change
 * between those two steps.
 *
 * In-memory on purpose, like approval-context: a pending revise matters for
 * minutes, not restarts — real PayPal's consent session is similarly
 * ephemeral.
 */

import type { Money } from "@/lib/money";

export interface PendingRevise {
  planId: string;
  planName: string;
  /** The new plan's fixed price; null when it states none (#890). */
  price: Money | null;
}

const MAX_ENTRIES = 500;

const globalForRevise = globalThis as unknown as {
  __paypalEmulatorPendingRevise?: Map<string, PendingRevise>;
};

function store(): Map<string, PendingRevise> {
  return (globalForRevise.__paypalEmulatorPendingRevise ??= new Map());
}

export function rememberPendingRevise(
  subscriptionId: string,
  revise: PendingRevise,
): void {
  const map = store();
  map.set(subscriptionId, revise);
  while (map.size > MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function getPendingRevise(subscriptionId: string): PendingRevise | null {
  return store().get(subscriptionId) ?? null;
}

export function clearPendingRevise(subscriptionId: string): void {
  store().delete(subscriptionId);
}
