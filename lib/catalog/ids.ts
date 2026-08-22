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
 * PayPal's documented constraint on a caller-supplied product id: 6–50 chars,
 * uppercase letters and underscores, and not the reserved PROD- prefix. We map
 * a catalog key into that shape deterministically.
 *
 * NOTE: the pattern is per PayPal's published reference and is stricter than
 * some accounts enforce in practice — worth re-checking against a real sandbox
 * create before relaxing it. Keeping to the documented pattern is the safe
 * default.
 */
const PRODUCT_ID_PATTERN = /^[A-Z_]{6,50}$/;

/**
 * Derive the PayPal product id for a catalog key: uppercase, and any character
 * outside [A-Z_] becomes "_". Throws CatalogError (fixable message) when the
 * result can't satisfy PayPal's rules, so the developer learns at author time
 * rather than mid-apply.
 */
export function productIdForKey(key: string): string {
  const id = key.toUpperCase().replace(/[^A-Z_]/g, "_");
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
        `(needs letters, mapped to [A-Z_]). Rename it.`,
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
