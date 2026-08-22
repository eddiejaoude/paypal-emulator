/**
 * Apply orchestration — load the committed catalog, read what an environment
 * currently has, diff, and (for apply) reconcile the difference.
 *
 * Server-only: it exchanges a token and calls the PayPal API client, which
 * routes to the emulator offline and enforces the live-mutation gate. The pure
 * engine it drives (schema/diff/ids) stays framework-free and unit-tested.
 *
 * Environments:
 *   offline — deterministic plan ids; the emulator honors them.
 *   sandbox — PayPal assigns plan ids; apply captures them in the lockfile
 *             (paypal.catalog.lock.json) so the resolver and drift can map
 *             logical keys to real ids.
 *   live    — not enabled (no revision flow / CI safeguards yet).
 *
 * A price change applies in place (update-pricing-schemes); an immutable change
 * is detected and refuses to apply.
 */

import "server-only";

import { getMode, type StudioMode } from "@/lib/env";
import {
  getPayPalToken,
  createPayPalProduct,
  createPayPalPlan,
  updatePayPalPlanPricing,
  fetchPayPalProducts,
  fetchCatalogPlans,
} from "@/lib/paypal-api";
import {
  normalizeCatalog,
  type NormalizedCatalog,
  type NormalizedPlan,
  type NormalizedProduct,
} from "@/lib/catalog/schema";
import {
  diffCatalog,
  type CatalogDiff,
  type LiveState,
  type ResolveTargetId,
} from "@/lib/catalog/diff";
import { offlinePlanId } from "@/lib/catalog/ids";
import {
  readLockfile,
  writeLockfile,
  getPlanId,
  setPlanId,
  type Lockfile,
} from "@/lib/catalog/lockfile";
import catalog from "@/paypal.catalog";

/** The environments catalog apply supports. */
export type CatalogEnv = "offline" | "sandbox";

export class CatalogEnvError extends Error {
  constructor(mode: StudioMode) {
    super(
      `Catalog apply supports offline and sandbox. Studio is running in ` +
        `"${mode}" mode; live apply is not enabled (it needs the revision flow ` +
        `and CI safeguards from a later phase).`,
    );
    this.name = "CatalogEnvError";
  }
}

/** Map a plan key + currency to its target id in the given environment. */
function buildResolver(mode: StudioMode, lock: Lockfile): ResolveTargetId {
  if (mode === "offline") {
    return (planKey, currency) => offlinePlanId(planKey, currency);
  }
  if (mode === "sandbox") {
    // "" means "not recorded yet" → the diff treats it as a create.
    return (planKey, currency) =>
      getPlanId(lock, "sandbox", `${planKey}@${currency}`) ?? "";
  }
  throw new CatalogEnvError(mode);
}

function loadDesired(): NormalizedCatalog {
  return normalizeCatalog(catalog);
}

async function loadLive(token: string): Promise<LiveState> {
  const [products, plans] = await Promise.all([
    fetchPayPalProducts(token),
    fetchCatalogPlans(token),
  ]);
  return { products, plans };
}

export interface CatalogPlanResult {
  mode: StudioMode;
  diff: CatalogDiff;
  /** What the environment actually has right now (for display). */
  live: LiveState;
}

/** Dry run — compute the diff without writing anything. */
export async function planCatalog(): Promise<CatalogPlanResult> {
  const mode = await getMode();
  if (mode === "live") throw new CatalogEnvError(mode);
  const lock = await readLockfile();
  const resolve = buildResolver(mode, lock);
  const token = await getPayPalToken();
  const desired = loadDesired();
  const live = await loadLive(token);
  return { mode, diff: diffCatalog(desired, live, resolve), live };
}

export interface AppliedChange {
  action: "create-product" | "create-plan" | "update-price";
  key: string;
  id: string;
}

export interface CatalogApplyResult {
  mode: StudioMode;
  diff: CatalogDiff;
  applied: AppliedChange[];
  /** True when nothing was written because an immutable change blocks apply. */
  blocked: boolean;
}

/** Apply the diff: create products, create plans, update prices. */
export async function applyCatalog(): Promise<CatalogApplyResult> {
  const mode = await getMode();
  if (mode === "live") throw new CatalogEnvError(mode);
  let lock = await readLockfile();
  const resolve = buildResolver(mode, lock);
  const token = await getPayPalToken();
  const desired = loadDesired();
  const live = await loadLive(token);
  const diff = diffCatalog(desired, live, resolve);

  // A single immutable change blocks the whole apply — better to reconcile
  // nothing than to half-apply and leave the catalog and environment in
  // disagreement. The developer resolves it before re-running.
  if (diff.blocked) {
    return { mode, diff, applied: [], blocked: true };
  }

  const productsByKey = new Map<string, NormalizedProduct>(
    desired.products.map((p) => [p.key, p]),
  );
  const plansByKey = new Map<string, NormalizedPlan>(
    desired.plans.map((p) => [p.key, p]),
  );

  const applied: AppliedChange[] = [];
  let lockChanged = false;

  // Products first — a plan-create references its product_id.
  for (const change of diff.changes) {
    if (change.kind !== "product-create") continue;
    const product = productsByKey.get(change.key);
    if (!product) continue;
    await createPayPalProduct(token, {
      id: product.id,
      name: product.name,
      description: product.description,
      type: product.type,
      category: product.category,
    });
    applied.push({
      action: "create-product",
      key: product.key,
      id: product.id,
    });
  }

  // Then plans.
  for (const change of diff.changes) {
    if (change.kind === "plan-create") {
      const plan = plansByKey.get(change.key);
      if (!plan) continue;
      const { id } = await createPayPalPlan(token, {
        // Offline honors our deterministic id; sandbox lets PayPal assign one.
        ...(mode === "offline" ? { id: change.id } : {}),
        productId: plan.productId,
        name: plan.name,
        description: plan.description,
        currency: plan.currency,
        price: plan.price,
        interval: plan.interval,
        intervalCount: plan.intervalCount,
        ...(plan.trial ? { trial: plan.trial } : {}),
      });
      applied.push({ action: "create-plan", key: plan.key, id });
      // Record the PayPal-assigned id for sandbox (offline is deterministic).
      if (mode === "sandbox") {
        lock = setPlanId(lock, "sandbox", plan.key, id);
        lockChanged = true;
      }
    } else if (change.kind === "plan-price-update") {
      const plan = plansByKey.get(change.key);
      if (!plan) continue;
      await updatePayPalPlanPricing(token, change.id, {
        price: plan.price,
        currency: plan.currency,
        hasTrial: Boolean(plan.trial),
      });
      applied.push({ action: "update-price", key: plan.key, id: change.id });
    }
  }

  if (lockChanged) await writeLockfile(lock);

  return { mode, diff, applied, blocked: false };
}
