/**
 * Runtime id resolution — how the app turns a logical catalog key into the
 * PayPal id for the environment it's running in, with the least ceremony:
 *
 *   import { planId } from "@/lib/catalog";
 *   const id = await planId("pro-monthly", "USD");
 *
 * Offline the id is a pure function of the key (no lockfile, survives resets).
 * Sandbox reads the PayPal-assigned id from paypal.catalog.lock.json. Live is
 * not enabled yet and throws a directed error rather than guessing.
 *
 * Server-side: resolution consults the current mode (which reads Studio's
 * persisted data source), so call it from Server Components / Actions.
 */

import "server-only";

import { getMode } from "@/lib/env";
import { offlinePlanId, productIdForKey } from "@/lib/catalog/ids";
import { readLockfile, getPlanId } from "@/lib/catalog/lockfile";

/** Resolve a plan key + currency to its PayPal plan id for the current mode. */
export async function planId(
  planKey: string,
  currency: string,
): Promise<string> {
  const mode = await getMode();
  const key = `${planKey}@${currency}`;

  if (mode === "offline") return offlinePlanId(planKey, currency);

  if (mode === "live") {
    throw new Error(
      `planId("${planKey}", "${currency}") is not available in live — live ` +
        `apply is not enabled. Use offline or sandbox.`,
    );
  }

  // Sandbox: the id was captured by `catalog:apply -- sandbox`.
  const id = getPlanId(await readLockfile(), "sandbox", key);
  if (!id) {
    throw new Error(
      `No sandbox id for ${key} yet. Run: npm run catalog:apply -- sandbox`,
    );
  }
  return id;
}

/**
 * Resolve a product key to its PayPal product id. Environment-independent:
 * product ids are set explicitly on create, so the derived id is the same
 * everywhere.
 */
export function productId(key: string): string {
  return productIdForKey(key);
}
