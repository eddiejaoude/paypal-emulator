/**
 * Subscriptions v1 plans, and the Catalog Products v1 they bill for.
 * https://developer.paypal.com/docs/api/subscriptions/v1/#plans
 * https://developer.paypal.com/docs/api/catalog-products/v1/
 *
 * One module because a plan cannot exist without its product: create refuses
 * a product_id that does not exist, exactly like production, and
 * catalog-as-code applies the pair together.
 */

import {
  getProductById,
  getSyncedPlans,
  getSyncedProducts,
  insertPlan,
  insertProduct,
  setPlanDetails,
  setPlanPrice,
  setPlanStatus,
} from "@/lib/sync-store";
import { OFFLINE_PLAN_PREFIX } from "@/lib/catalog/ids";
import { required, requiredList, validate } from "@/lib/emulator/validate";
import {
  asObject,
  buildBillingCycles,
  buildPlan,
  buildProduct,
  notFound,
  randomId,
  unprocessable,
  type EmulatorResponse,
  type Json,
} from "@/lib/emulator/wire";
import type { BillingPlan, Product } from "@/types";
import { nowIso } from "@/lib/now";

/** A stored plan in Subscriptions v1's wire shape, cycles included. */
function planWire(plan: BillingPlan): Record<string, unknown> {
  return buildPlan({
    id: plan.id,
    name: plan.name,
    description: plan.description,
    status: plan.status,
    billingCycles: buildBillingCycles({
      price: plan.price,
      currency: plan.currency,
      interval: plan.interval,
      intervalCount: plan.intervalCount,
      ...(plan.trial ? { trial: plan.trial } : {}),
    }),
    createTime: plan.createdAt,
  });
}

export async function handleListPlans(): Promise<EmulatorResponse> {
  const plans = await getSyncedPlans().catch(() => []);
  return {
    status: 200,
    body: {
      plans: plans.map(planWire),
      total_items: plans.length,
      total_pages: 1,
    },
  };
}

/**
 * `GET /v1/billing/plans/{id}` — the plan its own `self` link points at.
 * https://developer.paypal.com/docs/api/subscriptions/v1/#plans_get
 */
export async function handleGetPlan(id: string): Promise<EmulatorResponse> {
  const plans = await getSyncedPlans().catch(() => []);
  const plan = plans.find((p) => p.id === id);
  if (!plan) return notFound(`Plan ${id} not found`);
  return { status: 200, body: planWire(plan) };
}

/**
 * Create a billing plan — so trial (and regular) plans can be defined via
 * the same API shape production uses. Parses TRIAL and REGULAR billing
 * cycles; a TRIAL cycle's frequency × total_cycles becomes the trial length
 * in days.
 */
