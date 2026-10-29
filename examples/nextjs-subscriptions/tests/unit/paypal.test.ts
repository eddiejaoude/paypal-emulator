import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  cancelCurrentSubscription,
  payOutstandingBalance,
} from "../../src/app/actions";
import {
  approvalUrl,
  paypalApiBase,
  type Subscription,
} from "../../src/lib/paypal";
import { loadConfiguredPlan } from "../../src/lib/plan";
import { recordNewSubscription } from "../../src/lib/store";

let identity = 0;

function pending(approveUrl: string | null): Subscription {
  return {
    id: "I-TESTSUB0001",
    status: "APPROVAL_PENDING",
    planId: "P-OFFLINE-PRO_MONTHLY-USD",
    approveUrl,
    nextBillingTime: null,
    outstandingBalance: null,
    statusChangeNote: null,
  };
}

/** PayPal Emulator answering the token exchange, then `answer` for the call. */
function emulator(answer: Response) {
  const fetchMock = vi
    .fn<typeof fetch>()
    .mockImplementation((input) =>
      Promise.resolve(
        String(input).endsWith("/v1/oauth2/token")
          ? Response.json({ access_token: "token", expires_in: 3_600 })
          : answer,
      ),
    );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  identity += 1;
  vi.stubEnv("PAYPAL_API_BASE", "http://127.0.0.1:2999/api/paypal");
  vi.stubEnv("PAYPAL_CLIENT_ID", `client-${identity}`);
  vi.stubEnv("PAYPAL_PLAN_ID", "");
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("approval link guard", () => {
  it.each([
    "http://localhost:2999/approve?token=I-TESTSUB0001",
    "http://127.0.0.1:2999/approve?token=I-TESTSUB0001",
    "https://www.sandbox.paypal.com/webapps/billing/subscriptions?ba_token=BA-1",
  ])("follows %s", (link) => {
    expect(approvalUrl(pending(link))).toEqual({ ok: true, value: link });
  });

  it.each([
    "http://localhost:3000/approve?token=I-TESTSUB0001",
    "https://www.paypal.com/webapps/billing/subscriptions?ba_token=BA-1",
    "http://attacker.example:2999/approve",
    "http://user:pass@localhost:2999/approve",
    "not a url",
  ])("refuses %s", (link) => {
    expect(approvalUrl(pending(link))).toMatchObject({
      ok: false,
      message:
        "PayPal Emulator returned an approval link outside PayPal Emulator and PayPal's sandbox, so this app did not follow it.",
    });
  });

  it("refuses a subscription with no approve link", () => {
    expect(approvalUrl(pending(null))).toMatchObject({ ok: false });
  });
});

describe("API base guard", () => {
  it.each([
    "https://api-m.sandbox.paypal.com",
    "https://127.0.0.1:2999/api/paypal",
    "http://paypal.example/api/paypal",
    "http://user:pass@127.0.0.1:2999/api/paypal",
    "127.0.0.1:2999",
  ])("refuses PAYPAL_API_BASE=%s", (value) => {
    vi.stubEnv("PAYPAL_API_BASE", value);
    expect(() => paypalApiBase()).toThrow(
      "PAYPAL_API_BASE must use HTTP and point to a loopback PayPal Emulator server",
    );
  });
});

describe("configured plan", () => {
  it("reads the catalog's pro-monthly plan by default", async () => {
    const fetchMock = emulator(
      Response.json({
        id: "P-OFFLINE-PRO_MONTHLY-USD",
        name: "Pro monthly",
        billing_cycles: [
          {
            tenure_type: "TRIAL",
            frequency: { interval_unit: "DAY", interval_count: 14 },
            pricing_scheme: {
              fixed_price: { currency_code: "USD", value: "0" },
            },
          },
          {
            tenure_type: "REGULAR",
            frequency: { interval_unit: "MONTH", interval_count: 1 },
            pricing_scheme: {
              fixed_price: { currency_code: "USD", value: "20.00" },
            },
          },
        ],
      }),
    );

    await expect(loadConfiguredPlan("request-1")).resolves.toEqual({
      ok: true,
      value: {
        id: "P-OFFLINE-PRO_MONTHLY-USD",
        name: "Pro monthly",
        price: { currencyCode: "USD", value: "20.00" },
        interval: { unit: "MONTH", count: 1 },
        trial: {
          interval: { unit: "DAY", count: 14 },
          price: { currencyCode: "USD", value: "0" },
        },
      },
    });
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
      "http://127.0.0.1:2999/api/paypal/v1/billing/plans/P-OFFLINE-PRO_MONTHLY-USD",
    );
  });

  it("directs to the Catalog page when the default plan does not exist", async () => {
    emulator(Response.json({ name: "RESOURCE_NOT_FOUND" }, { status: 404 }));

    await expect(loadConfiguredPlan("request-1")).resolves.toMatchObject({
      ok: false,
      status: 404,
      message:
        "PayPal Emulator has no plan P-OFFLINE-PRO_MONTHLY-USD. Open the Catalog page in PayPal Emulator and select Apply to offline emulator, which creates the plans in paypal.catalog.ts, then reload this page.",
    });
  });

  it("directs to PAYPAL_PLAN_ID when a configured plan does not exist", async () => {
    vi.stubEnv("PAYPAL_PLAN_ID", "P-UNKNOWN");
    emulator(Response.json({ name: "RESOURCE_NOT_FOUND" }, { status: 404 }));

    await expect(loadConfiguredPlan("request-1")).resolves.toMatchObject({
      ok: false,
      message:
        "PayPal Emulator has no plan P-UNKNOWN. Set PAYPAL_PLAN_ID in .env.local to a plan PayPal Emulator holds, or remove it to use the catalog's pro-monthly plan, then restart this app.",
    });
  });

  it("refuses a PAYPAL_PLAN_ID that is not a plan id without calling PayPal", async () => {
    vi.stubEnv("PAYPAL_PLAN_ID", "../v1/oauth2/token");
    const fetchMock = emulator(Response.json({}));

    await expect(loadConfiguredPlan("request-1")).resolves.toMatchObject({
      ok: false,
      message: expect.stringMatching(
        /^PAYPAL_PLAN_ID is not a PayPal plan id\./,
      ),
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("account actions", () => {
  let dataDir = "";

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "nextjs-subscriptions-"));
    vi.stubEnv("DEMO_DATA_DIR", dataDir);
    await recordNewSubscription({
      id: "I-TESTSUB0001",
      planId: "P-OFFLINE-PRO_MONTHLY-USD",
    });
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  function form(fields: Record<string, string>): FormData {
    const data = new FormData();
    for (const [name, value] of Object.entries(fields)) data.set(name, value);
    return data;
  }

  const state = { error: null, requestId: "request-1" };
  const unprocessable = (issue: string) =>
    Response.json(
      { name: "UNPROCESSABLE_ENTITY", details: [{ issue }] },
      { status: 422 },
    );

  it("says in its own words that nothing is owed when PayPal answers ZERO_OUTSTANDING_BALANCE", async () => {
    const fetchMock = emulator(unprocessable("ZERO_OUTSTANDING_BALANCE"));

    const result = await payOutstandingBalance(
      state,
      form({
        subscriptionId: "I-TESTSUB0001",
        currencyCode: "USD",
        value: "20.00",
      }),
    );

    expect(result).toEqual({
      error:
        "Nothing is owed on this subscription, so PayPal had no balance to collect. It may have been paid already. Check for updates to see its current state.",
      requestId: "request-1",
    });
    const [url, init] = fetchMock.mock.calls[1] ?? [];
    expect(String(url)).toBe(
      "http://127.0.0.1:2999/api/paypal/v1/billing/subscriptions/I-TESTSUB0001/capture",
    );
    expect(JSON.parse(String(init?.body))).toEqual({
      note: "Collecting the outstanding balance",
      capture_type: "OUTSTANDING_BALANCE",
      amount: { currency_code: "USD", value: "20.00" },
    });
    expect(new Headers(init?.headers).get("PayPal-Request-Id")).toBe(
      "request-1",
    );
  });

  it("collects the balance and redirects to the account page's notice", async () => {
    emulator(new Response(null, { status: 202 }));

    await expect(
      payOutstandingBalance(
        state,
        form({
          subscriptionId: "I-TESTSUB0001",
          currencyCode: "USD",
          value: "20.00",
        }),
      ),
    ).rejects.toMatchObject({
      digest: expect.stringContaining("/account?notice=paid"),
    });
  });

  it("shows PayPal's refusal to cancel a subscription that has already ended", async () => {
    emulator(unprocessable("SUBSCRIPTION_STATUS_INVALID"));

    const result = await cancelCurrentSubscription(
      state,
      form({ subscriptionId: "I-TESTSUB0001" }),
    );

    expect(result.error).toBe(
      "PayPal refused to cancel this subscription because it has already ended: it was canceled or it expired. Check for updates to see its current state.",
    );
  });

  it("refuses to act on a subscription this app did not create", async () => {
    const fetchMock = emulator(new Response(null, { status: 204 }));

    const result = await cancelCurrentSubscription(
      state,
      form({ subscriptionId: "I-SOMEONEELSE" }),
    );

    expect(result.error).toBe(
      "This form does not name a subscription this app created. Reload the account page and try again.",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
