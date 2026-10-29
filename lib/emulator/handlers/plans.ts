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
  setPlanBillingCycles,
  setPlanDetails,
  setPlanPrice,
  setPlanStatus,
  setPlanTrialPrice,
} from "@/lib/sync-store";
import { OFFLINE_PLAN_PREFIX } from "@/lib/catalog/ids";
import {
  currencyCode,
  invalid,
  required,
  requiredList,
  SUBSCRIPTIONS_V1_ISSUES,
  unsupportedPatchOperation,
  validate,
  validationFailure,
} from "@/lib/emulator/validate";
import {
  asObject,
  asString,
  buildBillingCycles,
  buildPlan,
  buildProduct,
  money,
  notFound,
  randomId,
  unprocessable,
  type EmulatorResponse,
  type Json,
} from "@/lib/emulator/wire";
import type { BillingPlan, Product } from "@/types";
import { nowIso } from "@/lib/now";

/**
 * A money value rounded to the cent, the way this endpoint has always
 * stored a plan's price.
 *
 * Direction, decided once and named here because three surfaces read the
 * result — the served cycle, the `price` column and what a subscriber is
 * billed: HALF UP, at this one step and nowhere else, for every value that
 * reaches it. The vendored `money.value` pattern admits digits with an
 * optional decimal point and any number of places after it
 * (`lib/emulator/openapi/specs`), so nothing here may depend on how many a
 * caller sent, and every call site hands over the string they sent.
 *
 * The rounding is done on those DIGITS rather than on a number made from
 * them, because every arithmetic route to the cent is wrong somewhere:
 * `1.005 * 100` is `100.49999999999999`, fixing that product to four
 * places sends `1.0049999` up instead of down, and shifting the point with
 * `e2` still parses to the nearest double, which rounds
 * `0.4949999999999999999999999999` to `0.50` when half up says `0.49`.
 * Taking the first dropped digit decides it exactly, at any length.
 */
function toCents(value: unknown): number {
  const [whole = "0", fraction = ""] = String(value).split(".");
  const cents = Number(`${whole}${fraction.slice(0, 2).padEnd(2, "0")}`);
  const dropped = fraction.slice(2);
  return (cents + (dropped >= "5" ? 1 : 0)) / 100;
}

/**
 * A fixed price this emulator cannot bill: absent, not a number, or
 * negative. `money.value`'s published pattern takes `-5.00` and PayPal's
 * runtime does not, which is the gap this covers on both plan pricing
 * paths; they answer the same 422 so a create and a reprice refuse the same
 * body.
 */
function unbillablePrice(value: unknown): boolean {
  const price = Number(value);
  return !Number.isFinite(price) || price < 0;
}

/**
 * A declared billing cycle as PayPal Emulator stores it: the caller's own object,
 * minus the pricing scheme's read-only fields, with its fixed price written
 * in the plan's own currency and rounded to the cent.
 *
 * PayPal mints a scheme's `version`, `create_time` and `update_time` itself
 * and buildPlan stamps them at render time, so keeping a caller-supplied one
 * would let a request body decide what every later read reports. The price
 * is normalized for a nearer reason: the `price` column is rounded to the
 * cent and a subscriber is billed from it, so a cycle carrying a third
 * decimal would quote an amount nobody is ever charged. Rounding rather
 * than refusing a third decimal is this endpoint's own precedent, which has
 * rounded a repriced value since before the cycles were stored, and the
 * money refusal it does make is a 422 rather than the capture endpoint's
 * 400: a second money vocabulary in one handler would be the drift, not the
 * fix.
 *
 * A field PayPal does not document at all never reaches this far: the
 * router hands every handler the body with undeclared fields removed
 * (documentedBody in lib/emulator/openapi, #378), so it is neither stored
 * nor echoed.
 *
 * `currency` is null for a plan none of whose cycles states a fixed price
 * (a tiered plan with no priced trial, #1156). Such a cycle has no fixed
 * price to rewrite, because the schema gate refuses a `fixed_price` with no
 * `currency_code`, and its tiers are kept as sent.
 */