export async function handleCreatePlan(body: Json): Promise<EmulatorResponse> {
  // Real PayPal validates the whole plan shape up front — product_id, name,
  // the billing cycles WITH their sequence numbers, and payment_preferences.
  // A plan created offline without them is a plan that 400s on sandbox.
  const cycles = Array.isArray(body.billing_cycles) ? body.billing_cycles : [];
  const invalid = validate([
    required(
      "/product_id",
      body.product_id,
      "The id of the product this plan bills for. Create it first via POST /v1/catalogs/products.",
    ),
    required("/name", body.name, "The plan name."),
    requiredList(
      "/billing_cycles",
      body.billing_cycles,
      "A plan must define at least one billing cycle.",
    ),
    ...cycles.map((cycle, index) =>
      required(
        `/billing_cycles/@sequence==${index + 1}/sequence`,
        asObject(cycle).sequence,
        "The order in which this cycle runs, starting at 1. Trial cycles come before the regular cycle.",
      ),
    ),
    required(
      "/payment_preferences",
      body.payment_preferences,
      "The payment preferences for the plan — auto_bill_outstanding, payment_failure_threshold, and friends.",
    ),
  ]);
  if (invalid) return invalid;

  const name = String(body.name);
  const productId = String(body.product_id).trim();
  if (!(await getProductById(productId))) {
    return unprocessable(
      "INVALID_RESOURCE_ID",
      `Product ${productId} does not exist. Create it first via POST /v1/catalogs/products.`,
      { field: "/product_id", location: "body" },
    );
  }

  const regular = cycles.map(asObject).find((c) => c.tenure_type === "REGULAR");
  if (!regular) {
    return unprocessable(
      "INVALID_PARAMETER_VALUE",
      "billing_cycles must include a REGULAR cycle.",
      { field: "/billing_cycles", location: "body" },
    );
  }

  const cyclePrice = (c: Json): { value: number; currency: string } => {
    const scheme = asObject(c.pricing_scheme);
    const fixed = asObject(scheme.fixed_price);
    return {
      value: Number(fixed.value) || 0,
      currency:
        typeof fixed.currency_code === "string" ? fixed.currency_code : "USD",
    };
  };
  const cycleFrequency = (c: Json): { unit: string; count: number } => {
    const freq = asObject(c.frequency);
    return {
      unit:
        typeof freq.interval_unit === "string" ? freq.interval_unit : "MONTH",
      count: Number(freq.interval_count) || 1,
    };
  };

  const regularPrice = cyclePrice(regular);
  const regularFreq = cycleFrequency(regular);
  const interval = ["DAY", "WEEK", "MONTH", "YEAR"].includes(regularFreq.unit)
    ? (regularFreq.unit as BillingPlan["interval"])
    : "MONTH";

  const trialCycle = cycles
    .map(asObject)
    .find((c) => c.tenure_type === "TRIAL");
  let trial: BillingPlan["trial"];
  if (trialCycle) {
    const freq = cycleFrequency(trialCycle);
    const daysPerUnit =
      freq.unit === "DAY"
        ? 1
        : freq.unit === "WEEK"
          ? 7
          : freq.unit === "YEAR"
            ? 365
            : 30;
    const totalCycles = Number(trialCycle.total_cycles) || 1;
    trial = {
      price: cyclePrice(trialCycle).value,
      days: daysPerUnit * freq.count * totalCycles,
    };
  }

  // Real PayPal MINTS the plan id: `id` is not a field of the create request
  // (https://developer.paypal.com/docs/api/subscriptions/v1/#plans_create),
  // so an emulator that honoured any caller-supplied id taught an integration
  // to expect its own id back and then watched sandbox hand it a different
  // one. The one exception is Studio's OWN reserved namespace: catalog-as-code
  // derives P-OFFLINE-… ids (lib/catalog/ids.ts) precisely so an offline
  // catalog is reproducible across a database reset. Nothing an integration
  // would send can land in that namespace.
  const suppliedId =
    typeof body.id === "string" &&
    body.id.trim().startsWith(OFFLINE_PLAN_PREFIX)
      ? body.id.trim()
      : null;

  const plan: BillingPlan = {
    id: suppliedId ?? `P-${randomId(10)}`,
    name,
    description: typeof body.description === "string" ? body.description : "",
    price: regularPrice.value,
    currency: regularPrice.currency,
    interval,
    intervalCount: regularFreq.count,
    subscribers: 0,
    status: "ACTIVE",
    createdAt: nowIso(),
    ...(trial ? { trial } : {}),
  };
  await insertPlan(plan);

  return {
    status: 201,
    body: buildPlan({
      id: plan.id,
      productId,
      name: plan.name,
      description: plan.description,
      status: plan.status,
      // The cycles the caller declared, echoed as PayPal echoes them.
      billingCycles: cycles.map(asObject),
      createTime: plan.createdAt,
    }),
  };
}

/**
 * Update a plan's pricing in place — POST /v1/billing/plans/{id}/update-pricing-schemes.
 * Catalog apply uses it for a price edit so existing subscribers keep their
 * captured price while new signups get the new one. Real PayPal returns 204
 * No Content.
 */
export async function handleUpdatePlanPricing(
  id: string,
  body: Json,
): Promise<EmulatorResponse> {
  const plans = await getSyncedPlans().catch(() => []);
  const plan = plans.find((p) => p.id === id);
  if (!plan) return notFound(`Plan ${id} not found`);

  const schemes = Array.isArray(body.pricing_schemes)
    ? body.pricing_schemes.map(asObject)
    : [];
  // The catalog sends a single scheme for the REGULAR cycle. Take its fixed
  // price as the plan's new price (the emulator models one regular price).
  // No last element is an empty list, which is the refusal PayPal answers.
  const latest = schemes[schemes.length - 1];
  if (!latest) {
    return unprocessable(
      "INVALID_PARAMETER_VALUE",
      "pricing_schemes is required and must contain at least one scheme.",
    );
  }
  const scheme = asObject(latest.pricing_scheme);
  const fixed = asObject(scheme.fixed_price);
  const value = Number(fixed.value);
  if (!Number.isFinite(value) || value < 0) {
    return unprocessable(
      "INVALID_PARAMETER_VALUE",
      "pricing_scheme.fixed_price.value must be a non-negative number.",
    );
  }

  await setPlanPrice(id, Math.round(value * 100) / 100);
  return { status: 204, body: null };
}

/**
 * Patch a plan's mutable metadata — PATCH /v1/billing/plans/{id}.
 *
 * Real PayPal takes JSON-patch operations here and accepts four paths:
 * /name, /description, /payment_preferences/* and /taxes/percentage. The
 * catalog declares name and description, so those two are what this models;
 * any other path is refused rather than silently accepted, so an integration
 * can't learn a patch offline that a real 400 would reject.
 *
 * Plans only — the products PATCH is a separate endpoint the catalog doesn't
 * use (a product's name and description are left alone after create).
 */
