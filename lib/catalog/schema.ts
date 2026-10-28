/**
 * Catalog-as-code — the declarative shape a developer commits to their repo,
 * and the normalization that turns it into the flat list of PayPal resources
 * `apply` reconciles against an environment.
 *
 * This module is deliberately framework-free (no `server-only`, no DB, no
 * fetch) so it runs in three places unchanged: the unit tests, the apply
 * orchestration inside PayPal Emulator, and the runtime resolver the app imports.
 *
 * The two shapes:
 *   CatalogInput   — what the developer writes (see paypal.catalog.ts)
 *   Normalized*    — one entry per real PayPal resource. A plan priced in two
 *                    currencies is TWO PayPal plans, because a PayPal plan is
 *                    single-currency; normalization is where that fan-out
 *                    happens, once, so diff/apply never has to think about it.
 */

import type { BillingInterval } from "@/types";
import { productIdForKey, PRODUCT_TYPES } from "@/lib/catalog/ids";
import { CatalogError } from "@/lib/catalog/errors";
import {
  CURRENCY_CODE,
  currencyExponent,
  fitsCurrencyExponent,
} from "@/lib/money";

export { CatalogError };

// ─── Input shape (authored by the developer) ─────────────────────────────────

export interface ProductInput {
  /** Buyer-visible product name. Immutable in PayPal after creation. */
  name: string;
  description?: string;
  /** PayPal product type. Defaults to SERVICE (the common SaaS case). */
  type?: (typeof PRODUCT_TYPES)[number];
  /** PayPal product category, e.g. "SOFTWARE". Optional. */
  category?: string;
}

export interface PlanInput {
  /** Key of the product in `products` this plan belongs to. */
  product: string;
  /** Buyer-visible plan name. Mutable in PayPal. */
  name: string;
  description?: string;
  /** Billing interval. Immutable after creation — changing it needs a revision. */
  interval: { unit: BillingInterval; count?: number };
  /**
   * Price per currency, e.g. `{ USD: 20, EUR: 19 }`. Each currency becomes its
   * own PayPal plan (single-currency), keyed `<planKey>@<CUR>` at runtime.
   * A price carries no more decimal places than its currency allows: two for
   * most, none for HUF, JPY and TWD (`{ JPY: 3000 }`).
   */
  prices: Record<string, number>;
  /**
   * Optional trial: a first billing cycle of `days` at `price` (0 = free),
   * before the regular price kicks in. Trial structure is immutable. The
   * price is shared by every currency in `prices`, so it must fit each one.
   */
  trial?: { days: number; price?: number };
}

export interface CatalogInput {
  products: Record<string, ProductInput>;
  plans: Record<string, PlanInput>;
}

/**
 * Identity helper that gives the authored catalog its type (editor autocomplete
 * + compile errors on typos), and runs the cheap structural checks that are
 * better caught at author time than mid-apply. Heavier validation lives in
 * `normalizeCatalog`, which apply always calls.
 */
export function defineCatalog<const T extends CatalogInput>(catalog: T): T {
  for (const [key, plan] of Object.entries(catalog.plans)) {
    if (!catalog.products[plan.product]) {
      throw new CatalogError(
        `Plan "${key}" references product "${plan.product}", which is not in ` +
          `the catalog's products. Add it under products, or fix the key.`,
      );
    }
    if (Object.keys(plan.prices).length === 0) {
      throw new CatalogError(`Plan "${key}" has no prices. Add at least one.`);
    }
  }
  return catalog;
}

// ─── Normalized shape (one entry per PayPal resource) ─────────────────────────

export interface NormalizedProduct {
  /** The catalog key, e.g. "acme-pro". */
  key: string;
  /** The PayPal product id we set explicitly — stable across environments. */
  id: string;
  name: string;
  description: string;
  type: string;
  category: string;
}

export interface NormalizedPlan {
  /** Logical id the app resolves, e.g. "pro-monthly@USD". */
  key: string;
  /** The plan key without the currency, e.g. "pro-monthly". */
  planKey: string;
  /** The product key this plan belongs to. */
  productKey: string;
  /** The resolved PayPal product id (stable across environments). */
  productId: string;
  name: string;
  description: string;
  currency: string;
  price: number;
  interval: BillingInterval;
  intervalCount: number;
  /** Present only when the plan declares a trial. */
  trial?: { days: number; price: number };
}

export interface NormalizedCatalog {
  products: NormalizedProduct[];
  plans: NormalizedPlan[];
}

const DEFAULT_TYPE = "SERVICE";
const DEFAULT_CATEGORY = "SOFTWARE";

/** Runtime copy of the BillingInterval union — inputs arrive as untyped JSON. */
const INTERVAL_UNITS = ["DAY", "WEEK", "MONTH", "YEAR"] as const;

/**
 * Expand a CatalogInput into the flat list of PayPal resources it describes.
 * Validates as it goes and throws CatalogError with a fixable message on the
 * first problem — currency codes, positive prices, decimal places the
 * currency allows, sane intervals. Runtime validation matters because the
 * dashboard editor submits this shape as plain JSON: a bad value caught here
 * is a clear author-time error instead of a cryptic PayPal 422 mid-apply.
 */
