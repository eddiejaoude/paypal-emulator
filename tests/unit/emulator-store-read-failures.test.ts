/**
 * A store read that FAILS inside an emulator handler (#869).
 *
 * The plan, product, subscription and approval handlers used to read the
 * store with `.catch(() => [])`, so a read that failed (SQLITE_BUSY after the
 * busy timeout while a sync batch holds the write lock, say) was answered as
 * if the store were empty: a plan that exists came back 404, a list came back
 * 200 and empty, and a subscription create went through at no price under
 * "Mock Plan". PayPal answers an internal failure with 500
 * INTERNAL_SERVER_ERROR and a debug_id
 * (https://developer.paypal.com/api/rest/responses/), and the emulator route
 * already has that path for a handler that throws. These tests hold that the
 * rejection reaches it.
 *
 * Everything is real (SQLite in a temp dir, the mock route, the bearer
 * check) except the two catalog reads, which reject on demand. Every call
 * goes through the route, because the 500 envelope and its log line are the
 * route's, not the handler's.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { loopbackRequest } from "../support/loopback-request";
import { printed } from "../support/printed";
import type * as SyncStoreModule from "@/lib/sync-store";
import type * as RouteModule from "@/app/api/mock/[...path]/route";

const h = vi.hoisted(() => ({ failReads: false }));

vi.mock("@/lib/sync-store", async (importOriginal) => {
  const actual = await importOriginal<typeof SyncStoreModule>();
  const busy = new Error("SQLITE_BUSY: database is locked");
  return {
    ...actual,
    getSyncedPlans: (...args: Parameters<typeof actual.getSyncedPlans>) =>
      h.failReads ? Promise.reject(busy) : actual.getSyncedPlans(...args),
    getSyncedProducts: () =>
      h.failReads ? Promise.reject(busy) : actual.getSyncedProducts(),
  };
});

tempDataDir("store-read-failures", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

let route: typeof RouteModule;
let store: typeof SyncStoreModule;
let token: string;

// Imported here, not at the top, so the route arrives after tempDataDir has
// pointed PAYPAL_EMULATOR_DATA_DIR at the throwaway directory (the same
// pattern as tests/unit/emulator-route-failsafe.test.ts).
beforeAll(async () => {
  route = await import("@/app/api/mock/[...path]/route");
  store = await import("@/lib/sync-store");
  const { issueToken } = await import("@/lib/emulator/auth");
  token = issueToken().accessToken;
});

afterEach(() => {
  h.failReads = false;
  vi.restoreAllMocks();
});

type Method = "GET" | "POST" | "PATCH";

/** An authenticated JSON request through the mock route. */
async function call(
  method: Method,
  path: string,
  payload?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await route[method](
    loopbackRequest(`/api/mock/${path}`, method, {
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        prefer: "return=representation",
      },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    }),
  );
  const text = await res.text();
  return {
    status: res.status,
    body: (text ? JSON.parse(text) : {}) as Record<string, unknown>,
  };
}

/** A product and an ACTIVE monthly plan for it, through the emulator. */
async function createPlan(name = "Store Read Plan"): Promise<string> {
  const product = await call("POST", "v1/catalogs/products", {
    type: "SERVICE",
    name: "Store Read Product",
    category: "SOFTWARE",
  });
  expect(product.status).toBe(201);
  const plan = await call("POST", "v1/billing/plans", {
    product_id: product.body.id,
    name,
    payment_preferences: { auto_bill_outstanding: true },
    billing_cycles: [
      {
        sequence: 1,
        tenure_type: "REGULAR",
        frequency: { interval_unit: "MONTH", interval_count: 1 },
        pricing_scheme: {
          fixed_price: { value: "29.00", currency_code: "USD" },
        },
      },
    ],
  });
  expect(plan.status).toBe(201);
  return String(plan.body.id);
}

async function createSubscription(planId: string): Promise<string> {
  const res = await call("POST", "v1/billing/subscriptions", {
    plan_id: planId,
    subscriber: { email_address: "store-read@example.com" },
  });
  expect(res.status).toBe(201);
  return String(res.body.id);
}

