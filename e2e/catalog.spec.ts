import type { APIRequestContext } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { MOCK, approveOrder, authed, createSubscription } from "./support/api";
import { at } from "@/tests/support/at";

/**
 * Catalog-as-code, offline end to end: plan → apply → the plans and product
 * exist in the emulator → a subscription can be created against a *resolved*
 * plan id (proving the deterministic id the app would resolve is real) →
 * re-apply is idempotent → a dashboard-style price edit, rename, and
 * deactivation each show as drift and re-apply in place.
 *
 * Runs against the sample paypal.catalog.ts (acme-pro + pro-monthly with a
 * 14-day trial in USD/EUR + pro-annual). Ids are deterministic offline, so
 * they're asserted as literals — that also guards the id scheme.
 *
 * @route /api/catalog/[action]
 */

const MONTHLY_USD = "P-OFFLINE-PRO_MONTHLY-USD";
const ANNUAL_USD = "P-OFFLINE-PRO_ANNUAL-USD";

interface Change {
  kind: string;
  key: string;
  id: string;
  from?: number;
  to?: number;
  summary?: string;
  liveStatus?: string;
  fields?: Array<{ field: string; from: string; to: string }>;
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
      await request.get(`${MOCK}/v1/catalogs/products`, {
        headers: await authed(request),
      })
    ).json()) as { products: Array<{ id: string }> };
    expect(products.products.map((p) => p.id)).toContain("ACME_PRO");

    const plans = (await (
      await request.get(`${MOCK}/v1/billing/plans`, {
        // The cycles are the representation's (#847).
        headers: {
          ...(await authed(request)),
          Prefer: "return=representation",
        },
      })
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
    const created = await createSubscription(request, {
      planId: MONTHLY_USD,
      email: "catalog-e2e@test.example.com",
    });
    expect(created.id).toMatch(/^I-/);
    expect(created.status).toBe("APPROVAL_PENDING");

    await approveOrder(request, created.id);

    const got = (await (
      await request.get(`${MOCK}/v1/billing/subscriptions/${created.id}`, {
        headers: await authed(request),
      })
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
        headers: await authed(request),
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
      await request.get(`${MOCK}/v1/billing/plans`, {
        headers: {
          ...(await authed(request)),
          Prefer: "return=representation",
        },
      })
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

  test("a dashboard-style rename shows as drift, then PATCHes back", async ({
    request,
  }) => {
    // Simulate somebody renaming the plan and editing its description in the
    // PayPal dashboard — both are mutable, so this is drift, not a revision.
    const patch = await request.patch(
      `${MOCK}/v1/billing/plans/${ANNUAL_USD}`,
      {
        headers: await authed(request),
        data: [
          { op: "replace", path: "/name", value: "Pro — Yearly (renamed)" },
          { op: "replace", path: "/description", value: "edited in PayPal" },
        ],
      },
    );
    expect(patch.status()).toBe(204);

    const plan = (await post(request, "/api/catalog/plan", { env: "offline" }))
      .body as PlanResponse;
    const change = plan.changes.find(
      (c) => c.kind === "plan-update" && c.key === "pro-annual@USD",
    )!;
    expect(change.fields?.map((f) => f.field)).toEqual(["name", "description"]);
    expect(at(change.fields ?? [], 0).from).toBe("Pro — Yearly (renamed)");
    expect(plan.blocked).toBe(false);

    const applied = (
      await post(request, "/api/catalog/apply", { env: "offline" })
    ).body as ApplyResponse;
    expect(applied.applied).toContainEqual({
      action: "update-details",
      key: "pro-annual@USD",
      id: ANNUAL_USD,
    });

    // The emulator now holds the committed name again — same plan id.
    const plans = (await (
      await request.get(`${MOCK}/v1/billing/plans`, {
        headers: await authed(request),
      })
    ).json()) as { plans: Array<{ id: string; name: string }> };
    expect(plans.plans.find((p) => p.id === ANNUAL_USD)!.name).toBe(
      "Pro annual",
    );

    const status = (await (
      await request.get("/api/catalog/status?env=offline")
    ).json()) as { drift: boolean };
    expect(status.drift).toBe(false);
  });

  test("a plan deactivated in PayPal is drift, and apply reactivates it", async ({
    request,
  }) => {
    const off = await request.post(
      `${MOCK}/v1/billing/plans/${ANNUAL_USD}/deactivate`,
      { headers: await authed(request), data: {} },
    );
    expect(off.status()).toBe(204);

    const plan = (await post(request, "/api/catalog/plan", { env: "offline" }))
      .body as PlanResponse;
    const change = plan.changes.find(
      (c) => c.kind === "plan-activate" && c.key === "pro-annual@USD",
    )!;
    expect(change.liveStatus).toBe("INACTIVE");
    expect(change.summary).toContain("activate plan pro-annual@USD");
    expect(plan.drift).toBe(true);

    const applied = (
      await post(request, "/api/catalog/apply", { env: "offline" })
    ).body as ApplyResponse;
    expect(applied.applied).toContainEqual({
      action: "activate-plan",
      key: "pro-annual@USD",
      id: ANNUAL_USD,
    });

    const plans = (await (
      await request.get(`${MOCK}/v1/billing/plans`, {
        headers: await authed(request),
      })
    ).json()) as { plans: Array<{ id: string; status: string }> };
    expect(plans.plans.find((p) => p.id === ANNUAL_USD)!.status).toBe("ACTIVE");
  });

  test("the emulator refuses a patch path PayPal doesn't allow", async ({
    request,
  }) => {
    const patch = await request.patch(
      `${MOCK}/v1/billing/plans/${MONTHLY_USD}`,
      {
        headers: await authed(request),
        data: [{ op: "replace", path: "/product_id", value: "OTHER_PRODUCT" }],
      },
    );
    expect(patch.status()).toBe(422);
    const body: { details?: Array<{ issue: string }> } = await patch.json();
    expect(at(body.details ?? [], 0).issue).toBe("INVALID_PATCH_PATH");
  });

  test("the control endpoint refuses a cross-origin browser page", async ({
    request,
  }) => {
    // A drive-by page can POST cross-origin without a preflight; CORS would
    // only stop it READING the answer. GET is gated too — status and plan
    // report what the developer's account holds.
    for (const call of [
      request.post("/api/catalog/apply", {
        data: { env: "offline" },
        headers: { origin: "https://evil.example.com" },
      }),
      request.get("/api/catalog/status?env=offline", {
        headers: { origin: "https://evil.example.com" },
      }),
    ]) {
      const res = await call;
      expect(res.status()).toBe(403);
      const body: { name?: string } = await res.json();
      expect(body.name).toBe("PAYPAL_EMULATOR_FORBIDDEN_ORIGIN");
    }
  });

  test("a request addressed to anything but localhost never reaches it", async ({
    request,
  }) => {
    const res = await request.get("/api/catalog/status?env=offline", {
      headers: { host: "paypal-emulator.internal.example.com" },
    });
    // The host gate (proxy.ts) answers first, so the endpoint is unreachable
    // off this machine no matter how PayPal Emulator is bound. A Host that is
    // not the tunnel is told why, as JSON, and never reaches the route (#1221).
    // Its own Host refusal — the second layer, for a bind where that gate
    // isn't in front — is unit-tested (tests/unit/local-control-gate.test.ts).
    expect(res.status()).toBe(403);
    const body = (await res.json()) as { name: string; message: string };
    expect(body.name).toBe("PAYPAL_EMULATOR_FORBIDDEN_HOST");
    expect(body.message).toContain(
      "This request was addressed to paypal-emulator.internal.example.com.",
    );
  });

  test("rejects an env that doesn't match PayPal Emulator's mode", async ({
    request,
  }) => {
    const { status, body } = await post(request, "/api/catalog/apply", {
      env: "sandbox",
    });
    expect(status).toBe(409);
    expect((body as { name: string }).name).toBe("CATALOG_ENV_MISMATCH");
  });
});
