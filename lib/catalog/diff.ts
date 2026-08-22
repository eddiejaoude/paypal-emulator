/**
 * The diff engine — compares the desired catalog against an environment's live
 * state and classifies every difference. Pure and framework-free: apply feeds
 * it live state fetched over the API, the tests feed it hand-built state.
 *
 * The classification encodes the two PayPal constraints that make this a
 * reconcile, not a sync:
 *   • a price change on an existing plan is applied in place (mutable)
 *   • an interval or trial change is IMMUTABLE — it can't be applied, only
 *     revised into a new plan, so it's flagged as blocking rather than
 *     silently recreating and stranding subscribers.
 */

import type { BillingInterval } from "@/types";
import type { NormalizedCatalog, NormalizedPlan } from "@/lib/catalog/schema";
import { isOfflinePlanId } from "@/lib/catalog/ids";

// ─── Live state (what an environment currently has) ──────────────────────────

export interface LiveProduct {
  id: string;
  name: string;
}

export interface LivePlan {
  id: string;
  name: string;
  status: string;
  price: number;
  currency: string;
  interval: BillingInterval;
  intervalCount: number;
  trial?: { days: number; price: number };
  /** The product this plan belongs to, when the API reports it (used by pull). */
  productId?: string;
}

export interface LiveState {
  products: LiveProduct[];
  plans: LivePlan[];
}

// ─── Changes ─────────────────────────────────────────────────────────────────

export type ChangeKind =
  | "product-create"
  | "plan-create"
  | "plan-price-update"
  | "plan-immutable-block"
  | "noop";

export interface Change {
  kind: ChangeKind;
  resource: "product" | "plan";
  /** Logical key — product key, or "<planKey>@<CUR>". */
  key: string;
  /** Target PayPal id (the id we will create/update). */
  id: string;
  summary: string;
  detail?: string;
  /** Price move, on plan-price-update. */
  from?: number;
  to?: number;
  currency?: string;
  /** Why an immutable change is blocked. */
  reason?: string;
}

export interface CatalogDiff {
  changes: Change[];
  /** Live plans this catalog once managed but no longer describes (e.g. a
   *  removed currency). Left untouched in phases 1–3; surfaced for awareness. */
  orphaned: LivePlan[];
  blocked: boolean;
  summary: {
    create: number;
    update: number;
    blocked: number;
    noop: number;
    orphaned: number;
  };
}

/** Resolves the target PayPal id for a plan in the environment being diffed. */
export type ResolveTargetId = (planKey: string, currency: string) => string;

function money(n: number): string {
  return n.toFixed(2);
}

function planImmutableReason(
  desired: NormalizedPlan,
  live: LivePlan,
): string | null {
  if (
    desired.interval !== live.interval ||
    desired.intervalCount !== live.intervalCount
  ) {
    return (
      `billing interval ${live.intervalCount}× ${live.interval} → ` +
      `${desired.intervalCount}× ${desired.interval}`
    );
  }
  const desiredTrial = desired.trial;
  const liveTrial = live.trial;
  if (Boolean(desiredTrial) !== Boolean(liveTrial)) {
    return desiredTrial ? "a trial was added" : "the trial was removed";
  }
  if (
    desiredTrial &&
    liveTrial &&
    (desiredTrial.days !== liveTrial.days ||
      desiredTrial.price !== liveTrial.price)
  ) {
    return (
      `trial ${liveTrial.days}d @ ${money(liveTrial.price)} → ` +
      `${desiredTrial.days}d @ ${money(desiredTrial.price)}`
    );
  }
  return null;
}

/**
 * Diff a normalized catalog against live state. `resolveTargetId` maps each
 * plan to the id it should occupy in this environment (offline: deterministic;
 * sandbox/live: the lockfile, in a later phase).
 */
export function diffCatalog(
  desired: NormalizedCatalog,
  live: LiveState,
  resolveTargetId: ResolveTargetId,
): CatalogDiff {
  const changes: Change[] = [];
  const liveProductsById = new Map(live.products.map((p) => [p.id, p]));
  const livePlansById = new Map(live.plans.map((p) => [p.id, p]));
  const targetPlanIds = new Set<string>();

  // Products — create when absent. (Name is immutable and description updates
  // are deferred to a later phase, so an existing product is a no-op here.)
  for (const product of desired.products) {
    if (liveProductsById.has(product.id)) {
      changes.push({
        kind: "noop",
        resource: "product",
        key: product.key,
        id: product.id,
        summary: `product ${product.key} — up to date`,
      });
    } else {
      changes.push({
        kind: "product-create",
        resource: "product",
        key: product.key,
        id: product.id,
        summary: `create product ${product.key} (${product.id})`,
      });
    }
  }

  // Plans — create / price-update / immutable-block / no-op.
  for (const plan of desired.plans) {
    const id = resolveTargetId(plan.planKey, plan.currency);
    targetPlanIds.add(id);
    const liveP = livePlansById.get(id);

    if (!liveP) {
      changes.push({
        kind: "plan-create",
        resource: "plan",
        key: plan.key,
        id,
        summary: `create plan ${plan.key}`,
        detail: `${money(plan.price)} ${plan.currency} / ${plan.intervalCount}× ${plan.interval}${plan.trial ? ` · ${plan.trial.days}-day trial` : ""}`,
        to: plan.price,
        currency: plan.currency,
      });
      continue;
    }

    const immutable = planImmutableReason(plan, liveP);
    if (immutable) {
      changes.push({
        kind: "plan-immutable-block",
        resource: "plan",
        key: plan.key,
        id,
        summary: `plan ${plan.key} needs a revision`,
        reason: immutable,
        detail:
          "PayPal locks this field after creation. Applying would strand " +
          "current subscribers — revise into a new plan instead (a later phase).",
      });
      continue;
    }

    if (Math.abs(plan.price - liveP.price) > 0.0001) {
      changes.push({
        kind: "plan-price-update",
        resource: "plan",
        key: plan.key,
        id,
        summary: `update price of ${plan.key}`,
        from: liveP.price,
        to: plan.price,
        currency: plan.currency,
        detail: `${money(liveP.price)} → ${money(plan.price)} ${plan.currency} (same id)`,
      });
      continue;
    }

    changes.push({
      kind: "noop",
      resource: "plan",
      key: plan.key,
      id,
      summary: `plan ${plan.key} — up to date`,
    });
  }

  // Orphaned = live plans this catalog minted before but no longer describes.
  const orphaned = live.plans.filter(
    (p) => isOfflinePlanId(p.id) && !targetPlanIds.has(p.id),
  );

  const summary = {
    create: changes.filter(
      (c) => c.kind === "product-create" || c.kind === "plan-create",
    ).length,
    update: changes.filter((c) => c.kind === "plan-price-update").length,
    blocked: changes.filter((c) => c.kind === "plan-immutable-block").length,
    noop: changes.filter((c) => c.kind === "noop").length,
    orphaned: orphaned.length,
  };

  return {
    changes,
    orphaned,
    blocked: summary.blocked > 0,
    summary,
  };
}

/** True when applying would do real work (creates or updates, ignoring no-ops). */
export function hasPendingWork(diff: CatalogDiff): boolean {
  return diff.summary.create > 0 || diff.summary.update > 0;
}