function storedCycle(cycle: Json, currency: string | null): Json {
  if (!cycle.pricing_scheme || typeof cycle.pricing_scheme !== "object") {
    return cycle;
  }
  const scheme: Json = { ...asObject(cycle.pricing_scheme) };
  delete scheme.version;
  delete scheme.create_time;
  delete scheme.update_time;
  // The caller's own string, not a float made from it: toCents rounds the
  // decimal the request carried.
  const declared = asObject(scheme.fixed_price).value;
  if (
    currency !== null &&
    declared !== undefined &&
    Number.isFinite(Number(declared))
  ) {
    scheme.fixed_price = money(toCents(declared), currency);
  }
  return { ...cycle, pricing_scheme: scheme };
}

/**
 * A stored plan in Subscriptions v1's wire shape, cycles included.
 *
 * The cycles are the ones the create declared, kept verbatim, so a read
 * answers the billing terms the caller sent (issue #370). A plan PayPal Emulator
 * synced or seeded declared none, and those are rebuilt from the flattened
 * price, interval and trial the store keeps — the only terms there are.
 *
 * `listed` says which response this plan is going into: PayPal decorates a
 * list element with fields the single read does not carry (see buildPlan).
 */
function planWire(
  plan: BillingPlan,
  options: { listed?: boolean } = {},
): Record<string, unknown> {
  return buildPlan({
    id: plan.id,
    // The product the plan bills for. A plan created through this emulator
    // always has one (create refuses a body without it); a row stored before
    // the column existed does not, and then PayPal's own field is absent
    // rather than invented.
    ...(plan.productId ? { productId: plan.productId } : {}),
    name: plan.name,
    description: plan.description,
    status: plan.status,
    currency: plan.price?.currency ?? null,
    billingCycles:
      plan.billingCycles ??
      buildBillingCycles({
        price: plan.price,
        interval: plan.interval,
        intervalCount: plan.intervalCount,
        ...(plan.trial ? { trial: plan.trial } : {}),
      }),
    createTime: plan.createdAt,
    ...(options.listed ? { listed: true } : {}),
  });
}

/**
 * List billing plans, honoring the documented `product_id` filter rather
 * than ignoring it: an integration that asks for one product's plans must
 * get the same subset offline as it does from sandbox. A list that always
 * answers EVERY plan is one whose caller has to page to find its own, and
 * page 1 is not newest-first (issue #314).
 *
 * `product_id` is a declared query parameter of this operation in the
 * vendored slice of PayPal's own document, alongside page_size, page and
 * total_required: lib/emulator/openapi/specs/billing_subscriptions_v1.json
 * lines 21-55. `plan_ids`, `total_required` and real paging are not served:
 * `total_pages` stays 1 and the totals are always emitted.
 * https://developer.paypal.com/docs/api/subscriptions/v1/#plans_list
 */
