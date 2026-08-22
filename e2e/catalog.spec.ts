import { test, expect, type APIRequestContext } from "@playwright/test";

/**
 * Catalog-as-code, offline end to end: plan → apply → the plans and product
 * exist in the emulator → a subscription can be created against a *resolved*
 * plan id (proving the deterministic id the app would resolve is real) →
 * re-apply is idempotent → a dashboard-style price edit shows as drift and
 * re-applies.
 *
 * Runs against the sample paypal.catalog.ts (studio-pro + pro-monthly with a
 * 14-day trial in USD/EUR + pro-annual). Ids are deterministic offline, so
 * they're asserted as literals — that also guards the id scheme.
 */

const MOCK = "/api/mock";
const MONTHLY_USD = "P-OFFLINE-PRO_MONTHLY-USD";
const ANNUAL_USD = "P-OFFLINE-PRO_ANNUAL-USD";

interface Change {
  kind: string;
  key: string;
  id: string;
  from?: number;
  to?: number;
}
interface PlanResponse {
  mode: string;
  changes: Change[];
  blocked: boolean;
  summary: { create: number; update: number; blocked: number };
  drift?: boolean;
}
interface ApplyResponse {
  mode: string;
  applied: Array<{ action: string; key: string; id: string }>;
  blocked: boolean;
}

async function post(
  request: APIRequestContext,
  path: string,
  data: unknown,
): Promise<{ status: number; body: unknown }> {
  const res = await request.post(path, { data });
  return { status: res.status(), body: await res.json().catch(() => ({})) };
}

test.describe("catalog-as-code (offline)", () => {
  // Order-independent: this suite shares the e2e database with the catalog
  // dashboard spec, so it reconciles the catalog itself rather than assuming a
  // never-applied start. The fresh "creates" classification is covered by the
  // unit tests (tests/unit/catalog.test.ts).
  test("apply reconciles the catalog into offline and is idempotent", async ({
    request,
  }) => {
    const first = await post(request, "/api/catalog/apply", { env: "offline" });
    expect(first.status).toBe(200);
    expect((first.body as ApplyResponse).blocked).toBe(false);

    // A second apply has nothing to do.
    const second = await post(request, "/api/catalog/apply", {
      env: "offline",
    });
    expect((second.body as ApplyResponse).applied).toHaveLength(0);

    // Status agrees: in sync, no drift.
    const status = (await (
      await request.get("/api/catalog/status?env=offline")
    ).json()) as { drift: boolean; blocked: boolean };
    expect(status.drift).toBe(false);
    expect(status.blocked).toBe(false);
  });

  test("the product and plans are live in the emulator", async ({
    request,
  }) => {
    const products = (await (
      await request.get(`${MOCK}/v1/catalogs/products`)
    ).json()) as { products: Array<{ id: string }> };
    expect(products.products.map((p) => p.id)).toContain("STUDIO_PRO");

    const plans = (await (
      await request.get(`${MOCK}/v1/billing/plans`)
    ).json()) as {
      plans: Array<{
        id: string;
        billing_cycles: Array<{ tenure_type: string }>;
      }>;
    };
    const monthly = plans.plans.find((p) => p.id === MONTHLY_USD);
    expect(monthly).toBeTruthy();
    // The 14-day trial survived the round-trip as a TRIAL billing cycle.
    expect(monthly!.billing_cycles.some((c) => c.tenure_type === "TRIAL")).toBe(
      true,
    );
    expect(plans.plans.map((p) => p.id)).toContain(ANNUAL_USD);
  });

  test("a subscription can be created against a resolved plan id", async ({
    request,
  }) => {
    const create = await post(request, `${MOCK}/v1/billing/subscriptions`, {
      plan_id: MONTHLY_USD,
      subscriber: { email_address: "catalog-e2e@test.example.com" },
    });
    expect(create.status).toBe(201);
    const created = create.body as { id: string; status: string };
    expect(created.id).toMatch(/^I-/);
    expect(created.status).toBe("APPROVAL_PENDING");

    const approve = await request.get(`${MOCK}/approve?token=${created.id}`);
    expect(approve.status()).toBe(200);

    const got = (await (
      await request.get(`${MOCK}/v1/billing/subscriptions/${created.id}`)
    ).json()) as { status: string; plan_id: string };
    expect(got.status).toBe("ACTIVE");
    expect(got.plan_id).toBe(MONTHLY_USD);
  });

  test("a dashboard-style price edit shows as drift, then re-applies", async ({
    request,
  }) => {
    // Simulate someone changing the price in the PayPal dashboard.
    const edit = await request.post(
      `${MOCK}/v1/billing/plans/${MONTHLY_USD}/update-pricing-schemes`,
      {
        data: {
          pricing_schemes: [
            {
              billing_cycle_sequence: 2,
              pricing_scheme: {
                fixed_price: { value: "25.00", currency_code: "USD" },
              },
            },
          ],
        },
      },
    );
    expect(edit.status()).toBe(204);

    // Status now reports drift.
    const status = (await (
      await request.get("/api/catalog/status?env=offline")
    ).json()) as { drift: boolean; summary: { update: number } };
    expect(status.drift).toBe(true);
    expect(status.summary.update).toBe(1);

    // Plan classifies it as a mutable price update, 25 → 20.
    const plan = (await post(request, "/api/catalog/plan", { env: "offline" }))
      .body as PlanResponse;
    const change = plan.changes.find((c) => c.kind === "plan-price-update")!;
    expect(change.key).toBe("pro-monthly@USD");
    expect(change.from).toBe(25);
    expect(change.to).toBe(20);

    // Apply resets it to the committed value.
    const applied = (
      await post(request, "/api/catalog/apply", {
        env: "offline",
      })
    ).body as ApplyResponse;
    expect(applied.applied.some((a) => a.action === "update-price")).toBe(true);

    const plans = (await (
      await request.get(`${MOCK}/v1/billing/plans`)
    ).json()) as {
      plans: Array<{
        id: string;
        billing_cycles: Array<{
          tenure_type: string;
          pricing_scheme?: { fixed_price?: { value: string } };
        }>;
      }>;
    };
    const monthly = plans.plans.find((p) => p.id === MONTHLY_USD)!;
    const regular = monthly.billing_cycles.find(
      (c) => c.tenure_type === "REGULAR",
    )!;
    expect(regular.pricing_scheme?.fixed_price?.value).toBe("20.00");
  });

  test("rejects an env that doesn't match Studio's mode", async ({
    request,
  }) => {
    const { status, body } = await post(request, "/api/catalog/apply", {
      env: "sandbox",
    });
    expect(status).toBe(409);
    expect((body as { name: string }).name).toBe("CATALOG_ENV_MISMATCH");
  });
});
