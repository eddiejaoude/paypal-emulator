/**
 * The sandbox apply path, without a real PayPal account: env + the PayPal API
 * client are mocked with a small stateful fake, and the lockfile is real (on a
 * throwaway path). This exercises the part Phase 3 is really about — PayPal
 * assigns plan ids, apply captures them in the lockfile, and the resolver maps
 * logical keys to them.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { rmSync } from "node:fs";
import { at } from "../support/at";
import { tempDataDir } from "../support/temp-data-dir";

// The apply path asks which profile is active to pick the lockfile slot, and
// that read goes through state.json in the data dir. Without a throwaway one
// it was the developer's real credential file, which `readState` moves aside
// as `state.json.corrupt-<stamp>` when it does not parse — a green run that
// hides their plaintext profiles under a name nothing looks for (#285).
// `credentials: false` (no stored profile) is also what every `"sandbox"`
// slot assertion below needs: with a profile stored the ids are recorded
// under `sandbox:<id>` instead, so the developer's own `.paypal-emulator` decided
// whether this file passed.
tempDataDir("catalog-sandbox", { environment: "sandbox", credentials: false });

const DIR = ".tmp-sandbox-unit";
process.env.PAYPAL_EMULATOR_CATALOG_LOCKFILE = `${DIR}/paypal.catalog.lock.json`;

// Stateful fake of the environment's live catalog, shared with the mocks.
const h = vi.hoisted(() => ({
  products: [] as Array<{ id: string; name: string }>,
  plans: [] as Array<{
    id: string;
    name: string;
    description: string;
    status: string;
    price: number;
    currency: string;
    interval: string;
    intervalCount: number;
    productId: string;
    trial?: { days: number; price: number };
  }>,
  seq: { n: 0 },
  // Ids hidden from the LIST fetch (simulating pagination truncation) but
  // still resolvable by direct GET.
  hiddenFromList: new Set<string>(),
  // When > 0, createPayPalPlan succeeds this many times then throws.
  failAfterCreates: { n: Infinity },
  // Every PayPal-Request-Id apply sent, per call — a create that doesn't pass
  // a derived one can duplicate a plan across separate applies.
  requestIds: [] as string[],
  // Calls to the two endpoints added for name/description and status drift.
  patched: [] as Array<{
    id: string;
    fields: Array<{ field: string; to: string }>;
  }>,
  activated: [] as string[],
}));

vi.mock("@/lib/env", () => ({
  getMode: async () => "sandbox",
  isOffline: async () => false,
}));

vi.mock("@/lib/paypal-api", () => ({
  getPayPalToken: async () => "TOKEN",
  fetchPayPalProducts: async () =>
    h.products.map((p) => ({ id: p.id, name: p.name })),
  // The live read answers a LivePlan: the price as an amount with its
  // currency, the way toLivePlan parses PayPal's fixed_price.
  fetchCatalogPlans: async () =>
    h.plans
      .filter((p) => !h.hiddenFromList.has(p.id))
      .map(({ price, currency, ...p }) => ({
        ...p,
        price: { amount: price, currency },
      })),
  fetchCatalogPlanById: async (_t: string, id: string) => {
    const p = h.plans.find((x) => x.id === id);
    if (!p) return null;
    const { price, currency, ...rest } = p;
    return { ...rest, price: { amount: price, currency } };
  },
  createPayPalProduct: async (
    _t: string,
    input: { id: string; name: string },
    requestId?: string,
  ) => {
    h.requestIds.push(String(requestId));
    h.products.push({ id: input.id, name: input.name });
    return { id: input.id };
  },
  createPayPalPlan: async (
    _t: string,
    input: {
      name: string;
      description: string;
      productId: string;
      price: number;
      currency: string;
      interval: string;
      intervalCount: number;
      trial?: { days: number; price: number };
    },
    requestId?: string,
  ) => {
    if (h.failAfterCreates.n <= 0) {
      throw new Error("simulated network failure mid-apply");
    }
    h.failAfterCreates.n--;
    h.requestIds.push(String(requestId));
    // PayPal assigns the id and ignores any we send — the crux of Phase 3.
    const id = `P-SBX-${++h.seq.n}`;
    h.plans.push({
      id,
      name: input.name,
      description: input.description,
      status: "ACTIVE",
      price: input.price,
      currency: input.currency,
      interval: input.interval,
      intervalCount: input.intervalCount,
      productId: input.productId,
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
  updatePayPalPlanDetails: async (
    _t: string,
    planId: string,
    fields: Array<{ field: "name" | "description"; to: string }>,
  ) => {
    h.patched.push({ id: planId, fields });
    const p = h.plans.find((x) => x.id === planId);
    if (!p) return;
    for (const f of fields) p[f.field] = f.to;
  },
  activatePayPalPlan: async (_t: string, planId: string) => {
    h.activated.push(planId);
    const p = h.plans.find((x) => x.id === planId);
    if (p) p.status = "ACTIVE";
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
    const p = at(desired.plans, 0);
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

  it("sends a DERIVED PayPal-Request-Id on every create", async () => {
    // A random per-call key only dedupes retries inside one apply. These keys
    // are derived from the logical identity, so a create whose id never
    // reached the lockfile is replayed — not duplicated — by the next apply.
    expect(h.requestIds).toContain("catalog:product:ACME_PRO");
    for (const p of desired.plans) {
      expect(h.requestIds).toContain(`catalog:plan:${p.key}`);
    }
    // No random ids: every create carried one.
    expect(h.requestIds).not.toContain("undefined");
  });

  it("a rename patches the plan in place and keeps the id", async () => {
    const p = at(desired.plans, 0);
    const lock = await readLockfile();
    const id = getPlanId(lock, "sandbox", p.key)!;
    h.patched.length = 0;

    // Drift: somebody renamed the plan (and cleared its description) in the
    // PayPal dashboard.
    const livePlan = h.plans.find((x) => x.id === id)!;
    livePlan.name = "Renamed in the dashboard";
    livePlan.description = "edited too";

    const { diff } = await planCatalog();
    const change = diff.changes.find((c) => c.kind === "plan-update")!;
    expect(change.id).toBe(id);

    const res = await applyCatalog();
    expect(
      res.applied.some((a) => a.action === "update-details" && a.id === id),
    ).toBe(true);
    expect(h.patched).toEqual([
      {
        id,
        fields: [
          { field: "name", from: "Renamed in the dashboard", to: p.name },
          { field: "description", from: "edited too", to: p.description },
        ],
      },
    ]);
    expect(livePlan.name).toBe(p.name);
    // Reconciled, and now in sync.
    expect(hasPendingWork((await planCatalog()).diff)).toBe(false);
  });

  it("reactivates a plan PayPal no longer holds as ACTIVE", async () => {
    const p = at(desired.plans, 0);
    const lock = await readLockfile();
    const id = getPlanId(lock, "sandbox", p.key)!;
    h.activated.length = 0;

    h.plans.find((x) => x.id === id)!.status = "INACTIVE";

    const { diff } = await planCatalog();
    expect(diff.changes.some((c) => c.kind === "plan-activate")).toBe(true);

    const res = await applyCatalog();
    expect(
      res.applied.some((a) => a.action === "activate-plan" && a.id === id),
    ).toBe(true);
    expect(h.activated).toEqual([id]);
    expect(h.plans.find((x) => x.id === id)!.status).toBe("ACTIVE");
    // Same id — no plan was recreated to fix a status.
    const lockAfter = await readLockfile();
    expect(getPlanId(lockAfter, "sandbox", p.key)).toBe(id);
  });

  it("refuses to apply anything when a plan was moved to another product", async () => {
    const p = at(desired.plans, 0);
    const lock = await readLockfile();
    const id = getPlanId(lock, "sandbox", p.key)!;
    const livePlan = h.plans.find((x) => x.id === id)!;
    livePlan.productId = "LEGACY_PRODUCT";
    h.patched.length = 0;

    const res = await applyCatalog();
    expect(res.blocked).toBe(true);
    expect(res.applied).toHaveLength(0);
    expect(h.patched).toHaveLength(0);

    livePlan.productId = p.productId;
  });

  it("resolves a logical key to the captured id", async () => {
    const p = at(desired.plans, 0);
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
    const p = at(desired.plans, 0);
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
    const p = at(desired.plans, 0);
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
