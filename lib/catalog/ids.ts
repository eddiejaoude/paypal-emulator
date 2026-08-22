/**
 * Deterministic id derivation — the answer to "the same logical plan has a
 * different PayPal id in every environment."
 *
 * Two ids are computable as pure functions of the catalog key, so they need no
 * lockfile and survive a database reset or a fresh clone:
 *
 *   • Product ids — PayPal lets us SET the product id on create
 *     (POST /v1/catalogs/products accepts an optional `id`), so we derive a
 *     stable id from the key and use the SAME id in offline, sandbox, and live.
 *     Products drop out of the id-mapping problem entirely.
 *
 *   • Offline plan ids — PayPal generates plan ids (create ignores any id you
 *     send), so sandbox/live ids must be captured in a lockfile (a later
 *     phase). Offline is Studio's own emulator, so there we derive the id and
 *     the emulator honors it — making offline reproducible with zero shared
 *     state.
 *
 * Framework-free: imported by the pure engine, the apply path, and the runtime
 * resolver alike.
 */

import { CatalogError } from "@/lib/catalog/errors";

/** PayPal product types accepted on create. */
export const PRODUCT_TYPES = ["PHYSICAL", "DIGITAL", "SERVICE"] as const;

/**
 * PayPal's documented constraint on a caller-supplied product id is length
 * only: 6–50 characters (the reference describes it as a SKU; system-generated
 * ids get a PROD- prefix). We keep a deliberately conservative alphabet —
 * uppercase letters, digits, and underscores — so the derived id is stable,
 * readable, and can never collide with the PROD- namespace (dashes map to
 * underscores).
 */
const PRODUCT_ID_PATTERN = /^[A-Z0-9_]{6,50}$/;

/**
 * Derive the PayPal product id for a catalog key: uppercase, and any character
 * outside [A-Z0-9_] becomes "_" (so "tier2-pro" → "TIER2_PRO"). Throws
 * CatalogError (fixable message) when the result can't satisfy the rules, so
 * the developer learns at author time rather than mid-apply.
 */
export function productIdForKey(key: string): string {
  const id = key.toUpperCase().replace(/[^A-Z0-9_]/g, "_");
  if (id.length < 6) {
    throw new CatalogError(
      `Product key "${key}" becomes "${id}", which is shorter than PayPal's ` +
        `6-character minimum for a product id. Use a longer key.`,
    );
  }
  if (id.length > 50) {
    throw new CatalogError(
      `Product key "${key}" becomes a product id longer than PayPal's ` +
        `50-character limit. Use a shorter key.`,
    );
  }
  if (!PRODUCT_ID_PATTERN.test(id)) {
    throw new CatalogError(
      `Product key "${key}" cannot be turned into a valid PayPal product id ` +
        `(letters/digits, mapped to [A-Z0-9_]). Rename it.`,
    );
  }
  return id;
}

/** Prefix marking a plan id as an offline, deterministically-derived one. */
export const OFFLINE_PLAN_PREFIX = "P-OFFLINE-";

/**
 * The deterministic offline plan id for a plan key + currency, e.g.
 * ("pro-monthly", "USD") → "P-OFFLINE-PRO_MONTHLY-USD". Because it's a pure
 * function of inputs the app already knows, the resolver returns it without a
 * lockfile, and re-applying (or applying on another machine) yields the same id.
 */
export function offlinePlanId(planKey: string, currency: string): string {
  const key = planKey.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  return `${OFFLINE_PLAN_PREFIX}${key}-${currency.toUpperCase()}`;
}

/** True if an id was minted by offlinePlanId — i.e. this catalog manages it. */
export function isOfflinePlanId(id: string): boolean {
  return id.startsWith(OFFLINE_PLAN_PREFIX);
}