describe("emulator handlers with a readable store", () => {
  it("handleGetPlan returns the stored plan", async () => {
    const planId = await createPlan("Readable Plan");
    const res = await call("GET", `v1/billing/plans/${planId}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: planId, name: "Readable Plan" });
  });

  it("handleListPlans lists stored plans", async () => {
    const planId = await createPlan("Listed Plan");
    const res = await call("GET", "v1/billing/plans?page_size=20&page=1");
    expect(res.status).toBe(200);
    const plans = res.body.plans as Array<Record<string, unknown>>;
    expect(plans.map((plan) => plan.id)).toContain(planId);
  });
});

/**
 * One row per handler that read the catalog through a swallowing catch.
 * `arrange` runs while the store still reads, so the request reaches the
 * read it is about (an approval needs a pending subscription, a revise an
 * ACTIVE one); only the call under test sees the failure.
 */
const cases: Array<{
  handler: string;
  arrange: () => Promise<{ method: Method; path: string; payload?: unknown }>;
}> = [
  {
    handler: "handleListPlans",
    arrange: async () => ({ method: "GET", path: "v1/billing/plans" }),
  },
  {
    handler: "handleGetPlan",
    arrange: async () => ({
      method: "GET",
      path: `v1/billing/plans/${await createPlan()}`,
    }),
  },
  {
    handler: "handleUpdatePlanPricing",
    arrange: async () => ({
      method: "POST",
      path: `v1/billing/plans/${await createPlan()}/update-pricing-schemes`,
      payload: {
        pricing_schemes: [
          {
            billing_cycle_sequence: 1,
            pricing_scheme: {
              fixed_price: { value: "39.00", currency_code: "USD" },
            },
          },
        ],
      },
    }),
  },
  {
    handler: "handlePatchPlan",
    arrange: async () => ({
      method: "PATCH",
      path: `v1/billing/plans/${await createPlan()}`,
      payload: [{ op: "replace", path: "/name", value: "Renamed" }],
    }),
  },
  {
    handler: "handlePlanStatusAction",
    arrange: async () => ({
      method: "POST",
      path: `v1/billing/plans/${await createPlan()}/deactivate`,
    }),
  },
  {
    handler: "handleListProducts",
    arrange: async () => ({ method: "GET", path: "v1/catalogs/products" }),
  },
  {
    handler: "handleCreateSubscription",
    arrange: async () => ({
      method: "POST",
      path: "v1/billing/subscriptions",
      payload: {
        plan_id: await createPlan(),
        subscriber: { email_address: "store-read@example.com" },
      },
    }),
  },
  {
    handler: "handleReviseSubscription",
    arrange: async () => {
      const id = await createSubscription(await createPlan());
      expect((await call("GET", `approve?token=${id}`)).status).toBe(200);
      return {
        method: "POST",
        path: `v1/billing/subscriptions/${id}/revise`,
        payload: { plan_id: await createPlan("Revised Plan") },
      };
    },
  },
  {
    handler: "handleApprove",
    arrange: async () => ({
      method: "GET",
      path: `approve?token=${await createSubscription(await createPlan())}`,
    }),
  },
];

describe("emulator handlers when the store read fails", () => {
  it.each(cases.map((row) => [row.handler, row] as const))(
    "%s answers 500 INTERNAL_SERVER_ERROR when the store read fails",
    async (_handler, { arrange }) => {
      const request = await arrange();
      const warn = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      h.failReads = true;

      const res = await call(request.method, request.path, request.payload);

      expect(res.status).toBe(500);
      expect(res.body.name).toBe("INTERNAL_SERVER_ERROR");
      const debugId = String(res.body.debug_id);
      expect(debugId).toMatch(/^mock-/);
      // The cause is in the server log under the debug_id the caller holds.
      const logged = warn.mock.calls.filter((args) =>
        printed(args).includes(debugId),
      );
      expect(logged).toHaveLength(1);
      expect(logged[0]?.at(-1)).toBeInstanceOf(Error);
    },
  );

  it("handleCreateSubscription does not create a subscription when the plan read fails", async () => {
    const planId = await createPlan();
    const before = (await store.getSubscribers()).length;
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    h.failReads = true;

    const res = await call("POST", "v1/billing/subscriptions", {
      plan_id: planId,
      subscriber: { email_address: "no-row@example.com" },
    });

    expect(res.status).toBe(500);
    h.failReads = false;
    const after = await store.getSubscribers();
    expect(after).toHaveLength(before);
    expect(after.some((s) => s.email === "no-row@example.com")).toBe(false);
  });
});