export function normalizeCatalog(input: CatalogInput): NormalizedCatalog {
  const products: NormalizedProduct[] = [];
  const seenProductIds = new Map<string, string>();

  for (const [key, p] of Object.entries(input.products)) {
    if (typeof p.name !== "string" || !p.name.trim()) {
      throw new CatalogError(`Product "${key}" needs a non-empty name.`);
    }
    const type = p.type ?? DEFAULT_TYPE;
    if (!(PRODUCT_TYPES as readonly string[]).includes(type)) {
      throw new CatalogError(
        `Product "${key}" has type "${type}": expected one of ` +
          `${PRODUCT_TYPES.join(", ")}.`,
      );
    }
    const category = p.category ?? DEFAULT_CATEGORY;
    if (!/^[A-Z0-9_]+$/.test(category)) {
      throw new CatalogError(
        `Product "${key}" has category "${category}": expected a PayPal ` +
          `category code like SOFTWARE (uppercase letters, digits, underscores).`,
      );
    }
    const id = productIdForKey(key);
    const clash = seenProductIds.get(id);
    if (clash) {
      throw new CatalogError(
        `Product keys "${clash}" and "${key}" both map to the PayPal product ` +
          `id "${id}". Rename one so their ids differ.`,
      );
    }
    seenProductIds.set(id, key);
    products.push({
      key,
      id,
      name: p.name,
      description: p.description ?? "",
      type,
      category,
    });
  }

  const plans: NormalizedPlan[] = [];
  for (const [planKey, plan] of Object.entries(input.plans)) {
    const product = input.products[plan.product];
    if (!product) {
      throw new CatalogError(
        `Plan "${planKey}" references unknown product "${plan.product}".`,
      );
    }
    if (typeof plan.name !== "string" || !plan.name.trim()) {
      throw new CatalogError(`Plan "${planKey}" needs a non-empty name.`);
    }
    if (!(INTERVAL_UNITS as readonly string[]).includes(plan.interval?.unit)) {
      throw new CatalogError(
        `Plan "${planKey}" has interval unit "${String(plan.interval?.unit)}": ` +
          `expected one of ${INTERVAL_UNITS.join(", ")}.`,
      );
    }
    const count = plan.interval.count ?? 1;
    if (!Number.isInteger(count) || count < 1) {
      throw new CatalogError(
        `Plan "${planKey}" has interval count ${count}: must be a positive integer.`,
      );
    }
    if (plan.trial) {
      if (!Number.isInteger(plan.trial.days) || plan.trial.days < 1) {
        throw new CatalogError(
          `Plan "${planKey}" has trial days ${String(plan.trial.days)}: ` +
            `must be a positive integer.`,
        );
      }
      const trialPrice = plan.trial.price ?? 0;
      if (
        typeof trialPrice !== "number" ||
        !Number.isFinite(trialPrice) ||
        trialPrice < 0
      ) {
        throw new CatalogError(
          `Plan "${planKey}" has trial price ${String(plan.trial.price)}: ` +
            `must be a non-negative number.`,
        );
      }
    }
    for (const [currency, price] of Object.entries(plan.prices)) {
      if (!CURRENCY_CODE.test(currency)) {
        throw new CatalogError(
          `Plan "${planKey}" has currency "${currency}": expected a 3-letter ` +
            `ISO code like USD or EUR.`,
        );
      }
      if (
        typeof price !== "number" ||
        !(price >= 0) ||
        !Number.isFinite(price)
      ) {
        throw new CatalogError(
          `Plan "${planKey}" has price ${String(price)} for ${currency}: ` +
            `must be a non-negative number.`,
        );
      }
      // A price PayPal cannot hold is refused rather than rounded on the way
      // out: 19.999 would be sent as "20.00", read back as 20, and never
      // match the declared price again, so every apply would reprice the
      // plan (#839). The trial price is shared by every currency of the plan,
      // so it is checked against each one.
      const exponent = currencyExponent(currency);
      const allowed = `${currency} allows ${exponent === 0 ? "no decimal places" : `${exponent} decimal places`}`;
      if (!fitsCurrencyExponent(price, currency)) {
        throw new CatalogError(
          `Plan "${planKey}" has price ${String(price)} for ${currency}: ` +
            `${allowed}.`,
        );
      }
      const trialPrice = plan.trial?.price ?? 0;
      if (plan.trial && !fitsCurrencyExponent(trialPrice, currency)) {
        throw new CatalogError(
          `Plan "${planKey}" has trial price ${String(trialPrice)} for ` +
            `${currency}: ${allowed}.`,
        );
      }
      plans.push({
        key: `${planKey}@${currency}`,
        planKey,
        productKey: plan.product,
        productId: productIdForKey(plan.product),
        name: plan.name,
        description: plan.description ?? "",
        currency,
        price,
        interval: plan.interval.unit,
        intervalCount: count,
        ...(plan.trial
          ? { trial: { days: plan.trial.days, price: plan.trial.price ?? 0 } }
          : {}),
      });
    }
  }

  return { products, plans };
}
