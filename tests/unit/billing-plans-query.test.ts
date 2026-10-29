/**
 * The billing-plans LIST request, verified against PayPal's Subscriptions v1
 * reference (GET /v1/billing/plans).
 *
 * The bug: PayPal Emulator sent `status=ACTIVE`. That query parameter is not
 * documented — the endpoint takes `product_id`, `plan_ids`, `page_size`,
 * `page` and `total_required` — so PayPal is free to ignore it, and while it
 * did, plans PayPal reported as CREATED or INACTIVE were synced and shown
 * under "active plans". The status filter now happens in PayPal Emulator, over a
 * response that asked for nothing undocumented.
 *
 * The dashboard sync (fetchPayPalPlans) and the catalog diff
 * (fetchCatalogPlans) share one query builder, so a fix to either cannot
 * leave the other behind: both are asserted against the SAME request here.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { at } from "../support/at";

const hoisted = vi.hoisted(() => ({
  paypalRequest: vi.fn(),
}));

vi.mock("@/lib/paypal-http", () => ({
  paypalRequest: hoisted.paypalRequest,
  PayPalApiError: class PayPalApiError extends Error {
    status = 0;
  },
}));

const apiPromise = import("@/lib/paypal-api");

/** A plans-list entry, with the fields both mappers read. */
interface PlanEntry {
  id: string;
  name: string;
  status: string;
  create_time: string;
  product_id: string;
  billing_cycles: Array<{
    tenure_type: string;
    pricing_scheme: { fixed_price: { value: string; currency_code: string } };
    frequency: { interval_unit: string; interval_count: number };
  }>;
}

function plan(id: string, status: string): PlanEntry {
  return {
    id,
    name: `Plan ${id}`,
    status,
    create_time: "2026-08-01T10:00:00Z",
    product_id: "PROD-1",
    billing_cycles: [
      {
        tenure_type: "REGULAR",
        pricing_scheme: {
          fixed_price: { value: "9.99", currency_code: "USD" },
        },
        frequency: { interval_unit: "MONTH", interval_count: 1 },
      },
    ],
  };
}

const MIXED_STATUSES = [
  plan("P-ACTIVE", "ACTIVE"),
  plan("P-INACTIVE", "INACTIVE"),
  plan("P-CREATED", "CREATED"),
];

function respondWith(plans: PlanEntry[]) {
  hoisted.paypalRequest.mockReset();
  hoisted.paypalRequest.mockResolvedValue({
    data: { plans, total_pages: 1 },
    status: 200,
    headers: {},
  });
}

/** The path of the request that was issued. */
function sentPath(): string {
  return String(at(hoisted.paypalRequest.mock.calls, 0)[0]);
}

beforeEach(() => {
  hoisted.paypalRequest.mockReset();
});

describe("billing plans list request", () => {
  it("sends only documented query parameters", async () => {
    const { fetchPayPalPlans } = await apiPromise;
    respondWith(MIXED_STATUSES);

    await fetchPayPalPlans("TOKEN");

    const path = sentPath();
    const params = new URLSearchParams(path.slice(path.indexOf("?") + 1));
    expect(path.startsWith("/v1/billing/plans?")).toBe(true);
    expect(params.get("status")).toBeNull();
    expect(params.get("page_size")).toBe("20");
    expect(params.get("page")).toBe("1");
    expect(params.get("total_required")).toBe("true");
    expect([...params.keys()].sort()).toEqual([
      "page",
      "page_size",
      "total_required",
    ]);
  });

  it("asks for full representations, or every plan syncs at $0", async () => {
    const { fetchPayPalPlans } = await apiPromise;
    respondWith(MIXED_STATUSES);

    await fetchPayPalPlans("TOKEN");

    const opts = at(hoisted.paypalRequest.mock.calls, 0)[1] as {
      headers?: Record<string, string>;
    };
    expect(opts.headers?.Prefer).toBe("return=representation");
  });

  it("issues the same request for the dashboard sync and the catalog diff", async () => {
    const { fetchPayPalPlans, fetchCatalogPlans } = await apiPromise;

    respondWith(MIXED_STATUSES);
    await fetchPayPalPlans("TOKEN");
    const syncPath = sentPath();

    respondWith(MIXED_STATUSES);
    await fetchCatalogPlans("TOKEN");
    const catalogPath = sentPath();

    expect(catalogPath).toBe(syncPath);
  });
});

describe("plan status filtering", () => {
  it("keeps only ACTIVE plans for the dashboard", async () => {
    const { fetchPayPalPlans } = await apiPromise;
    respondWith(MIXED_STATUSES);

    const plans = await fetchPayPalPlans("TOKEN");

    expect(plans.map((p) => p.id)).toEqual(["P-ACTIVE"]);
    expect(at(plans, 0).status).toBe("ACTIVE");
    // The price still comes from the REGULAR cycle, amount with currency.
    expect(at(plans, 0).price).toEqual({ amount: 9.99, currency: "USD" });
  });

  it("keeps every status for the catalog diff, verbatim", async () => {
    const { fetchCatalogPlans } = await apiPromise;
    respondWith(MIXED_STATUSES);

    const plans = await fetchCatalogPlans("TOKEN");

    // A plan that isn't ACTIVE is a difference to report, not a plan to
    // re-create, so the diff engine has to see it.
    expect(plans.map((p) => p.id)).toEqual([
      "P-ACTIVE",
      "P-INACTIVE",
      "P-CREATED",
    ]);
    // Not narrowed to ACTIVE/INACTIVE: CREATED is a real third status, and the
    // drift line the developer reads names the status PayPal actually holds
    // ("activate plan pro-monthly@USD (CREATED here)").
    expect(plans.map((p) => p.status)).toEqual([
      "ACTIVE",
      "INACTIVE",
      "CREATED",
    ]);
  });
});
