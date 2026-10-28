/**
 * Apply orchestration — load the committed catalog, read what an environment
 * currently has, diff, and (for apply) reconcile the difference.
 *
 * Server-only: it exchanges a token and calls the PayPal API client, which
 * routes to the emulator offline. The pure engine it drives (schema/diff/ids)
 * stays framework-free and unit-tested.
 *
 * Environments:
 *   offline — deterministic plan ids; the emulator honors them.
 *   sandbox — PayPal assigns plan ids; apply captures them in the lockfile
 *             (paypal.catalog.lock.json) so the resolver and drift can map
 *             logical keys to real ids.
 *
 * Price, name and description apply in place (update-pricing-schemes / PATCH),
 * a plan PayPal no longer holds as ACTIVE is reactivated, and an immutable
 * change is detected and refuses to apply.
 */

import "server-only";

import { getMode, type PayPalEmulatorMode } from "@/lib/env";
import {
  getPayPalToken,
  createPayPalProduct,
  createPayPalPlan,
  updatePayPalPlanPricing,
  updatePayPalPlanDetails,
  activatePayPalPlan,
  fetchPayPalProducts,
  fetchCatalogPlans,
  fetchCatalogPlanById,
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
  sandboxSlot,
  setPlanId,
  type Lockfile,
} from "@/lib/catalog/lockfile";
import { activeProfileIdSync } from "@/lib/state-store";
import { loadCatalogInput } from "@/lib/catalog/load";

/**
 * Map a plan key + currency to its target id in the given environment.
 *
 * `slot` is the ACTIVE profile's lockfile slot, not a shared "sandbox" one:
 * plan ids belong to the PayPal app that assigned them, so resolving another
 * profile's ids under this profile's token is how an apply came to recreate
 * and overwrite them (see `sandboxSlot`).
 */
function buildResolver(
  mode: PayPalEmulatorMode,
  lock: Lockfile,
  slot: string,
): ResolveTargetId {
  if (mode === "offline") {
    return (planKey, currency) => offlinePlanId(planKey, currency);
  }
  // "" means "not recorded yet" → the diff treats it as a create.
  return (planKey, currency) =>
    getPlanId(lock, slot, `${planKey}@${currency}`) ?? "";
}

async function loadDesired(): Promise<NormalizedCatalog> {
  const { catalog } = await loadCatalogInput();
  return normalizeCatalog(catalog);
}

async function loadLive(token: string): Promise<LiveState> {
  const [products, plans] = await Promise.all([
    fetchPayPalProducts(token),
    fetchCatalogPlans(token),
  ]);
  return { products, plans };
}

/**
 * Sandbox only: a lockfile-recorded plan id that is absent from the paginated
 * list is double-checked with a direct GET before the diff runs. The list
 * truncates (MAX_PAGES); mistaking a listed-but-truncated plan for "missing"
 * would create a duplicate AND overwrite its lockfile entry.
 */
async function reconcileLockedPlans(
  mode: PayPalEmulatorMode,
  lock: Lockfile,
  slot: string,
  desired: NormalizedCatalog,
  live: LiveState,
  token: string,
): Promise<void> {
  if (mode !== "sandbox") return;
  const listed = new Set(live.plans.map((p) => p.id));
  const unlisted = desired.plans
    .map((p) => getPlanId(lock, slot, p.key))
    .filter((id): id is string => Boolean(id) && !listed.has(id!));
  if (unlisted.length === 0) return;
  const fetched = await Promise.all(
    unlisted.map((id) => fetchCatalogPlanById(token, id)),
  );
  for (const plan of fetched) {
    if (plan) live.plans.push(plan);
  }
}

export interface CatalogPlanResult {
  mode: PayPalEmulatorMode;
  diff: CatalogDiff;
  /** What the environment actually has right now (for display). */
  live: LiveState;
}

