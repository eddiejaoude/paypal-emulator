import "server-only";

import {
  getPlan,
  isValidPayPalId,
  type Money,
  parseMoney,
  type PayPalResult,
} from "@/lib/paypal";
import { isRecord } from "@/lib/type-guards";

/**
 * The `pro-monthly` plan in PayPal Emulator's `paypal.catalog.ts`, by the id
 * applying that catalog to the offline emulator gives it: a pure function of
 * the plan key and currency, so it is the same on every machine.
 */
export const DEFAULT_PLAN_ID = "P-OFFLINE-PRO_MONTHLY-USD";

export type BillingInterval = {
  unit: string;
  count: number;
};

export type PlanSummary = {
  id: string;
  name: string;
  price: Money;
  interval: BillingInterval;
  trial: { interval: BillingInterval; price: Money | null } | null;
};

export function configuredPlanId(): string {
  return process.env.PAYPAL_PLAN_ID?.trim() || DEFAULT_PLAN_ID;
}

function parseInterval(value: unknown): BillingInterval | null {
  if (!isRecord(value) || typeof value.interval_unit !== "string") return null;
  const count = value.interval_count ?? 1;
  return typeof count === "number" && Number.isSafeInteger(count) && count > 0
    ? { unit: value.interval_unit, count }
    : null;
}

/**
 * The parts of a Subscriptions v1 plan the pricing page shows: its regular
 * price and cycle, and the trial in front of it when there is one. A plan
 * with no fixed regular price (a tiered plan) is not one this page can sell.
 */
export function parsePlan(value: unknown): PlanSummary | null {
  if (!isRecord(value) || !Array.isArray(value.billing_cycles)) return null;
  if (typeof value.id !== "string" || typeof value.name !== "string") {
    return null;
  }

  let regular: { price: Money; interval: BillingInterval } | null = null;
  let trial: PlanSummary["trial"] = null;
  for (const cycle of value.billing_cycles) {
    if (!isRecord(cycle)) continue;
    const interval = parseInterval(cycle.frequency);
    if (!interval) continue;
    const price = isRecord(cycle.pricing_scheme)
      ? parseMoney(cycle.pricing_scheme.fixed_price)
      : null;
    if (cycle.tenure_type === "REGULAR" && price) regular = { price, interval };
    if (cycle.tenure_type === "TRIAL") trial = { interval, price };
  }

  return regular ? { id: value.id, name: value.name, ...regular, trial } : null;
}

/**
 * The plan the pricing page sells, or the sentence that says what to do when
 * there is none: no catalog applied yet, or a `PAYPAL_PLAN_ID` that names a
 * plan PayPal Emulator does not hold.
 */
export async function loadConfiguredPlan(
  requestId: string,
): Promise<PayPalResult<PlanSummary>> {
  const planId = configuredPlanId();
  const fromDefault = planId === DEFAULT_PLAN_ID;
  const fix = fromDefault
    ? "Open the Catalog page in PayPal Emulator and select Apply to offline emulator, which creates the plans in paypal.catalog.ts, then reload this page."
    : "Set PAYPAL_PLAN_ID in .env.local to a plan PayPal Emulator holds, or remove it to use the catalog's pro-monthly plan, then restart this app.";

  if (!isValidPayPalId(planId)) {
    return {
      ok: false,
      status: null,
      issue: null,
      message: `PAYPAL_PLAN_ID is not a PayPal plan id. ${fix}`,
    };
  }

  const result = await getPlan(planId, requestId);
  if (!result.ok) {
    return result.status === 404
      ? {
          ...result,
          message: `PayPal Emulator has no plan ${planId}. ${fix}`,
        }
      : result;
  }

  const plan = parsePlan(result.value);
  return plan
    ? { ok: true, value: plan }
    : {
        ok: false,
        status: null,
        issue: null,
        message: `Plan ${planId} has no fixed regular price, so this page cannot offer it. Choose a plan with one price per cycle.`,
      };
}

export function formatMoney(money: Money): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: money.currencyCode,
  }).format(Number(money.value));
}

export function formatInterval({ unit, count }: BillingInterval): string {
  const word = unit.toLowerCase();
  return count === 1 ? word : `${count} ${word}s`;
}