export async function handlePatchPlan(
  id: string,
  body: Json,
): Promise<EmulatorResponse> {
  const plans = await getSyncedPlans().catch(() => []);
  if (!plans.some((p) => p.id === id)) return notFound(`Plan ${id} not found`);

  // The patch body is a JSON ARRAY, not an object — readBody hands arrays
  // through unchanged.
  const operations: unknown[] = Array.isArray(body) ? body : [];
  if (operations.length === 0) {
    return unprocessable(
      "INVALID_PARAMETER_VALUE",
      "A plan patch is a non-empty array of JSON-patch operations.",
    );
  }

  const fields: { name?: string; description?: string } = {};
  for (const raw of operations) {
    const op = asObject(raw);
    if (op.op !== "replace") {
      return unprocessable(
        "INVALID_PARAMETER_VALUE",
        `Unsupported patch op "${String(op.op)}" — plan fields are replaced.`,
      );
    }
    if (typeof op.value !== "string") {
      return unprocessable(
        "INVALID_PARAMETER_VALUE",
        `Patch value for "${String(op.path)}" must be a string.`,
      );
    }
    if (op.path === "/name") {
      if (!op.value.trim()) {
        return unprocessable(
          "INVALID_PARAMETER_VALUE",
          "name cannot be patched to an empty value.",
        );
      }
      fields.name = op.value;
    } else if (op.path === "/description") {
      fields.description = op.value;
    } else {
      return unprocessable(
        "INVALID_PATCH_PATH",
        `Path "${String(op.path)}" is not patchable on a plan — PayPal ` +
          "accepts /name and /description (plus payment_preferences and taxes, " +
          "which Studio's emulator does not model).",
      );
    }
  }

  await setPlanDetails(id, fields);
  return { status: 204, body: null };
}

/**
 * Activate / deactivate a plan — POST /v1/billing/plans/{id}/activate and
 * /deactivate. An INACTIVE plan takes no new subscriptions, which is what
 * makes it drift for catalog apply; reactivating keeps the id and every
 * existing subscriber. Real PayPal returns 204 No Content.
 */
export async function handlePlanStatusAction(
  id: string,
  action: "activate" | "deactivate",
): Promise<EmulatorResponse> {
  const plans = await getSyncedPlans().catch(() => []);
  const plan = plans.find((p) => p.id === id);
  if (!plan) return notFound(`Plan ${id} not found`);

  const target = action === "activate" ? "ACTIVE" : "INACTIVE";
  if (plan.status === target) {
    return unprocessable(
      "PLAN_STATUS_INVALID",
      `Plan ${id} is already ${target}.`,
    );
  }
  await setPlanStatus(id, target);
  return { status: 204, body: null };
}

// ─── Catalog products ────────────────────────────────────────────────────────

export async function handleCreateProduct(
  body: Json,
): Promise<EmulatorResponse> {
  const name = typeof body.name === "string" ? body.name : "";
  if (!name) {
    return unprocessable("INVALID_PARAMETER_VALUE", "name is required.");
  }

  // PayPal honors a caller-supplied product id (or generates a PROD-… one),
  // so the emulator does too — catalog-as-code sets a stable id derived from
  // the product key, identical across every environment. PayPal's documented
  // constraint on a supplied id is length (6–50); enforce it for parity.
  const suppliedId =
    typeof body.id === "string" && body.id.trim() ? body.id.trim() : null;
  if (suppliedId && (suppliedId.length < 6 || suppliedId.length > 50)) {
    return unprocessable(
      "INVALID_PARAMETER_VALUE",
      "id must be 6–50 characters when supplied.",
    );
  }

  const product: Product = {
    id: suppliedId ?? `PROD-${randomId(12)}`,
    name,
    description: typeof body.description === "string" ? body.description : "",
    type: typeof body.type === "string" ? body.type : "SERVICE",
    category: typeof body.category === "string" ? body.category : "SOFTWARE",
    createdAt: nowIso(),
  };
  await insertProduct(product);

  return { status: 201, body: productWire(product) };
}

/** A stored product in the Catalog Products v1 wire shape. */
function productWire(product: Product): Record<string, unknown> {
  return buildProduct({
    id: product.id,
    name: product.name,
    description: product.description,
    type: product.type,
    category: product.category,
    createTime: product.createdAt,
  });
}

export async function handleListProducts(): Promise<EmulatorResponse> {
  const products = await getSyncedProducts().catch(() => []);
  return {
    status: 200,
    body: {
      products: products.map(productWire),
      total_items: products.length,
      total_pages: 1,
    },
  };
}

/**
 * `GET /v1/catalogs/products/{id}` — the product its own `self` link points
 * at. https://developer.paypal.com/docs/api/catalog-products/v1/#products_get
 */
export async function handleGetProduct(id: string): Promise<EmulatorResponse> {
  const product = await getProductById(id);
  if (!product) return notFound(`Product ${id} not found`);
  return { status: 200, body: productWire(product) };
}
