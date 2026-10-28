/**
 * The diff engine — compares the desired catalog against an environment's live
 * state and classifies every difference. Pure and framework-free: apply feeds
 * it live state fetched over the API, the tests feed it hand-built state.
 *
 * The classification encodes the PayPal constraints that make this a
 * reconcile, not a sync:
 *   • price, name and description change in place on an existing plan —
 *     price via update-pricing-schemes, the other two via
 *     PATCH /v1/billing/plans/{id};
 *   • an interval, trial or product change is IMMUTABLE — it can't be applied,
 *     only revised into a new plan, so it's flagged as blocking rather than
 *     silently recreating and stranding subscribers;
 *   • a plan PayPal no longer holds as ACTIVE is drift as well. The catalog
 *     declares a sellable plan, so apply reactivates it instead of reporting
 *     "up to date" for a plan nobody can subscribe to.
 */

import type { BillingInterval } from "@/types";
import type { NormalizedCatalog, NormalizedPlan } from "@/lib/catalog/schema";
import { isOfflinePlanId } from "@/lib/catalog/ids";
import { formatWireValue, toMinorUnits, type Money } from "@/lib/money";

// ─── Live state (what an environment currently has) ──────────────────────────

export interface LiveProduct {
  id: string;
  name: string;
}

export interface LivePlan {
  id: string;
  name: string;
  /**
   * The plan's description, when the API reported one. Absent means "not
   * reported", not "empty" — the diff only compares a description it was
   * actually given, so a source that omits the field never reads as drift.
   */
  description?: string;
  status: string;
  /**
   * The REGULAR cycle's fixed price, or null when PayPal states none (a
   * tiered or volume plan): never 0 USD, which the diff would then report
   * as a price PayPal holds (#890).
   */
  price: Money | null;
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
  /** Mutable plan metadata (name / description), applied via PATCH. */
  | "plan-update"
  /** A live plan PayPal doesn't hold as ACTIVE, reactivated on apply. */
  | "plan-activate"
  | "plan-immutable-block"
  | "noop";

/**
 * Which summary bucket each kind counts in — the single place that decides
 * whether a new kind reads as "to create", "to change" or "blocked", so the
 * counts, `hasPendingWork`, and the dashboard's drift wording can never
 * disagree about a kind.
 */
const CHANGE_BUCKET: Record<
  ChangeKind,
  "create" | "update" | "blocked" | "noop"
> = {
  "product-create": "create",
  "plan-create": "create",
  "plan-price-update": "update",
  "plan-update": "update",
  "plan-activate": "update",
  "plan-immutable-block": "blocked",
  noop: "noop",
};

/** True for a change applied in place, to a resource that already exists. */
export function isUpdateKind(kind: ChangeKind): boolean {
  return CHANGE_BUCKET[kind] === "update";
}

/** One mutable plan field that has moved, carried on plan-update. */
export interface PlanFieldChange {
  field: "name" | "description";
  from: string;
  to: string;
}

export interface Change {
  kind: ChangeKind;
  resource: "product" | "plan";
  /** Logical key — product key, or "<planKey>@<CUR>". */
  key: string;
  /** Target PayPal id (the id we will create/update). */
  id: string;
  summary: string;
  detail?: string;
  /**
   * Price move, on plan-price-update. `from` is null when the live plan
   * states no fixed price, so there is no amount it moves from.
   */
  from?: number | null;
  to?: number;
  currency?: string;
  /** The mutable fields to PATCH, on plan-update. */
  fields?: PlanFieldChange[];
  /** The status PayPal currently holds, on plan-activate. */
  liveStatus?: string;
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

/** An immutable difference: why it's blocked, and what to do about it. */
interface ImmutableBlock {
  reason: string;
  detail: string;
}

const REVISE_DETAIL =
  "PayPal locks this field after creation. Applying would strand current " +
  "subscribers. Revise into a new plan instead (a later phase).";

const PRODUCT_MOVE_DETAIL =
  "A plan's product is fixed at creation: PATCH can't move it and PayPal has " +
  "no re-parent call. Point the plan back at its original product, or declare " +
  "a new plan under the new product: current subscribers stay on the old one.";

function planImmutableBlock(
  desired: NormalizedPlan,
  live: LivePlan,
): ImmutableBlock | null {
  if (
    desired.interval !== live.interval ||
    desired.intervalCount !== live.intervalCount
  ) {
    return {
      reason:
        `billing interval ${live.intervalCount}× ${live.interval} → ` +
        `${desired.intervalCount}× ${desired.interval}`,
      detail: REVISE_DETAIL,
    };
  }
  // Only when the API told us which product the plan belongs to: a source that
  // omits product_id (a plan row stored before that column existed, whichever
  // list it is read from) must not read as a move.
  if (live.productId && live.productId !== desired.productId) {
    return {
      reason: `product ${live.productId} → ${desired.productId}`,
      detail: PRODUCT_MOVE_DETAIL,
    };
  }
  const desiredTrial = desired.trial;
  const liveTrial = live.trial;
  if (Boolean(desiredTrial) !== Boolean(liveTrial)) {
    return {
      reason: desiredTrial ? "a trial was added" : "the trial was removed",
      detail: REVISE_DETAIL,
    };
  }
  // Prices compare in the currency's minor units, the same rule as the
  // regular price below: the live trial was parsed back from PayPal's
  // decimal string, so float equality is the wrong question (#839).
  if (
    desiredTrial &&
    liveTrial &&
    (desiredTrial.days !== liveTrial.days ||
      toMinorUnits(desiredTrial.price, desired.currency) !==
        toMinorUnits(liveTrial.price, desired.currency))
  ) {
    return {
      reason:
        `trial ${liveTrial.days}d @ ${formatWireValue(liveTrial.price, desired.currency)} → ` +
        `${desiredTrial.days}d @ ${formatWireValue(desiredTrial.price, desired.currency)}`,
      detail: REVISE_DETAIL,
    };
  }
  return null;
}

/** The mutable metadata that has moved — PayPal PATCHes name and description. */
function planFieldChanges(
  desired: NormalizedPlan,
  live: LivePlan,
): PlanFieldChange[] {
  const fields: PlanFieldChange[] = [];
  if (desired.name !== live.name) {
    fields.push({ field: "name", from: live.name, to: desired.name });
  }
  // An unreported description is unknown, so it can't be drift.
  if (
    live.description !== undefined &&
    desired.description !== live.description
  ) {
    fields.push({
      field: "description",
      from: live.description,
      to: desired.description,
    });
  }
  return fields;
}

/** "name" / "name and description" — how a plan-update reads in one line. */
function fieldList(fields: PlanFieldChange[]): string {
  const [only] = fields;
  return fields.length === 1 && only
    ? only.field
    : fields.map((f) => f.field).join(" and ");
}

/**
 * Diff a normalized catalog against live state. `resolveTargetId` maps each
 * plan to the id it should occupy in this environment (offline: deterministic;
 * sandbox: the lockfile).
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
        summary: `product ${product.key}: up to date`,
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

  // Plans — create / in-place update(s) / immutable-block / no-op.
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
        detail: `${formatWireValue(plan.price, plan.currency)} ${plan.currency} / ${plan.intervalCount}× ${plan.interval}${plan.trial ? ` · ${plan.trial.days}-day trial` : ""}`,
        to: plan.price,
        currency: plan.currency,
      });
      continue;
    }

    const immutable = planImmutableBlock(plan, liveP);
    if (immutable) {
      changes.push({
        kind: "plan-immutable-block",
        resource: "plan",
        key: plan.key,
        id,
        summary: `plan ${plan.key} needs a revision`,
        reason: immutable.reason,
        detail: immutable.detail,
      });
      continue;
    }

    // A plan can differ in several mutable ways at once (renamed AND
    // deactivated AND repriced), and each is a separate API call, so each is
    // its own change. Activation goes first: apply then patches and reprices a
    // plan that is already sellable again.
    const before = changes.length;

    if (liveP.status !== "ACTIVE") {
      changes.push({
        kind: "plan-activate",
        resource: "plan",
        key: plan.key,
        id,
        summary: `activate plan ${plan.key} (${liveP.status} here)`,
        liveStatus: liveP.status,
        detail:
          "The catalog declares a sellable plan, but PayPal holds this one " +
          `as ${liveP.status}: no new subscription can be created against ` +
          "it. Apply reactivates it (same id, same subscribers).",
      });
    }

    const fields = planFieldChanges(plan, liveP);
    if (fields.length > 0) {
      changes.push({
        kind: "plan-update",
        resource: "plan",
        key: plan.key,
        id,
        summary: `update ${fieldList(fields)} of ${plan.key}`,
        fields,
        detail: fields
          .map((f) => `${f.field}: "${f.from}" → "${f.to}"`)
          .join(" · "),
      });
    }

    // A live plan that states no fixed price (a tiered or volume plan) does
    // not hold the declared one, so it is a price to set rather than a match
    // or a 0 to move from (#890).
    const livePrice = liveP.price;
    if (
      livePrice === null ||
      toMinorUnits(plan.price, plan.currency) !==
        toMinorUnits(livePrice.amount, plan.currency)
    ) {
      changes.push({
        kind: "plan-price-update",
        resource: "plan",
        key: plan.key,
        id,
        summary: `update price of ${plan.key}`,
        from: livePrice?.amount ?? null,
        to: plan.price,
        currency: plan.currency,
        detail: `${livePrice ? formatWireValue(livePrice.amount, plan.currency) : "no fixed price"} → ${formatWireValue(plan.price, plan.currency)} ${plan.currency} (same id)`,
      });
    }

    if (changes.length === before) {
      changes.push({
        kind: "noop",
        resource: "plan",
        key: plan.key,
        id,
        summary: `plan ${plan.key}: up to date`,
      });
    }
  }

  // Orphaned = live plans this catalog minted before but no longer describes.
  const orphaned = live.plans.filter(
    (p) => isOfflinePlanId(p.id) && !targetPlanIds.has(p.id),
  );

  const summary = {
    create: 0,
    update: 0,
    blocked: 0,
    noop: 0,
    orphaned: orphaned.length,
  };
  for (const change of changes) summary[CHANGE_BUCKET[change.kind]]++;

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
