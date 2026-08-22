/**
 * The sandbox apply path, without a real PayPal account: env + the PayPal API
 * client are mocked with a small stateful fake, and the lockfile is real (on a
 * throwaway path). This exercises the part Phase 3 is really about — PayPal
 * assigns plan ids, apply captures them in the lockfile, and the resolver maps
 * logical keys to them.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { rmSync } from "node:fs";

const DIR = ".tmp-sandbox-unit";
process.env.STUDIO_CATALOG_LOCKFILE = `${DIR}/paypal.catalog.lock.json`;

// Stateful fake of the environment's live catalog, shared with the mocks.
const h = vi.hoisted(() => ({
  products: [] as Array<{ id: string; name: string }>,
  plans: [] as Array<{
    id: string;
    name: string;
    status: string;
    price: number;
    currency: string;
    interval: string;
    intervalCount: number;
    trial?: { days: number; price: number };
  }>,
  seq: { n: 0 },
}));

vi.mock("@/lib/env", () => ({
  getMode: async () => "sandbox",
  isOffline: async () => false,
}));

vi.mock("@/lib/paypal-api", () => ({
  getPayPalToken: async () => "TOKEN",
  fetchPayPalProducts: async () =>
    h.products.map((p) => ({ id: p.id, name: p.name })),
  fetchCatalogPlans: async () => h.plans.map((p) => ({ ...p })),
  createPayPalProduct: async (
    _t: string,
    input: { id: string; name: string },
  ) => {
    h.products.push({ id: input.id, name: input.name });
    return { id: input.id };
  },
  createPayPalPlan: async (
    _t: string,
    input: {
      name: string;
      price: number;
      currency: string;
      interval: string;
      intervalCount: number;
      trial?: { days: number; price: number };
    },
  ) => {
    // PayPal assigns the id and ignores any we send — the crux of Phase 3.
    const id = `P-SBX-${++h.seq.n}`;
    h.plans.push({
      id,
      name: input.name,
      status: "ACTIVE",
      price: input.price,
      currency: input.currency,
      interval: input.interval,
      intervalCount: input.intervalCount,
      ...(input.trial ? { trial: input.trial } : {}),
    });
    return { id };
  },
  updatePayPalPlanPricing: async (
    _t: string,
    planId: string,
    opts: { price: number },
  ) => {
    const p = h.plans.find((x) => x.id === planId);
    if (p) p.price = opts.price;
  },
}));

// Import AFTER the mocks are registered.
import { applyCatalog, planCatalog } from "@/lib/catalog/apply";
import { planId } from "@/lib/catalog/resolve";
import { readLockfile, getPlanId } from "@/lib/catalog/lockfile";
import { hasPendingWork } from "@/lib/catalog/diff";
import { normalizeCatalog } from "@/lib/catalog/schema";
import catalog from "@/paypal.catalog";

const desired = normalizeCatalog(catalog);

beforeAll(() => rmSync(DIR, { recursive: true, force: true }));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

describe("sandbox apply (mocked PayPal)", () => {
  it("resolver throws before anything is applied", async () => {
    const p = desired.plans[0];
    await expect(planId(p.planKey, p.currency)).rejects.toThrow(
      /catalog:apply -- sandbox/,
    );
  });

  it("captures PayPal-assigned ids in the lockfile", async () => {
    const res = await applyCatalog();
    expect(res.blocked).toBe(false);
    expect(res.applied.some((a) => a.action === "create-plan")).toBe(true);

    const lock = await readLockfile();
    for (const p of desired.plans) {
      const id = getPlanId(lock, "sandbox", p.key);
      expect(id).toBeTruthy();
      // A PayPal-assigned id, not our deterministic offline id.
      expect(id).toMatch(/^P-SBX-/);
    }
  });

  it("resolves a logical key to the captured id", async () => {
    const p = desired.plans[0];
    const lock = await readLockfile();
    const expected = getPlanId(lock, "sandbox", p.key);
    await expect(planId(p.planKey, p.currency)).resolves.toBe(expected);
  });

  it("re-apply is idempotent", async () => {
    const { diff } = await planCatalog();
    expect(hasPendingWork(diff)).toBe(false);
    const res = await applyCatalog();
    expect(res.applied).toHaveLength(0);
  });

  it("a price change updates in place and keeps the id", async () => {
    const p = desired.plans[0];
    const lock = await readLockfile();
    const id = getPlanId(lock, "sandbox", p.key)!;

    // Drift: change the live price out from under the catalog.
    h.plans.find((x) => x.id === id)!.price = p.price + 5;

    const { diff } = await planCatalog();
    expect(diff.summary.update).toBeGreaterThanOrEqual(1);

    const res = await applyCatalog();
    expect(
      res.applied.some((a) => a.action === "update-price" && a.id === id),
    ).toBe(true);
    // Reconciled to the catalog price, same id.
    expect(h.plans.find((x) => x.id === id)!.price).toBe(p.price);
    const lock2 = await readLockfile();
    expect(getPlanId(lock2, "sandbox", p.key)).toBe(id);
  });
});
