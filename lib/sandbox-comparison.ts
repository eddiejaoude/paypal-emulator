/** Maximum profiles checked or synced concurrently by an all-sandbox action. */
export const ALL_SANDBOX_CONCURRENCY = 2;

import type { TransactionSearchFilters } from "@/lib/transaction-filters";
import { documentedTransactionStatus } from "@/lib/transaction-status";
import type { BillingPlan, PaymentTransaction, WebhookEndpoint } from "@/types";

export const COMPARISON_STATES = [
  "in-sync",
  "local-behind",
  "local-only",
  "different",
  "not-comparable",
  "not-checked",
  "check-failed",
] as const;

export type ComparisonState = (typeof COMPARISON_STATES)[number];

export const COMPARISON_LABELS: Record<ComparisonState, string> = {
  "in-sync": "In sync",
  "local-behind": "Local behind",
  "local-only": "Local only",
  different: "Different",
  "not-comparable": "Not comparable",
  "not-checked": "Not checked",
  "check-failed": "Check failed",
};

export interface ComparableCollectionResult {
  state: Exclude<
    ComparisonState,
    "not-comparable" | "not-checked" | "check-failed"
  >;
  localCount: number;
  remoteCount: number;
  localOnly: number;
  remoteOnly: number;
  different: number;
}

type ComparableRecord = Readonly<Record<string, unknown>> & { id: string };

/**
 * Compare two resource collections by their stable ids and mapped fields.
 * Different wins when a shared identity changed; otherwise an asymmetric set
 * says which side has rows. A mixed add/remove is Different because neither
 * one directional label can describe it honestly.
 */
export function classifyComparable<T extends ComparableRecord>(
  local: readonly T[],
  remote: readonly T[],
): ComparableCollectionResult {
  const localById = new Map(local.map((item) => [item.id, item]));
  const remoteById = new Map(remote.map((item) => [item.id, item]));
  let localOnly = 0;
  let remoteOnly = 0;
  let different = 0;

  for (const [id, localItem] of localById) {
    const remoteItem = remoteById.get(id);
    if (!remoteItem) {
      localOnly += 1;
      continue;
    }
    if (stableValue(localItem) !== stableValue(remoteItem)) different += 1;
  }
  for (const id of remoteById.keys()) {
    if (!localById.has(id)) remoteOnly += 1;
  }

  const state =
    different > 0 || (localOnly > 0 && remoteOnly > 0)
      ? "different"
      : remoteOnly > 0
        ? "local-behind"
        : localOnly > 0
          ? "local-only"
          : "in-sync";
  return {
    state,
    localCount: local.length,
    remoteCount: remote.length,
    localOnly,
    remoteOnly,
    different,
  };
}

function stableValue(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableValue).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, child]) => child !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  return `{${entries
    .map(([key, child]) => `${JSON.stringify(key)}:${stableValue(child)}`)
    .join(",")}}`;
}

export function comparableTransaction(
  transaction: PaymentTransaction,
): ComparableRecord {
  return {
    id: transaction.id,
    transactionId: transaction.transactionId,
    eventCode: transaction.eventCode,
    status: transaction.status,
    amount: transaction.amount,
    currency: transaction.currency,
    fee: transaction.fee,
    customer: transaction.customer,
    customerName: transaction.customerName,
    createdAt: transaction.createdAt,
    updatedAt: transaction.updatedAt,
    paypalReferenceId: transaction.paypalReferenceId,
    paypalReferenceType: transaction.paypalReferenceType,
  };
}

export function comparablePlan(plan: BillingPlan): ComparableRecord {
  return {
    id: plan.id,
    productId: plan.productId,
    name: plan.name,
    description: plan.description,
    price: plan.price,
    currency: plan.currency,
    interval: plan.interval,
    intervalCount: plan.intervalCount,
    status: plan.status,
    createdAt: plan.createdAt,
    trial: plan.trial,
  };
}

export function comparableWebhookEndpoint(
  endpoint: WebhookEndpoint,
): ComparableRecord {
  return {
    id: endpoint.id,
    url: endpoint.url,
    events: [...endpoint.events].sort(),
  };
}

/**
 * Keep local transaction rows inside the exact window and filters sent remotely.
 * The status filter maps through the same table the sync wrote `status` with;
 * a code that table does not document keeps no rows rather than falling back
 * to the sync's PENDING default.
 */
export function transactionsInComparisonScope(
  transactions: readonly PaymentTransaction[],
  scope: {
    days: number;
    filters: TransactionSearchFilters;
    checkedAt: string;
  },
): PaymentTransaction[] {
  const start =
    new Date(scope.checkedAt).getTime() - Math.max(1, scope.days) * 86_400_000;
  return transactions.filter((transaction) => {
    const created = new Date(transaction.createdAt).getTime();
    if (!Number.isFinite(created) || created < start) return false;
    if (
      scope.filters.status &&
      transaction.status !== documentedTransactionStatus(scope.filters.status)
    ) {
      return false;
    }
    if (scope.filters.type && transaction.eventCode !== scope.filters.type) {
      return false;
    }
    if (
      scope.filters.currency &&
      transaction.currency !== scope.filters.currency
    ) {
      return false;
    }
    return true;
  });
}
