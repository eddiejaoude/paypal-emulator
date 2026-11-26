/**
 * A subscription's return leg from PayPal Emulator's approval page (#1191).
 *
 * PayPal returns a subscription with `?subscription_id=I-…&ba_token=BA-…&
 * token=…`, the shape lib/approval-return.ts reads on a real sandbox return,
 * not the order's `?token=&PayerID=`. A handler that reads
 * `subscription_id` must get it offline too, for a new subscription and for
 * a plan change (revise) alike, and a refused return_url must come back as
 * refused rather than vanish.
 *
 * Real SQLite in a temp dir, driven through handleEmulatorRequest and the
 * approval page's own Server Action.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type * as HandlersModule from "@/lib/emulator/handlers";
import type * as ApprovalActions from "@/app/actions/approval";
import type { EmulatorResponse } from "@/lib/emulator/wire";

// The action refuses a non-local caller (assertLocalRequest, #525), which
// reads a Host from the request context: the dashboard's own loopback.
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

tempDataDir("subscription-return", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

let handlers: typeof HandlersModule;
let approval: typeof ApprovalActions;
let token: string;

// Imported after tempDataDir points the data directory at the temp dir, as
// every emulator test file here does (tests/support/temp-data-dir.ts).
beforeAll(async () => {
  handlers = await import("@/lib/emulator/handlers");
  approval = await import("@/app/actions/approval");
  const { issueToken } = await import("@/lib/emulator/auth");
  token = issueToken().accessToken;
});

function call(
  method: string,
  segments: string[],
  payload: Record<string, unknown> = {},
): Promise<EmulatorResponse> {
  return handlers.handleEmulatorRequest(
    method,
    segments,
    payload,
    new URLSearchParams(),
    { headers: new Headers({ authorization: `Bearer ${token}` }) },
  );
}

function idOf(res: EmulatorResponse): string {
  const body = (res.body ?? {}) as Record<string, unknown>;
  return String(body.id);
}

const RETURN_URL = "https://app.example.com/billing/welcome";
const CANCEL_URL = "https://app.example.com/billing/plans";

async function createPlan(price: string): Promise<string> {
  const product = await call("POST", ["v1", "catalogs", "products"], {
    type: "SERVICE",
    name: "Return Query Product",
  });
  expect(product.status).toBe(201);
  const plan = await call("POST", ["v1", "billing", "plans"], {
    product_id: idOf(product),
    name: `Plan ${price}`,
    billing_cycles: [
      {
        sequence: 1,
        tenure_type: "REGULAR",
        frequency: { interval_unit: "MONTH", interval_count: 1 },
        pricing_scheme: { fixed_price: { value: price, currency_code: "USD" } },
      },
    ],
    payment_preferences: { auto_bill_outstanding: true },
  });
  expect(plan.status).toBe(201);
  return idOf(plan);
}

async function createSubscription(
  planId: string,
  applicationContext?: Record<string, unknown>,
): Promise<string> {
  const res = await call("POST", ["v1", "billing", "subscriptions"], {
    plan_id: planId,
    subscriber: { email_address: "returning@example.com" },
    ...(applicationContext && { application_context: applicationContext }),
  });
  expect(res.status).toBe(201);
  return idOf(res);
}

/** The query PayPal appends for subscription `id`, from its suffix. */
function subscriptionQuery(id: string): string {
  const suffix = id.slice(2);
  return `subscription_id=${id}&ba_token=BA-${suffix}&token=EC-${suffix}`;
}

describe("a subscription's return leg", () => {
  it("happy path: approving returns subscription_id, ba_token and token, and no PayerID", async () => {
    const planId = await createPlan("19.00");
    const id = await createSubscription(planId, {
      return_url: RETURN_URL,
      cancel_url: CANCEL_URL,
    });
    expect(id).toMatch(/^I-/);

    const approved = await approval.approveOrderAction(id);
    expect(approved).toEqual({
      success: true,
      message: expect.stringContaining(`subscription ${id} is ACTIVE`),
      returnUrl: `${RETURN_URL}?${subscriptionQuery(id)}`,
    });
    expect(approved.success && approved.returnUrl).not.toContain("PayerID");
  });

  it("happy path: a plan change approved after revise returns the subscription query", async () => {
    const oldPlan = await createPlan("19.00");
    const newPlan = await createPlan("39.00");
    const id = await createSubscription(oldPlan);
    expect((await approval.approveOrderAction(id)).success).toBe(true);

    const revised = await call(
      "POST",
      ["v1", "billing", "subscriptions", id, "revise"],
      {
        plan_id: newPlan,
        application_context: {
          return_url: `${RETURN_URL}?change=1`,
          cancel_url: CANCEL_URL,
        },
      },
    );
    expect(revised.status).toBe(200);

    expect(await approval.approveOrderAction(id)).toEqual({
      success: true,
      message: expect.stringContaining(
        `subscription ${id} is now on Plan 39.00`,
      ),
      returnUrl: `${RETURN_URL}?change=1&${subscriptionQuery(id)}`,
    });
  });

  it("boundary: a custom-scheme return_url is returned to follow, with the query", async () => {
    const planId = await createPlan("19.00");
    const id = await createSubscription(planId, {
      return_url: "myapp://billing/done",
      cancel_url: "myapp://billing/plans",
    });

    expect(await approval.approveOrderAction(id)).toEqual({
      success: true,
      message: expect.stringContaining(`subscription ${id} is ACTIVE`),
      returnUrl: `myapp://billing/done?${subscriptionQuery(id)}`,
    });
  });

  it("boundary: a refused return_url comes back as refused, with nowhere to go", async () => {
    const planId = await createPlan("19.00");
    const id = await createSubscription(planId, {
      return_url: "javascript:alert(1)",
      cancel_url: CANCEL_URL,
    });

    const approved = await approval.approveOrderAction(id);
    expect(approved).toEqual({
      success: true,
      message: expect.stringContaining(`subscription ${id} is ACTIVE`),
      ignoredReturnUrl: {
        value: "javascript:alert(1)",
        reason: "scheme",
        scheme: "javascript:",
      },
    });
    expect(approved.success && approved.returnUrl).toBeUndefined();
  });

  it("boundary: no application_context returns neither a url nor a refusal", async () => {
    const planId = await createPlan("19.00");
    const id = await createSubscription(planId);

    const approved = await approval.approveOrderAction(id);
    expect(approved.success).toBe(true);
    expect(approved.success && approved.returnUrl).toBeUndefined();
    expect(approved.success && approved.ignoredReturnUrl).toBeUndefined();
  });
});