/**
 * Dry run — compute the diff without writing anything.
 *
 * LOCAL READS FIRST, then the token. Both `readLockfile` and `loadDesired`
 * resolve a path an environment variable may override, and a refused
 * override has to be answered before anything leaves the machine (#255) —
 * the token exchange is a POST to /v1/oauth2/token, so it counts. It also
 * decides which sentence the developer reads: with no stored profile
 * `getPayPalToken` throws about credentials, and a blank
 * PAYPAL_EMULATOR_CATALOG_FILE behind it would never be mentioned. Deliberately
 * sequential rather than a `Promise.all`: parallelising these two starts the
 * outbound request before the local check can refuse it.
 */
export async function planCatalog(): Promise<CatalogPlanResult> {
  const mode = await getMode();
  const lock = await readLockfile();
  const slot = sandboxSlot(activeProfileIdSync());
  const resolve = buildResolver(mode, lock, slot);
  const desired = await loadDesired();
  const token = await getPayPalToken();
  const live = await loadLive(token);
  await reconcileLockedPlans(mode, lock, slot, desired, live, token);
  return { mode, diff: diffCatalog(desired, live, resolve), live };
}

export interface AppliedChange {
  action:
    | "create-product"
    | "create-plan"
    | "update-price"
    | "update-details"
    | "activate-plan";
  key: string;
  id: string;
}

export interface CatalogApplyResult {
  mode: PayPalEmulatorMode;
  diff: CatalogDiff;
  applied: AppliedChange[];
  /** True when nothing was written because an immutable change blocks apply. */
  blocked: boolean;
}

/**
 * Apply the diff: create products and plans, reactivate, patch metadata,
 * update prices.
 *
 * Every create carries a DERIVED PayPal-Request-Id (`catalog:product:<id>` /
 * `catalog:plan:<key>`) instead of the random one paypalRequest would mint.
 * The random key is per-call, so it only dedupes retries INSIDE one call; a
 * derived key also dedupes across calls, which is the failure that matters
 * here — a create that succeeded but whose id never reached the lockfile is
 * re-attempted by the next apply, and must return the original plan rather
 * than mint a permanent duplicate.
 *
 * Local reads come before the token exchange, for the reason `planCatalog`
 * above states: a refused path override must be answered before the first
 * outbound request, not after it.
 */
export async function applyCatalog(): Promise<CatalogApplyResult> {
  const mode = await getMode();
  let lock = await readLockfile();
  // One slot for the whole apply: the profile that is active as it starts is
  // the app every id below will have been assigned by.
  const slot = sandboxSlot(activeProfileIdSync());
  const resolve = buildResolver(mode, lock, slot);
  const desired = await loadDesired();
  const token = await getPayPalToken();
  const live = await loadLive(token);
  await reconcileLockedPlans(mode, lock, slot, desired, live, token);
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

  // Products first — a plan-create references its product_id.
  for (const change of diff.changes) {
    if (change.kind !== "product-create") continue;
    const product = productsByKey.get(change.key);
    if (!product) continue;
    await createPayPalProduct(
      token,
      {
        id: product.id,
        name: product.name,
        description: product.description,
        type: product.type,
        category: product.category,
      },
      `catalog:product:${product.id}`,
    );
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
      const { id } = await createPayPalPlan(
        token,
        {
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
        },
        `catalog:plan:${plan.key}`,
      );
      applied.push({ action: "create-plan", key: plan.key, id });
      // Record the PayPal-assigned id under the ACTIVE profile's slot for
      // sandbox (offline is deterministic). Persisted IMMEDIATELY, not at the
      // end: if a later create fails, the ids PayPal already assigned must not
      // be lost — an unrecorded id means the next apply re-creates that plan
      // as a permanent duplicate.
      if (mode === "sandbox") {
        lock = setPlanId(lock, slot, plan.key, id);
        await writeLockfile(lock);
      }
    } else if (change.kind === "plan-activate") {
      const plan = plansByKey.get(change.key);
      if (!plan) continue;
      await activatePayPalPlan(token, change.id);
      applied.push({ action: "activate-plan", key: plan.key, id: change.id });
    } else if (change.kind === "plan-update") {
      const plan = plansByKey.get(change.key);
      if (!plan || !change.fields) continue;
      await updatePayPalPlanDetails(token, change.id, change.fields);
      applied.push({ action: "update-details", key: plan.key, id: change.id });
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

  return { mode, diff, applied, blocked: false };
}