export async function handleListPlans(
  query: URLSearchParams,
): Promise<EmulatorResponse> {
  // An empty value is absent, for the reason the spec gate gives it (see
  // specViolations): a filter spelled out but left blank was not applied.
  const productId = query.get("product_id") ?? "";
  const stored = await getSyncedPlans();
  // A plan has no product id only when its row predates the column: the
  // emulator's own create refuses a body without one, and the seeded sample
  // plans all bill for the seeded sample product (lib/mock.ts mockProducts,
  // #390), so a fresh offline PayPal Emulator answers this filter with its sample
  // catalog instead of an empty list. Such a legacy row matches no filter,
  // which is the honest answer rather than a miss: planWire leaves PayPal's
  // own product_id absent for it, so matching it would hand the caller a
  // plan under a field the response does not carry, for a product it cannot
  // name.
  const plans = productId
    ? stored.filter((plan) => plan.productId === productId)
    : stored;
  return {
    status: 200,
    body: {
      plans: plans.map((plan) => planWire(plan, { listed: true })),
      // The filtered count, not the stored one — a caller sizing its paging
      // off total_items must not be told about the plans it filtered out.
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
  const plans = await getSyncedPlans();
  const plan = plans.find((p) => p.id === id);
  if (!plan) return notFound(`Plan ${id} not found`);
  return { status: 200, body: planWire(plan) };
}

/**
 * Create a billing plan — so trial (and regular) plans can be defined via
 * the same API shape production uses. Parses TRIAL and REGULAR billing
 * cycles; a TRIAL cycle's frequency × total_cycles becomes the trial length
 * in days.
 *
 * The declared cycles are stored alongside those flattened terms, because
 * they carry what the flattened ones cannot: a trial's own frequency, and a
 * fixed `total_cycles` as against the 0 that means "until cancelled". The
 * create, the read and the list all answer that stored list (issue #370).
 *
 * The plan's price is the REGULAR cycle's fixed price. A tiered or volume
 * plan states none, so it is stored with no price and no currency, and its
 * read serves the tiers it was sent (#1156).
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
      "The payment preferences for the plan: auto_bill_outstanding, payment_failure_threshold, and friends.",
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

  const regularIndex = cycles.findIndex(
    (c) => asObject(c).tenure_type === "REGULAR",
  );
  const regular = regularIndex === -1 ? null : asObject(cycles[regularIndex]);
  if (!regular) {
    return unprocessable(
      "INVALID_PARAMETER_VALUE",
      "billing_cycles must include a REGULAR cycle.",
      { field: "/billing_cycles", location: "body" },
    );
  }
  // A REGULAR cycle with no pricing scheme at all is refused, as sandbox
  // refuses it (measured 2026-10-29 for #1156: 422 MISSING_REQUIRED_PARAMETER
  // at `/billing_cycles/<position>/pricing_scheme`, a zero-based list
  // position rather than the `@sequence==` form the schema refusals use).
  // Only a TRIAL cycle may be free by leaving its scheme out
  // (https://developer.paypal.com/docs/api/subscriptions/v1/#plans_create,
  // `billing_cycle.pricing_scheme`).
  if (regular.pricing_scheme === undefined) {
    return unprocessable(
      "MISSING_REQUIRED_PARAMETER",
      "Regular billing cycle of a plan should have a pricing scheme.",
      {
        field: `/billing_cycles/${regularIndex}/pricing_scheme`,
        location: "body",
      },
    );
  }

  // The value as the caller wrote it, so toCents rounds their decimal
  // rather than a float made from it. Zero when a TRIAL cycle declares no
  // price: a free trial is a cycle PayPal's schema allows. The REGULAR
  // cycle's price is read only where it states one (`price` below).
  const declaredValue = (c: Json): unknown =>
    asObject(asObject(c.pricing_scheme).fixed_price).value ?? 0;
  const cycleFrequency = (c: Json): { unit: string; count: number } => {
    const freq = asObject(c.frequency);
    return {
      unit:
        typeof freq.interval_unit === "string" ? freq.interval_unit : "MONTH",
      count: Number(freq.interval_count) || 1,
    };
  };

  // One currency per plan, and one it was actually sent: the REGULAR
  // cycle's, or the first cycle that declares one when the regular cycle
  // declares none (a tiered or volume REGULAR cycle prices by `tiers`, not
  // by a fixed price, and refusing a trial against a currency nobody sent
  // would be an invention).
  // Every other declared currency has to agree with it. PayPal refuses a
  // create whose cycles disagree
  // (https://developer.paypal.com/docs/api/subscriptions/v1/#plans_create,
  // whose 422 carries CURRENCY_MISMATCH), and offline it matters twice over
  // now that the read serves the declared cycles: a trial in a currency the
  // plan does not hold would be quoted to a caller and billed in another.
  // A cycle that declares no fixed price declares no currency either, and
  // PayPal's own schema lets one through, so every rule here skips it
  // rather than inventing a refusal the schema does not make.
  const declaredCurrency = (c: Json): unknown =>
    asObject(asObject(c.pricing_scheme).fixed_price).currency_code;
  // The sequence the CYCLE declares, not its position in the list: a plan
  // may number its cycles 5 and 3, and a refusal has to name the one the
  // caller sent.
  const at = (c: Json, field: string): string =>
    `/billing_cycles/@sequence==${String(c.sequence)}/pricing_scheme/fixed_price/${field}`;
  const codes = validate(
    cycles.map(asObject).map((cycle) => {
      const code = declaredCurrency(cycle);
      return code === undefined
        ? null
        : currencyCode(
            at(cycle, "currency_code"),
            code,
            'The three-character ISO-4217 currency code, e.g. "USD".',
            SUBSCRIPTIONS_V1_ISSUES,
          );
    }),
  );
  if (codes) return codes;

  const declared = cycles
    .map(asObject)
    .map(declaredCurrency)
    .filter((code): code is string => typeof code === "string");
  const regularCurrency = declaredCurrency(regular);
  // Null when no cycle declares one: the plan then states no fixed price in
  // any currency, and naming USD for it would be a currency nobody sent
  // (#1156).
  const currency =
    typeof regularCurrency === "string"
      ? regularCurrency
      : (declared[0] ?? null);
  const foreign = cycles.map(asObject).find((c) => {
    const code = declaredCurrency(c);
    return typeof code === "string" && code !== currency;
  });
  if (foreign) {
    return unprocessable(
      "CURRENCY_MISMATCH",
      "All currency codes in the request should be of similar value.",
      { field: at(foreign, "currency_code"), location: "body" },
    );
  }

  // A tier's amount names a currency too, and it takes part in the same
  // rule: every tier, on every cycle, in the plan's currency, or in the
  // first tier's when no cycle states a fixed price. Measured on sandbox on
  // 2026-10-29 (#1156 review): a EUR trial before GBP tiers, and GBP and EUR
  // tiers on one cycle, both answer 422 CURRENCY_MISMATCH at `/` with this
  // description, a different pointer and sentence from the fixed-price
  // refusal above. Unrefused, the plan would hold one currency and serve
  // its tiers in another.
  const tierCurrencies = cycles.map(asObject).flatMap((c) => {
    const tiers = asObject(c.pricing_scheme).tiers;
    return Array.isArray(tiers)
      ? tiers.map((tier) => asObject(asObject(tier).amount).currency_code)
      : [];
  });
  const tierCurrency = currency ?? tierCurrencies[0];
  if (tierCurrencies.some((code) => code !== tierCurrency)) {
    return unprocessable(
      "CURRENCY_MISMATCH",
      "The currency code across plan mismatch",
      { field: "/", location: "body" },
    );
  }

  // The same refusal the reprice makes, over the prices the create
  // declares: an amount this emulator cannot bill must not be stored, and
  // the docstring on toCents rests on that being true of both paths.
  const unbillable = cycles.map(asObject).find((c) => {
    const value = asObject(asObject(c.pricing_scheme).fixed_price).value;
    return value !== undefined && unbillablePrice(value);
  });
  if (unbillable) {
    return unprocessable(
      "INVALID_PARAMETER_VALUE",
      "pricing_scheme.fixed_price.value must be a non-negative number.",
      { field: at(unbillable, "value"), location: "body" },
    );
  }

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
      price: toCents(declaredValue(trialCycle)),
      days: daysPerUnit * freq.count * totalCycles,
    };
  }

  // Real PayPal MINTS the plan id: `id` is not a field of the create request
  // (https://developer.paypal.com/docs/api/subscriptions/v1/#plans_create),
  // so an emulator that honoured any caller-supplied id taught an integration
  // to expect its own id back and then watched sandbox hand it a different
  // one. The one exception is PayPal Emulator's OWN reserved namespace: catalog-as-code
  // derives P-OFFLINE-… ids (lib/catalog/ids.ts) precisely so an offline
  // catalog is reproducible across a database reset. Nothing an integration
  // would send can land in that namespace. `id` is the one undeclared field
  // the router keeps for this operation (VERBATIM_FIELDS in
  // lib/emulator/openapi), for this check alone.
  const suppliedId =
    typeof body.id === "string" &&
    body.id.trim().startsWith(OFFLINE_PLAN_PREFIX)
      ? body.id.trim()
      : null;

  const plan: BillingPlan = {
    id: suppliedId ?? `P-${randomId(10)}`,
    productId,
    name,
    description: typeof body.description === "string" ? body.description : "",
    // The REGULAR cycle's fixed price, or null where it states none: a
    // tiered or volume plan prices by `tiers`, and it is stored unpriced the
    // way plan sync stores the same plan (#890), so a subscriber on it reads
    // Unknown rather than 0 of a currency the tiers may not name (#1156).
    // The schema gate refuses a `fixed_price` missing either member, so a
    // currency code here means a value too.
    price:
      typeof regularCurrency === "string"
        ? { amount: toCents(declaredValue(regular)), currency: regularCurrency }
        : null,
    interval,
    intervalCount: regularFreq.count,
    subscribers: 0,
    status: "ACTIVE",
    createdAt: nowIso(),
    ...(trial ? { trial } : {}),
    billingCycles: cycles.map((cycle) =>
      storedCycle(asObject(cycle), currency),
    ),
  };
  await insertPlan(plan);

  // The same renderer the read uses, over the same stored plan: a caller
  // that creates a plan and then reads it cannot be handed two answers.
  return { status: 201, body: planWire(plan) };
}

/**
 * Update a plan's pricing in place — POST /v1/billing/plans/{id}/update-pricing-schemes.
 * Catalog apply uses it for a price edit so existing subscribers keep their
 * captured price while new signups get the new one. Real PayPal returns 204
 * No Content.
 *
 * Each scheme names the cycle it reprices by `billing_cycle_sequence`, and
 * that is taken literally: the named cycle's `pricing_scheme` is replaced,
 * the REGULAR cycle's new price becomes the plan's `price` and the TRIAL
 * cycle's becomes its trial price, because those two columns are what a
 * subscription is billed from and what the dashboard renders. A plan that
 * declared no cycles is matched against the ones its read rebuilds, so one
 * rule covers every plan; only the stored list, which that plan has none
 * of, is left alone.
 *
 * Two refusals come before any write, and both carry PayPal's own issue
 * name rather than a plausible-looking one, because an integration branches
 * on that name
 * (https://developer.paypal.com/docs/api/subscriptions/v1/#plans_update-pricing-schemes,
 * whose 422 lists both):
 *   • a sequence naming no cycle of this plan → INVALID_BILLING_CYCLE_SEQUENCE
 *   • a currency that is not the plan's → CURRENCY_MISMATCH, the same name
 *     the subscription capture answers for the same mistake
 *
 * Either one, accepted, would let the cycle a read serves and the amount a
 * subscriber is billed disagree, which is the fault storing the cycles made
 * possible in the first place.
 */
export async function handleUpdatePlanPricing(
  id: string,
  body: Json,
): Promise<EmulatorResponse> {
  const plans = await getSyncedPlans();
  const plan = plans.find((p) => p.id === id);
  if (!plan) return notFound(`Plan ${id} not found`);

  const schemes = Array.isArray(body.pricing_schemes)
    ? body.pricing_schemes.map(asObject)
    : [];
  // No last element is an empty list, which is the refusal PayPal answers.
  const latest = schemes[schemes.length - 1];
  if (!latest) {
    return unprocessable(
      "INVALID_PARAMETER_VALUE",
      "pricing_schemes is required and must contain at least one scheme.",
    );
  }
  const sequenceOf = (entry: Json): string =>
    String(entry.billing_cycle_sequence);
  // A code that is not a code is 400 here, exactly as it is on the
  // subscription capture: a present non-code must not reach the comparison
  // below and come back as a 422 CURRENCY_MISMATCH, because the schema takes
  // any three characters and `usd` is a typo rather than another currency.
  const codes = validate(
    schemes.map((entry) =>
      currencyCode(
        `/pricing_schemes/@billing_cycle_sequence==${sequenceOf(entry)}/pricing_scheme/fixed_price/currency_code`,
        asObject(asObject(entry.pricing_scheme).fixed_price).currency_code,
        'The three-character ISO-4217 currency code, e.g. "USD".',
        SUBSCRIPTIONS_V1_ISSUES,
      ),
    ),
  );
  if (codes) return codes;

  const stored = plan.billingCycles;
  // The cycles this plan has, declared or rebuilt: a sequence means the same
  // thing to a caller either way, and PayPal reprices by sequence.
  const cycles =
    stored ??
    buildBillingCycles({
      price: plan.price,
      interval: plan.interval,
      intervalCount: plan.intervalCount,
      ...(plan.trial ? { trial: plan.trial } : {}),
    });

  const schemeFor = (cycle: Json): Json | undefined =>
    schemes.find(
      (entry) =>
        Number(entry.billing_cycle_sequence) === Number(cycle.sequence),
    );
  const ghost = schemes.find(
    (entry) =>
      !cycles.some(
        (cycle) =>
          Number(cycle.sequence) === Number(entry.billing_cycle_sequence),
      ),
  );
  if (ghost) {
    return unprocessable(
      "INVALID_BILLING_CYCLE_SEQUENCE",
      "The provided billing cycle sequence is not available.",
      {
        field: `/pricing_schemes/@billing_cycle_sequence==${sequenceOf(ghost)}/billing_cycle_sequence`,
        location: "body",
      },
    );
  }
  // A plan holds one currency, so a scheme in another one names an amount
  // this emulator cannot bill: the column would keep the plan's currency
  // while the served cycle claimed the caller's. A plan stored with no fixed
  // price names no currency (#890), so the last scheme sent sets it and
  // every other scheme must agree with that one.
  const planCurrency =
    plan.price?.currency ??
    asString(
      asObject(asObject(latest.pricing_scheme).fixed_price).currency_code,
    );
  const foreign = schemes.find(
    (entry) =>
      asObject(asObject(entry.pricing_scheme).fixed_price).currency_code !==
      planCurrency,
  );
  if (foreign) {
    return unprocessable(
      "CURRENCY_MISMATCH",
      "The currency code is different from the plan's currency code.",
      {
        field: `/pricing_schemes/@billing_cycle_sequence==${sequenceOf(foreign)}/pricing_scheme/fixed_price/currency_code`,
        location: "body",
      },
    );
  }
  // Last of the three on purpose: which cycle, then which currency, then
  // what value. A scheme naming a cycle this plan does not have is told
  // that rather than being told its price is negative, because the
  // sequence is the part the caller can act on. A test pins this order,
  // the reprice's. The create refuses in the same shape with a different
  // first step, its missing REGULAR cycle, and that half is not pinned.
  //
  // Every scheme is checked, not only one: each is written onto the cycle
  // it names below, and the refusal names the one that is wrong so a caller
  // sending two schemes knows which to fix.
  const unbillable = schemes.find((entry) =>
    unbillablePrice(asObject(asObject(entry.pricing_scheme).fixed_price).value),
  );
  if (unbillable) {
    return unprocessable(
      "INVALID_PARAMETER_VALUE",
      "pricing_scheme.fixed_price.value must be a non-negative number.",
      {
        field: `/pricing_schemes/@billing_cycle_sequence==${sequenceOf(unbillable)}/pricing_scheme/fixed_price/value`,
        location: "body",
      },
    );
  }

  for (const cycle of cycles) {
    const entry = schemeFor(cycle);
    if (!entry) continue;
    const value = toCents(
      asObject(asObject(entry.pricing_scheme).fixed_price).value,
    );
    if (asString(cycle.tenure_type) === "REGULAR")
      await setPlanPrice(id, { amount: value, currency: planCurrency });
    if (asString(cycle.tenure_type) === "TRIAL") {
      await setPlanTrialPrice(id, value);
    }
  }
  // Only a plan that declared its cycles keeps a stored list; one that did
  // not goes on rebuilding from the columns just written. storedCycle is
  // what makes the served price and the billed price the same number.
  if (stored) {
    await setPlanBillingCycles(
      id,
      stored.map((cycle) => {
        const entry = schemeFor(cycle);
        return entry
          ? storedCycle(
              { ...cycle, pricing_scheme: entry.pricing_scheme },
              planCurrency,
            )
          : cycle;
      }),
    );
  }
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
  const plans = await getSyncedPlans();
  if (!plans.some((p) => p.id === id)) return notFound(`Plan ${id} not found`);

  // The patch body is a JSON ARRAY. Since #257 the vendored slice carries
  // this route's `patch_request`, so the gate has already refused a non-array
  // body and a member whose `op` is missing or outside PayPal's six. What
  // arrives here is an array, or undefined when the request carried no body
  // at all — which is what the coercion is for.
  //
  // Nothing else moved to the gate, because nothing else is the document's:
  // it publishes no `minItems`, types `value` as anything JSON Patch allows,
  // and lists four patchable paths where this emulator models two.
  const operations: unknown[] = Array.isArray(body) ? body : [];

  // An empty patch changes nothing and PayPal answers 204, measured
  // credentialed on this very route (#418, three probe rounds): `[]` earns
  // `204 No Content` on the plan, subscription and product patches alike.
  // This handler used to refuse it 422 INVALID_PARAMETER_VALUE, a rule the
  // published document does not make — `patch_request` has no `minItems` —
  // and PayPal does not enforce. Two routes DO refuse a no-op, each with
  // its own name: `PATCH /v1/notifications/webhooks/{webhook_id}`
  // (WEBHOOK_PATCH_REQUEST_NO_CHANGE, #418) and
  // `PATCH /v2/checkout/orders/{id}/trackers/{tracker_id}` (`/op`
  // MISSING_REQUIRED_PARAMETER, `handlePatchTracker`, #433), which is why
  // this is a rule per handler and not a shared one.
  if (operations.length === 0) return { status: 204, body: null };

  // `move` and `copy`, which PayPal refuses on this whole vocabulary with
  // its own name and a pointer at the member: lib/emulator/validate.ts
  // carries the measurement. It runs before the loop because it is a
  // judgement about the patch DOCUMENT, whatever paths the members name.
  const unsupported = unsupportedPatchOperation(operations);
  if (unsupported) return unsupported;

  const fields: { name?: string; description?: string } = {};
  for (const raw of operations) {
    const op = asObject(raw);
    if (op.op !== "replace") {
      return unprocessable(
        "INVALID_PARAMETER_VALUE",
        `Unsupported patch op "${String(op.op)}": plan fields are replaced.`,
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
        `Path "${String(op.path)}" is not patchable on a plan. PayPal ` +
          "accepts /name and /description (plus payment_preferences and taxes, " +
          "which the local emulator does not model).",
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
  const plans = await getSyncedPlans();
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
      "id must be 6 to 50 characters when supplied.",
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
  const products = await getSyncedProducts();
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

/**
 * `PATCH /v1/catalogs/products/{id}` — the `edit` link every product carries.
 * https://developer.paypal.com/docs/api/catalog-products/v1/#products_patch
 *
 * PayPal takes JSON-patch operations here and names exactly four patchable
 * paths: `/description`, `/category`, `/image_url` and `/home_url`. `/name`
 * is NOT among them — a product's name is fixed at create — and an emulator
 * that accepted one would teach a rename sandbox refuses.
 *
 * PayPal Emulator's product model holds the description and the category, so those two
 * are applied; the two URL fields are refused with a message that says why,
 * rather than accepted and dropped. 204 No Content, as PayPal answers.
 */
export async function handlePatchProduct(
  id: string,
  body: Json,
): Promise<EmulatorResponse> {
  const product = await getProductById(id);
  if (!product) return notFound(`Product ${id} not found`);

  // The patch body is a JSON ARRAY, as it is for plans and webhooks —
  // readBody hands arrays through unchanged.
  const operations: unknown[] = Array.isArray(body) ? body : [];

  // A no-op patch is 204 here too, measured on this route (#418): sandbox
  // answers `[]` with `204 No Content`, where this handler used to send a
  // 422 for a `minItems` the document does not publish. See handlePatchPlan
  // above for the whole row, and the webhook and tracker handlers for the
  // two routes that are right to refuse one (#418, #433).
  if (operations.length === 0) return { status: 204, body: null };

  const unsupported = unsupportedPatchOperation(operations);
  if (unsupported) return unsupported;

  const patched = { ...product };
  for (const raw of operations) {
    const op = asObject(raw);
    if (op.op !== "replace") {
      return validationFailure(
        invalid(
          "INVALID_PATCH_OPERATION",
          "op",
          `The operation cannot be honored: a product supports only "replace" (got "${asString(op.op) || String(op.op)}").`,
          op.op,
        ),
      );
    }
    const value = asString(op.value);
    if (op.path === "/description") {
      patched.description = value;
      continue;
    }
    if (op.path === "/category") {
      if (!value.trim()) {
        return validationFailure(
          invalid(
            "INVALID_PARAMETER_VALUE",
            "/category",
            "category cannot be patched to an empty value.",
            op.value,
          ),
        );
      }
      patched.category = value;
      continue;
    }
    return validationFailure(
      invalid(
        "FIELD_NOT_PATCHABLE",
        asString(op.path) || "path",
        `Field cannot be patched: PayPal accepts /description, /category, ` +
          `/image_url and /home_url on a product, and PayPal Emulator's catalog ` +
          `models the first two (got "${asString(op.path) || String(op.path)}"). ` +
          `A product's name and type are fixed at create.`,
        op.path,
      ),
    );
  }

  // insertProduct is an upsert, so the id, the name and the create time
  // survive the edit — which is the difference between a patch and a
  // delete-and-recreate a product cannot have (there is no DELETE).
  await insertProduct(patched);
  return { status: 204, body: null };
}
