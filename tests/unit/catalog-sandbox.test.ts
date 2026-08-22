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
  // Ids hidden from the LIST fetch (simulating pagination truncation) but
  // still resolvable by direct GET.
  hiddenFromList: new Set<string>(),
  // When > 0, createPayPalPlan succeeds this many times then throws.
  failAfterCreates: { n: Infinity },
}));

vi.mock("@/lib/env", () => ({
  getMode: async () => "sandbox",
  isOffline: async () => false,
}));

vi.mock("@/lib/paypal-api", () => ({
  getPayPalToken: async () => "TOKEN",
  fetchPayPalProducts: async () =>
    h.products.map((p) => ({ id: p.id, name: p.name })),
  fetchCatalogPlans: async () =>
    h.plans.filter((p) => !h.hiddenFromList.has(p.id)).map((p) => ({ ...p })),
  fetchCatalogPlanById: async (_t: string, id: string) => {
    const p = h.plans.find((x) => x.id === id);
    return p ? { ...p } : null;
  },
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
    if (h.failAfterCreates.n <= 0) {
      throw new Error("simulated network failure mid-apply");
    }
    h.failAfterCreates.n--;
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

  it("verifies a locked plan missing from the list by GET — no duplicate", async () => {
    // Simulate pagination truncation: the plan exists but the list omits it.
    const p = desired.plans[0];
    const lock = await readLockfile();
    const id = getPlanId(lock, "sandbox", p.key)!;
    h.hiddenFromList.add(id);

    const { diff } = await planCatalog();
    // Verified individually, so it must NOT be classified as a create.
    expect(
      diff.changes.some((c) => c.kind === "plan-create" && c.key === p.key),
    ).toBe(false);

    const before = h.plans.length;
    await applyCatalog();
    expect(h.plans.length).toBe(before); // nothing re-created
    h.hiddenFromList.clear();
  });

  it("keeps ids captured before a mid-apply failure (incremental lockfile)", async () => {
    // Start over: empty environment, empty lockfile → every plan is a create.
    h.plans.length = 0;
    rmSync(DIR, { recursive: true, force: true });

    // First create succeeds, then the network "fails".
    h.failAfterCreates.n = 1;
    await expect(applyCatalog()).rejects.toThrow(/simulated network failure/);

    // The one id PayPal already assigned survived into the lockfile.
    const lock = await readLockfile();
    const captured = desired.plans
      .map((p) => getPlanId(lock, "sandbox", p.key))
      .filter(Boolean);
    expect(captured).toHaveLength(1);

    // Recovery: the next apply creates only the remaining plans — the captured
    // one is not minted again as a duplicate.
    h.failAfterCreates.n = Infinity;
    const res = await applyCatalog();
    expect(res.applied.filter((a) => a.action === "create-plan")).toHaveLength(
      desired.plans.length - 1,
    );
    expect(h.plans.length).toBe(desired.plans.length);
  });
});
